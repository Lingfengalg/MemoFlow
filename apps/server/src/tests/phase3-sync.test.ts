import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createConsistentBackup,
  openMemoFlowDatabase,
  restoreVpsBackupToEmptyDir,
  BlobStore,
  MemoFlowStore,
} from '@memoflow/db';
import { startSyncServer, type RunningSyncServer } from '../sync-server.js';
import { LocalSyncWorker } from '../sync-client.js';

interface TestClient {
  name: string;
  dir: string;
  store: MemoFlowStore;
  worker: LocalSyncWorker;
  close: () => void;
}

function createTestClient(rootDir: string, name: string): TestClient {
  const dir = join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  const handle = openMemoFlowDatabase({ dbPath: join(dir, 'memoflow.db'), synchronous: 'FULL' });
  const blobStore = new BlobStore(dir);
  const store = new MemoFlowStore(handle, blobStore);
  const worker = new LocalSyncWorker(store, dir);
  return {
    name,
    dir,
    store,
    worker,
    close: () => handle.close(),
  };
}

function bindClientToServer(client: TestClient, server: RunningSyncServer, label: string) {
  const issued = server.issueToken(client.store.deviceId, label);
  client.worker.updateConfig({
    remoteUrl: server.baseUrl,
    token: issued.token,
    enabled: true,
  });
  return issued;
}

test('Phase 3.1: VPS route isolation, revocable device tokens, rate limit, and blob size limit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-p3-sec-'));
  let srv: RunningSyncServer | null = null;
  let client: TestClient | null = null;
  try {
    srv = await startSyncServer({
      dataDir: join(root, 'vps'),
      host: '127.0.0.1',
      port: 0,
      maxBlobBytes: 1024, // small ceiling for 413 test
      rateLimitPerMinute: 12,
    });

    // /healthz leaks nothing
    const hz = await fetch(`${srv.baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { ok: true });

    // Unauthenticated handshake rejected
    const noAuth = await fetch(`${srv.baseUrl}/api/sync/handshake`);
    assert.equal(noAuth.status, 401);

    client = createTestClient(root, 'client-sec');
    const tok = bindClientToServer(client, srv, 'sec-laptop');

    // Non-sync local routes MUST NOT exist on VPS (Section 6.1)
    for (const forbidden of ['/api/tracks', '/api/anchors/active', '/api/documents/upload', '/api/backup/create']) {
      const r = await fetch(`${srv.baseUrl}${forbidden}`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      assert.equal(r.status, 404, `Expected 404 for non-sync route ${forbidden}`);
    }

    // Valid handshake works
    const hs = await fetch(`${srv.baseUrl}/api/sync/handshake`, {
      headers: { Authorization: `Bearer ${tok.token}` },
    });
    assert.equal(hs.status, 200);
    const hsBody = (await hs.json()) as { vaultId: string; vaultEpoch: number; syncProtocolVersion: string };
    assert.equal(hsBody.vaultId, srv.vaultId);
    assert.equal(hsBody.vaultEpoch, 1);
    assert.equal(hsBody.syncProtocolVersion, 'sync-v1');

    // Oversized blob rejected with 413
    const bigBuf = Buffer.alloc(2048, 0x41);
    const bigSha = createHash('sha256').update(bigBuf).digest('hex');
    const bigResp = await fetch(`${srv.baseUrl}/api/blobs/${bigSha}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/octet-stream' },
      body: bigBuf,
    });
    assert.equal(bigResp.status, 413);
    await bigResp.text();

    // Revoke token -> immediate 401 and client marks authInvalid
    assert.equal(srv.revokeToken(tok.tokenId), true);
    const syncRes = await client.worker.runSync();
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.errorCode, 'AUTH_INVALID');
    assert.equal(syncRes.status.authInvalid, true);

    // Rate limit 429 test with fresh token
    const tok2 = srv.issueToken('dev_rl', 'rate-limit-test');
    let hit429 = false;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${srv.baseUrl}/api/sync/handshake`, {
        headers: { Authorization: `Bearer ${tok2.token}` },
      });
      if (r.status === 429) {
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'Expected 429 rate limit trigger');
  } finally {
    client?.close();
    if (srv) await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3.2 (Section 10.2 #1): Pull cursor never skips B on A push ACK, dropped-ACK retry idempotent, and pinned pagination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-p3-c1-'));
  let srv: RunningSyncServer | null = null;
  let clientA: TestClient | null = null;
  let clientB: TestClient | null = null;

  try {
    srv = await startSyncServer({ dataDir: join(root, 'vps'), host: '127.0.0.1', port: 0, rateLimitPerMinute: 0 });
    clientA = createTestClient(root, 'clientA');
    clientB = createTestClient(root, 'clientB');
    const tokA = bindClientToServer(clientA, srv, 'device-A');
    bindClientToServer(clientB, srv, 'device-B');

    // Sync once to initialize capture on empty vault
    assert.equal((await clientA.worker.runSync()).ok, true);
    assert.equal((await clientB.worker.runSync()).ok, true);

    // Create exactly 10 commands on A (1 track + 9 nodes -> server_seq reaches 10)
    const trk = clientA.store.createTrack('op_trk_1', { id: 'trk_cs', name: '计算机基础', slug: 'cs-core' }).result;
    for (let i = 1; i <= 9; i++) {
      clientA.store.createNode(`op_seed_${i}`, {
        id: `nod_seed_${i}`,
        type: 'item',
        trackId: trk.id,
        title: `基础卡 ${i}`,
        contentMd: `问题 ${i}`,
        answerMd: `答案 ${i}`,
      });
    }
    assert.equal((await clientA.worker.runSync()).ok, true);
    assert.equal((await clientB.worker.runSync()).ok, true);

    assert.equal(clientA.worker.getStatus().pullCursor, 10);
    assert.equal(clientB.worker.getStatus().pullCursor, 10);

    // Both devices now go offline and make independent writes
    // B pushes first -> server_seq 11
    clientB.store.createNode('op_b_seq11', {
      id: 'nod_from_b_11',
      type: 'item',
      trackId: trk.id,
      title: 'B 离线新建节点 #11',
      contentMd: 'B 内容',
      answerMd: 'B 答案',
    });
    const bPush = await clientB.worker.runSync({ pushOnly: true });
    assert.equal(bPush.ok, true);
    assert.equal(bPush.pushedApplied, 1);

    // A pushes next -> server_seq 12 (pushOnly so we inspect cursor right after ACK!)
    clientA.store.createNode('op_a_seq12', {
      id: 'nod_from_a_12',
      type: 'item',
      trackId: trk.id,
      title: 'A 离线新建节点 #12',
      contentMd: 'A 内容',
      answerMd: 'A 答案',
    });
    const aPush = await clientA.worker.runSync({ pushOnly: true });
    assert.equal(aPush.ok, true);
    assert.equal(aPush.pushedApplied, 1);

    // CRITICAL INVARIANT: A's pullCursor MUST STILL BE 10 (NOT 12!)
    assert.equal(clientA.worker.getStatus().pullCursor, 10, 'Push ACK must NEVER advance pullCursor!');
    assert.equal(clientA.store.getNodeDetail('nod_from_b_11'), null);

    // Now A pulls -> MUST receive BOTH seq 11 and seq 12, then advance cursor to 12
    const aPull = await clientA.worker.runSync({ pullOnly: true });
    assert.equal(aPull.ok, true);
    assert.equal(aPull.pulledEntries, 2);
    assert.equal(clientA.worker.getStatus().pullCursor, 12);
    assert.ok(clientA.store.getNodeDetail('nod_from_b_11'), 'A must see B seq 11 after pull');
    assert.ok(clientA.store.getNodeDetail('nod_from_a_12'), 'A must still have seq 12');

    // Dropped-ACK retry test: commit review on A, read raw envelope, push TWICE directly to server
    const reviewTime = 1_764_500_000_000;
    clientA.store.submitReview(
      'op_rev_drop_ack',
      { nodeId: 'nod_seed_1', action: 'fsrs_rate', rating: 3, elapsedMs: 1200 },
      reviewTime,
    );
    const outboxRow = clientA.store.handle.db
      .prepare(`SELECT payload_json FROM sync_outbox WHERE op_id = 'op_rev_drop_ack'`)
      .get() as { payload_json: string };
    const env = JSON.parse(outboxRow.payload_json);

    // First push succeeds on server, pretend HTTP ACK was lost before client recorded it
    const p1 = await fetch(`${srv.baseUrl}/api/sync/push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelopes: [env], expectedEpoch: 1 }),
    });
    assert.equal(p1.status, 200);
    const d1 = (await p1.json()) as { results: Array<{ status: string; serverSeq: number; replayed: boolean }> };
    assert.equal(d1.results[0]!.status, 'applied');
    assert.equal(d1.results[0]!.replayed, false);

    // Client retries exact same outbox entry via normal worker
    const retrySync = await clientA.worker.runSync();
    assert.equal(retrySync.ok, true);
    const srvReviewCount = (
      srv.dbHandle.db.prepare(`SELECT count(*) AS c FROM review_logs WHERE node_id = 'nod_seed_1'`).get() as { c: number }
    ).c;
    const srvActCount = (
      srv.dbHandle.db
        .prepare(`SELECT count(*) AS c FROM activity_events WHERE source_command_id = 'op_rev_drop_ack'`)
        .get() as { c: number }
    ).c;
    assert.equal(srvReviewCount, 1, 'Dropped-ACK retry must never duplicate review_logs');
    assert.equal(srvActCount, 1, 'Dropped-ACK retry must never duplicate activity_events');

    // Pagination concurrent write test: B creates 4 nodes (seq 14..17), A pulls with limit=2,
    // and mid-pagination (before page 2) B pushes 2 more (seq 18..19).
    await clientB.worker.runSync();
    for (let i = 1; i <= 4; i++) {
      clientB.store.createNode(`op_page_b_${i}`, {
        id: `nod_page_${i}`,
        type: 'item',
        trackId: trk.id,
        title: `分页节点 ${i}`,
      });
    }
    await clientB.worker.runSync({ pushOnly: true });

    let injectedMidPage = false;
    const pullRound1 = await clientA.worker.runSync({
      pullOnly: true,
      pullLimit: 2,
      onBeforePullPage: async (pageIndex) => {
        if (pageIndex === 1 && !injectedMidPage) {
          injectedMidPage = true;
          clientB!.store.createNode('op_midpage_1', {
            id: 'nod_midpage_1',
            type: 'item',
            trackId: trk.id,
            title: '分页中并发插入 1',
          });
          clientB!.store.createNode('op_midpage_2', {
            id: 'nod_midpage_2',
            type: 'item',
            trackId: trk.id,
            title: '分页中并发插入 2',
          });
          await clientB!.worker.runSync({ pushOnly: true });
        }
      },
    });
    assert.equal(pullRound1.ok, true);
    assert.equal(injectedMidPage, true);
    // Round 1 pinned untilSeq before mid-page writes -> does NOT include nod_midpage_1 yet
    assert.equal(clientA.store.getNodeDetail('nod_page_4')?.title, '分页节点 4');
    assert.equal(clientA.store.getNodeDetail('nod_midpage_1'), null);

    // Round 2 fetches the 2 mid-page writes cleanly exactly once
    const pullRound2 = await clientA.worker.runSync({ pullOnly: true, pullLimit: 2 });
    assert.equal(pullRound2.ok, true);
    assert.equal(pullRound2.pulledEntries, 2);
    assert.equal(clientA.store.getNodeDetail('nod_midpage_1')?.title, '分页中并发插入 1');
    assert.equal(clientA.store.getNodeDetail('nod_midpage_2')?.title, '分页中并发插入 2');
  } finally {
    clientA?.close();
    clientB?.close();
    if (srv) await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3.3 (Section 10.2 #2): Same-millisecond dual reviews + concurrent text edit conflict across both push orders & page sizes', async () => {
  for (const variant of [
    { order: 'A_FIRST' as const, pullLimit: 1, resolveChoice: 'keep_mine' as const },
    { order: 'B_FIRST' as const, pullLimit: 2, resolveChoice: 'keep_remote' as const },
  ]) {
    const root = mkdtempSync(join(tmpdir(), `memoflow-p3-c2-${variant.order}-`));
    let srv: RunningSyncServer | null = null;
    let clientA: TestClient | null = null;
    let clientB: TestClient | null = null;

    try {
      srv = await startSyncServer({ dataDir: join(root, 'vps'), host: '127.0.0.1', port: 0, rateLimitPerMinute: 0 });
      clientA = createTestClient(root, 'clientA');
      clientB = createTestClient(root, 'clientB');
      bindClientToServer(clientA, srv, 'A');
      bindClientToServer(clientB, srv, 'B');

      await clientA.worker.runSync();
      await clientB.worker.runSync();

      // Seed shared Track + Card N1 on A and sync to B
      const baseTime = 1_764_400_000_000;
      const trk = clientA.store.createTrack('op_t', { id: 'trk_la', name: '线性代数', slug: 'la' }).result;
      clientA.store.createNode(
        'op_n1',
        {
          id: 'nod_shared_1',
          type: 'item',
          trackId: trk.id,
          title: '原始标题：正交矩阵定义',
          contentMd: '$Q^T Q = I$',
          answerMd: '列向量两两标准正交',
        },
        baseTime,
      );
      await clientA.worker.runSync();
      await clientB.worker.runSync();

      // EXACT SAME MILLISECOND offline dual review + offline dual text edits!
      const sameMs = 1_764_500_123_456;
      clientA.store.submitReview(
        'op_rev_A',
        { nodeId: 'nod_shared_1', action: 'fsrs_rate', rating: 3, elapsedMs: 2000 },
        sameMs,
      );
      clientA.store.updateNode(
        'op_edit_A',
        'nod_shared_1',
        { title: 'A 的编辑版本：实正交矩阵性质', contentMd: 'A 正文 $Q^{-1} = Q^T$' },
        sameMs + 10,
      );

      clientB.store.submitReview(
        'op_rev_B',
        { nodeId: 'nod_shared_1', action: 'fsrs_rate', rating: 1, elapsedMs: 3000 },
        sameMs,
      );
      clientB.store.updateNode(
        'op_edit_B',
        'nod_shared_1',
        { title: 'B 的编辑版本：正交矩阵保内积', contentMd: 'B 正文 $(Qx)^T(Qy) = x^T y$' },
        sameMs + 10,
      );

      const first = variant.order === 'A_FIRST' ? clientA : clientB;
      const second = variant.order === 'A_FIRST' ? clientB : clientA;

      const rFirst = await first.worker.runSync({ pullLimit: variant.pullLimit });
      assert.equal(rFirst.ok, true);
      assert.equal(rFirst.pushedConflicts, 0);

      // Second pushes: review MUST succeed (append-only!), text edit MUST conflict with both versions saved!
      const rSecond = await second.worker.runSync({ pullLimit: variant.pullLimit });
      assert.equal(rSecond.ok, true);
      assert.equal(rSecond.pushedApplied, 1, 'Review append-only command must succeed even when text conflicts');
      assert.equal(rSecond.pushedConflicts, 1, 'Concurrent text edit must produce explicit conflict');

      // First pulls second's review
      await first.worker.runSync({ pullLimit: variant.pullLimit });

      // Verify deterministic FSRS convergence and BOTH real review logs preserved on both devices!
      const revCountA = (
        clientA.store.handle.db
          .prepare(`SELECT count(*) AS c FROM review_logs WHERE node_id = 'nod_shared_1'`)
          .get() as { c: number }
      ).c;
      const revCountB = (
        clientB.store.handle.db
          .prepare(`SELECT count(*) AS c FROM review_logs WHERE node_id = 'nod_shared_1'`)
          .get() as { c: number }
      ).c;
      assert.equal(revCountA, 2);
      assert.equal(revCountB, 2);

      const nodeA = clientA.store.getNodeDetail('nod_shared_1')!;
      const nodeB = clientB.store.getNodeDetail('nod_shared_1')!;
      assert.equal(nodeA.reps, 2);
      assert.equal(nodeB.reps, 2);
      assert.equal(nodeA.lapses, nodeB.lapses);
      assert.equal(nodeA.due_at, nodeB.due_at);
      assert.equal(nodeA.fsrs_json, nodeB.fsrs_json);

      // Daily heatmap totals MUST match identically on both devices (activity events never duplicated on pull replay)
      const hmA = clientA.store.getHeatmap({ nowMs: sameMs });
      const hmB = clientB.store.getHeatmap({ nowMs: sameMs });
      assert.equal(hmA.todayScoreGlobal, hmB.todayScoreGlobal);

      // Inspect conflict backup on `second`: MUST show BOTH proposed & current titles
      const conflicts = second.worker.listConflicts();
      assert.equal(conflicts.length, 1);
      const proposed = JSON.parse(conflicts[0]!.proposed_json) as { title: string };
      const current = JSON.parse(conflicts[0]!.current_json) as { title: string };
      assert.notEqual(proposed.title, current.title);

      // Resolve conflict cleanly -> re-sync both -> ZERO second-round conflicts & identical title!
      second.worker.resolveConflict(conflicts[0]!.id, variant.resolveChoice);
      const rSecondAfter = await second.worker.runSync({ pullLimit: variant.pullLimit });
      assert.equal(rSecondAfter.ok, true);
      assert.equal(rSecondAfter.pushedConflicts, 0, 'Resolution must not trigger a second-round conflict');
      await first.worker.runSync({ pullLimit: variant.pullLimit });

      assert.equal(second.worker.listConflicts().length, 0);
      assert.equal(first.worker.listConflicts().length, 0);
      const finalA = clientA.store.getNodeDetail('nod_shared_1')!;
      const finalB = clientB.store.getNodeDetail('nod_shared_1')!;
      assert.equal(finalA.title, finalB.title);
      const expectedTitle = variant.resolveChoice === 'keep_mine' ? proposed.title : current.title;
      assert.equal(finalA.title, expectedTitle);
    } finally {
      clientA?.close();
      clientB?.close();
      if (srv) await srv.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('Phase 3.4 (Section 6.4): Delete vs Update anti-resurrection, review on deleted node, and chained offline edits cascade', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-p3-del-'));
  let srv: RunningSyncServer | null = null;
  let clientA: TestClient | null = null;
  let clientB: TestClient | null = null;

  try {
    srv = await startSyncServer({ dataDir: join(root, 'vps'), host: '127.0.0.1', port: 0, rateLimitPerMinute: 0 });
    clientA = createTestClient(root, 'clientA');
    clientB = createTestClient(root, 'clientB');
    bindClientToServer(clientA, srv, 'A');
    bindClientToServer(clientB, srv, 'B');
    await clientA.worker.runSync();
    await clientB.worker.runSync();

    const trk = clientA.store.createTrack('op_t', { id: 'trk_c', name: 'C 语言', slug: 'c-lang' }).result;
    clientA.store.createNode('op_ndel', { id: 'nod_del', type: 'item', trackId: trk.id, title: '待删卡片' });
    clientA.store.createNode('op_nchain', { id: 'nod_chain', type: 'item', trackId: trk.id, title: '链式编辑 v0' });
    await clientA.worker.runSync();
    await clientB.worker.runSync();

    // 1. A deletes nod_del; B offline edits nod_del AND submits a review on it
    clientA.store.deleteNode('op_a_del', 'nod_del');
    await clientA.worker.runSync();

    clientB.store.submitReview('op_b_rev_deleted', { nodeId: 'nod_del', action: 'fsrs_rate', rating: 3 });
    clientB.store.updateNode('op_b_edit_deleted', 'nod_del', { title: '试图覆盖已删卡片' });
    const bSync = await clientB.worker.runSync();
    assert.equal(bSync.ok, true);
    assert.equal(bSync.pushedApplied, 1, 'Review on deleted node still appends to history');
    assert.equal(bSync.pushedConflicts, 1, 'Normal update on deleted node must be rejected (ENTITY_DELETED)');

    // Tombstone MUST NOT be resurrected on server or A, and nod_del MUST NOT re-enter queue
    await clientA.worker.runSync();
    const srvRow = srv.dbHandle.db.prepare(`SELECT deleted_at FROM nodes WHERE id = 'nod_del'`).get() as {
      deleted_at: number | null;
    };
    assert.notEqual(srvRow.deleted_at, null, 'Tombstone must never be resurrected by ordinary update');
    const srvRevOnDel = (
      srv.dbHandle.db.prepare(`SELECT count(*) AS c FROM review_logs WHERE node_id = 'nod_del'`).get() as { c: number }
    ).c;
    assert.equal(srvRevOnDel, 1, 'Historical review on deleted node must be retained');
    const queueA = clientA.store.getTodayQueue();
    assert.equal(
      queueA.queue.some((e) => e.nodeId === 'nod_del'),
      false,
      'Deleted node must never re-enter study queue',
    );

    // Explicit restore resolves conflict and brings node back intentionally
    const delConflict = clientB.worker.listConflicts()[0]!;
    assert.ok(delConflict.reason.includes('deleted'));
    clientB.worker.resolveConflict(delConflict.id, 'keep_mine');
    const bRestoreSync = await clientB.worker.runSync();
    assert.equal(bRestoreSync.ok, true);
    assert.equal(bRestoreSync.pushedConflicts, 0);
    await clientA.worker.runSync();
    assert.equal(clientA.store.getNodeDetail('nod_del')?.title, '试图覆盖已删卡片');

    // 2. Consecutive offline edits on same node: succeed when clean, cascade blocked_conflict on conflict
    clientA.store.updateNode('op_ch_1', 'nod_chain', { title: '链式 v1' });
    clientA.store.updateNode('op_ch_2', 'nod_chain', { title: '链式 v2' });
    clientA.store.updateNode('op_ch_3', 'nod_chain', { title: '链式 v3' });
    const chainOk = await clientA.worker.runSync();
    assert.equal(chainOk.ok, true);
    assert.equal(chainOk.pushedApplied, 3);
    assert.equal(chainOk.pushedConflicts, 0);
    await clientB.worker.runSync();
    assert.equal(clientB.store.getNodeDetail('nod_chain')?.title, '链式 v3');

    // Now B edits nod_chain and pushes; A offline chains 2 edits on old base -> op_fail_1 conflicts & op_fail_2 cascades to blocked_conflict!
    clientB.store.updateNode('op_b_win', 'nod_chain', { title: 'B 抢先修改' });
    await clientB.worker.runSync();

    clientA.store.updateNode('op_a_fail_1', 'nod_chain', { title: 'A 旧基线修改 1' });
    clientA.store.updateNode('op_a_fail_2', 'nod_chain', { title: 'A 依赖修改 2' });
    const cascadeRes = await clientA.worker.runSync();
    assert.equal(cascadeRes.ok, true);
    assert.equal(cascadeRes.pushedConflicts, 1);
    const out2 = clientA.store.handle.db
      .prepare(`SELECT status, blocked_by_op_id FROM sync_outbox WHERE op_id = 'op_a_fail_2'`)
      .get() as { status: string; blocked_by_op_id: string | null };
    assert.equal(out2.status, 'blocked_conflict');
    assert.equal(out2.blocked_by_op_id, 'op_a_fail_1');
  } finally {
    clientA?.close();
    clientB?.close();
    if (srv) await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3.5 (Section 10.2 #3 + Rollback): Pre-sync baseline, metadata-before-blob, hash check, Range resume, safe prune, and VPS epoch rollback rescue', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-p3-c3-'));
  let srv1: RunningSyncServer | null = null;
  let srv2: RunningSyncServer | null = null;
  let clientA: TestClient | null = null;
  let clientB: TestClient | null = null;

  try {
    // Load synthetic PDF fixture (or synthesize deterministic binary)
    const fixturePdfPath = resolve(process.cwd(), '..', '..', 'tests', 'fixtures', 'sample-text.pdf');
    const pdfBytes = existsSync(fixturePdfPath)
      ? readFileSync(fixturePdfPath)
      : Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\nMemoFlow Synthetic Fixture '.repeat(250));
    const cropBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(64).fill(0x2a)]);

    // 1. Pre-sync data created on Client A BEFORE VPS is even configured (tests Section 4.2 baseline enqueueing!)
    clientA = createTestClient(root, 'clientA');
    const trk = clientA.store.createTrack('op_pre_trk', { id: 'trk_pre', name: '数据结构', slug: 'ds' }).result;
    const doc = clientA.store.ingestDocument('op_pre_doc', {
      id: 'doc_pre_pdf',
      trackId: trk.id,
      title: '算法导论节选',
      fileExt: 'pdf',
      mimeType: 'application/pdf',
      bytes: pdfBytes,
      totalPages: 2,
    }).result;
    const anchor = clientA.store.createReadingAnchor('op_pre_anc', {
      id: 'anc_pre_1',
      documentId: doc.id,
      pageNumber: 1,
      selectedText: '红黑树性质',
      cropPngBytes: cropBytes,
      setActive: true,
    }).result;
    const card = clientA.store.createNode('op_pre_card', {
      id: 'nod_pre_card',
      type: 'item',
      trackId: trk.id,
      documentId: doc.id,
      originAnchorId: anchor.id,
      title: '红黑树黑高性质',
      contentMd: '任意节点到叶子简单路径的黑色节点数是否相同？',
      answerMd: '相同',
    }).result;
    clientA.store.submitReview('op_pre_rev', { nodeId: card.id, action: 'fsrs_rate', rating: 3 });

    // Start VPS #1 (epoch = 1)
    srv1 = await startSyncServer({ dataDir: join(root, 'vps1'), host: '127.0.0.1', port: 0, rateLimitPerMinute: 0 });
    clientB = createTestClient(root, 'clientB');
    const tokA = bindClientToServer(clientA, srv1, 'A');
    bindClientToServer(clientB, srv1, 'B');

    // Sync Client A metadata FIRST without uploading blobs yet
    const aMetaOnly = await clientA.worker.runSync({ skipBlobUpload: true });
    assert.equal(aMetaOnly.ok, true);
    assert.ok(aMetaOnly.pushedApplied >= 1);

    // Safe prune BEFORE upload: unique local PDF MUST NOT be pruned!
    clientA.store.clearActiveAnchor();
    const pruneBeforeUpload = clientA.worker.pruneLocalBlobCache({ pruneAllVerified: true });
    assert.equal(pruneBeforeUpload.prunedCount, 0, 'Un-uploaded unique local blobs must never be pruned');
    assert.ok(pruneBeforeUpload.skippedUnverifiedCount >= 1);
    assert.equal(clientA.store.blobStore.has(doc.blob_sha256), true);

    // Client B pulls metadata before blob upload finishes -> sees metadata with local_present = 0!
    const bMetaSync = await clientB.worker.runSync();
    assert.equal(bMetaSync.ok, true);
    const bDoc = clientB.store.getDocument(doc.id)!;
    assert.equal(bDoc.title, '算法导论节选');
    assert.equal(bDoc.local_present, 0, 'Device B must report local_present=0 until verified bytes arrive');
    assert.ok(bMetaSync.status.missingLocalBlobsCount >= 1);

    // Corrupt blob upload MUST be rejected with 422 and never published
    const corruptResp = await fetch(`${srv1.baseUrl}/api/blobs/${doc.blob_sha256}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokA.token}`, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('CORRUPTED BYTES THAT DO NOT MATCH SHA'),
    });
    assert.equal(corruptResp.status, 422);
    await corruptResp.text();
    const headAfterCorrupt = await fetch(`${srv1.baseUrl}/api/blobs/${doc.blob_sha256}`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${tokA.token}` },
    });
    assert.equal(headAfterCorrupt.status, 404);

    // Now Client A uploads blobs cleanly
    const aFullUpload = await clientA.worker.runSync();
    assert.equal(aFullUpload.ok, true);
    assert.equal(aFullUpload.uploadedBlobs, 2); // PDF + crop PNG

    // Interrupted download resume on Client B: write first half into .dl.part, then resume via Range 206!
    const halfLen = Math.floor(pdfBytes.byteLength / 2);
    const bTmpDir = join(clientB.dir, 'blobs', '.tmp');
    mkdirSync(bTmpDir, { recursive: true });
    writeFileSync(join(bTmpDir, `${doc.blob_sha256}.dl.part`), pdfBytes.subarray(0, halfLen));

    const dlRes = await clientB.worker.downloadBlobFromRemote(doc.blob_sha256);
    assert.equal(dlRes.ok, true);
    if (dlRes.ok) {
      assert.equal(dlRes.resumedFromBytes, halfLen, 'Expected Range 206 resume from exact partial offset');
      assert.equal(dlRes.sizeBytes, pdfBytes.byteLength);
    }
    assert.deepEqual(readFileSync(clientB.store.blobStore.getAbsolutePath(doc.blob_sha256)), pdfBytes);
    assert.equal(clientB.store.getDocument(doc.id)!.local_present, 1);

    // Download crop PNG too via normal sync
    await clientB.worker.runSync();
    assert.equal(clientB.worker.getStatus().missingLocalBlobsCount, 0);

    // Safe prune AFTER remote verification on current epoch -> prunes cleanly & re-downloads on demand!
    const pruneAfterVerify = clientA.worker.pruneLocalBlobCache({ pruneAllVerified: true });
    assert.equal(pruneAfterVerify.prunedCount, 2);
    assert.equal(clientA.store.blobStore.has(doc.blob_sha256), false);
    const reDl = await clientA.worker.downloadBlobFromRemote(doc.blob_sha256);
    assert.equal(reDl.ok, true);
    assert.equal(clientA.store.blobStore.has(doc.blob_sha256), true);

    // 2. VPS Consistent Backup + Incomplete Backup Rejection + Disaster Rollback (epoch 1 -> 2)
    const snapDir = join(root, 'vps-backup-snap1');
    const manifest = createConsistentBackup(srv1.dbHandle, srv1.blobStore, snapDir);
    assert.equal(manifest.complete, true);
    assert.equal(manifest.blobs.length, 2);
    assert.equal(manifest.syncMeta?.vaultEpoch, 1);

    // Intentionally delete one blob from a backup copy -> restore MUST reject as corrupted/missing!
    const badSnapDir = join(root, 'vps-backup-missing-blob');
    cpSync(snapDir, badSnapDir, { recursive: true });
    rmSync(join(badSnapDir, manifest.blobs[0]!.relPath), { force: true });
    assert.throws(() => {
      restoreVpsBackupToEmptyDir(badSnapDir, join(root, 'vps-bad-restore-target'));
    }, /missing declared blob/i);

    // Client A performs MORE study AFTER snapshot was taken & syncs to old VPS (so ACKed & removed from outbox!)
    clientA.store.createNode('op_post_snap_node', {
      id: 'nod_after_snap',
      type: 'item',
      trackId: trk.id,
      title: '快照后新建的重要闪卡',
      contentMd: '回退后必须从本地备份救回',
      answerMd: '不能丢失',
    });
    clientA.store.submitReview('op_post_snap_rev', {
      nodeId: card.id,
      action: 'fsrs_rate',
      rating: 4,
    });
    const postSnapSync = await clientA.worker.runSync();
    assert.equal(postSnapSync.ok, true);
    assert.equal(clientA.worker.getStatus().pendingOutboxCount, 0);

    // Stop VPS #1, restore snapDir into brand-new empty directory -> vault_epoch becomes 2!
    await srv1.close();
    srv1 = null;
    const vps2Dir = join(root, 'vps2-restored');
    const restoreRes = restoreVpsBackupToEmptyDir(snapDir, vps2Dir);
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.previousEpoch, 1);
    assert.equal(restoreRes.newEpoch, 2);
    assert.equal(restoreRes.integrityCheck, 'ok');
    assert.equal(restoreRes.foreignKeyViolations, 0);

    // Boot restored VPS #2 (epoch = 2, using the same restored token hashes!)
    srv2 = await startSyncServer({ dataDir: vps2Dir, host: '127.0.0.1', port: 0, rateLimitPerMinute: 0 });
    assert.equal(srv2.getVaultEpoch(), 2);

    // Point Client A & B at restored VPS #2 URL (keep same tokens & vault binding!)
    clientA.worker.updateConfig({ remoteUrl: srv2.baseUrl, enabled: true });
    clientB.worker.updateConfig({ remoteUrl: srv2.baseUrl, enabled: true });

    // Normal sync on Client A MUST halt with EPOCH_MISMATCH (no silent overwrite!)
    const detectEpoch = await clientA.worker.runSync();
    assert.equal(detectEpoch.ok, false);
    assert.equal(detectEpoch.errorCode, 'EPOCH_MISMATCH');
    assert.equal(detectEpoch.status.epochMismatch, true);

    // Client A executes safe epoch recovery: creates local backup first, rescues post-snapshot node & review!
    const recovery = await clientA.worker.recoverFromEpochChange(join(root, 'clientA-pre-recovery-backup'));
    assert.equal(recovery.ok, true);
    assert.equal(recovery.previousEpoch, 1);
    assert.equal(recovery.newEpoch, 2);
    assert.ok(existsSync(join(recovery.localBackupDir, 'manifest.json')));
    assert.ok(recovery.rescuedNewEntities >= 1, 'Must rescue post-snapshot node');
    assert.ok(recovery.rescuedAppendEvents >= 1, 'Must rescue post-snapshot review/activity');
    assert.equal(recovery.status.epochMismatch, false);

    // Verify restored VPS #2 now holds the rescued post-snapshot node AND both reviews!
    const srv2PostNode = srv2.dbHandle.db
      .prepare(`SELECT title FROM nodes WHERE id = 'nod_after_snap'`)
      .get() as { title: string } | undefined;
    assert.equal(srv2PostNode?.title, '快照后新建的重要闪卡');
    const srv2RevCount = (
      srv2.dbHandle.db.prepare(`SELECT count(*) AS c FROM review_logs WHERE node_id = ?`).get(card.id) as { c: number }
    ).c;
    assert.equal(srv2RevCount, 2, 'Restored VPS must contain both pre-snapshot and rescued post-snapshot reviews');

    // Client B recovers to epoch 2 and receives the rescued history + can still open PDF intact!
    await clientB.worker.recoverFromEpochChange(join(root, 'clientB-pre-recovery-backup'));
    assert.equal(clientB.store.getNodeDetail('nod_after_snap')?.title, '快照后新建的重要闪卡');
    assert.equal(clientB.store.blobStore.has(doc.blob_sha256), true);
  } finally {
    clientA?.close();
    clientB?.close();
    if (srv1) await srv1.close();
    if (srv2) await srv2.close();
    rmSync(root, { recursive: true, force: true });
  }
});
