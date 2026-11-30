import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobStore, MemoFlowStore, openMemoFlowDatabase } from '@memoflow/db';
import { MemoryPersistenceAdapter, MobileMemoFlowEngine } from '@memoflow/mobile-engine';
import { startSyncServer, type RunningSyncServer } from '../sync-server.js';
import { LocalSyncWorker } from '../sync-client.js';

interface DesktopClient {
  dir: string;
  store: MemoFlowStore;
  worker: LocalSyncWorker;
  close: () => void;
}

function createDesktopClient(rootDir: string, name: string): DesktopClient {
  const dir = join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  const handle = openMemoFlowDatabase({ dbPath: join(dir, 'memoflow.db'), synchronous: 'FULL' });
  const blobStore = new BlobStore(dir);
  const store = new MemoFlowStore(handle, blobStore);
  const worker = new LocalSyncWorker(store, dir);
  return { dir, store, worker, close: () => handle.close() };
}

test('Cross-Platform 3-Way E2E: Desktop (Windows/Linux SQLite) <-> VPS Sync Server <-> Android (MobileMemoFlowEngine)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-3way-android-'));
  let srv: RunningSyncServer | null = null;
  let desktop: DesktopClient | null = null;

  try {
    srv = await startSyncServer({
      dataDir: join(root, 'vps'),
      host: '127.0.0.1',
      port: 0,
    });

    // Verify strict CORS preflight for Capacitor Android origin vs rejected public origin
    const capOptions = await fetch(`${srv.baseUrl}/api/sync/handshake`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization',
      },
    });
    assert.equal(capOptions.status, 204);
    assert.equal(capOptions.headers.get('access-control-allow-origin'), 'https://localhost');

    const evilOptions = await fetch(`${srv.baseUrl}/api/sync/handshake`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilOptions.status, 204);
    assert.equal(evilOptions.headers.get('access-control-allow-origin'), null);

    // 1) Desktop creates Track + PDF + Anchor + Active Flashcard, then syncs to VPS
    desktop = createDesktopClient(root, 'desktop-linux-win');
    const desktopTok = srv.issueToken(desktop.store.deviceId, 'desktop-workstation');
    desktop.worker.updateConfig({ remoteUrl: srv.baseUrl, token: desktopTok.token, enabled: true });

    const t0 = Date.UTC(2026, 10, 1, 8, 0, 0);
    const track = desktop.store.createTrack('op_trk_1', { name: 'Linux 内核与算法', color: '#1b7a43' }).result;
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n% MemoFlow 3-way binary payload\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));
    const doc = desktop.store.ingestDocument(
      'op_doc_1',
      {
        trackId: track.id,
        title: 'CSAPP-Ch3',
        fileExt: 'pdf',
        bytes: pdfBytes,
        mimeType: 'application/pdf',
        totalPages: 42,
      },
      t0 + 100,
    ).result;

    const anchor = desktop.store.createReadingAnchor(
      'op_anc_1',
      {
        documentId: doc.id,
        pageNumber: 7,
        selectedText: '栈帧对齐与返回地址',
        surroundingText: 'x86-64 System V ABI 要求调用前 16 字节对齐',
        userQuestion: '为什么要 16 字节对齐？',
        setActive: true,
      },
      t0 + 200,
    ).result;

    const card = desktop.store.createNode(
      'op_card_1',
      {
        type: 'item',
        trackId: track.id,
        documentId: doc.id,
        originAnchorId: anchor.id,
        title: 'x86-64 调用前栈对齐字节数',
        contentMd: 'System V AMD64 ABI 要求 `call` 指令前 `%rsp` 按多少字节对齐？',
        answerMd: '16 字节对齐（SIMD `movaps` 要求）。',
        priority: 85,
      },
      t0 + 300,
    ).result;

    const deskPush1 = await desktop.worker.runSync();
    assert.equal(deskPush1.ok, true, deskPush1.error ?? '');
    assert.equal(deskPush1.uploadedBlobs, 1);

    // 2) Android MobileMemoFlowEngine joins fresh, pulls everything, and downloads PDF bytes bit-for-bit
    const androidPersistence = new MemoryPersistenceAdapter();
    const android = new MobileMemoFlowEngine(androidPersistence, {
      fetchFn: (url, init) => fetch(url, init),
    });
    await android.init();
    const androidStatus = await android.getSyncStatus();
    const androidTok = srv.issueToken(androidStatus.deviceId, 'pixel-android');
    await android.updateSyncConfig({ remoteUrl: srv.baseUrl, token: androidTok.token, enabled: true });

    const andPull1 = await android.runSync();
    assert.equal(andPull1.ok, true, andPull1.error ?? '');
    assert.ok(andPull1.pulledEntries >= 1, 'Expected at least 1 baseline or incremental sync entry');
    assert.equal(andPull1.downloadedBlobs, 1);

    const androidTracks = await android.listTracks();
    assert.equal(androidTracks.length, 1);
    assert.equal(androidTracks[0]!.id, track.id);
    assert.equal(androidTracks[0]!.name, 'Linux 内核与算法');

    const androidPdfBytes = await android.getDocumentBytes(doc.id);
    assert.deepEqual(Buffer.from(androidPdfBytes), Buffer.from(pdfBytes));

    // 3) Offline concurrent reviews (same millisecond!) + concurrent title edit conflict
    const tReview = Date.UTC(2026, 10, 2, 10, 0, 0);
    desktop.store.submitReview(
      'op_rev_desk',
      { nodeId: card.id, action: 'fsrs_rate', rating: 3, elapsedMs: 1800 },
      tReview,
    );
    await android.submitReview(
      'op_rev_android',
      { nodeId: card.id, action: 'fsrs_rate', rating: 1, elapsedMs: 2400 },
      tReview,
    );

    // Concurrent title edits on the same card
    desktop.store.updateNode('op_edit_desk', card.id, { title: 'x86-64 栈对齐（桌面版）' }, tReview + 10);
    await android.updateNode('op_edit_android', card.id, { title: 'x86-64 栈对齐（安卓离线版）' }, tReview + 20);

    // Android also creates a brand new offline Markdown note + document while offline
    const mdBytes = new Uint8Array(Buffer.from('# Android 离线摘录\n\n红黑树五条不变式。\n', 'utf8'));
    const mobileDoc = (
      await android.ingestDocument(
        'op_mob_doc',
        {
          trackId: track.id,
          title: '红黑树笔记',
          fileExt: 'md',
          bytes: mdBytes,
          mimeType: 'text/markdown; charset=utf-8',
        },
        tReview + 30,
      )
    ).result;
    const mobileCard = (
      await android.createNode(
        'op_mob_card',
        {
          type: 'item',
          trackId: track.id,
          documentId: mobileDoc.id,
          title: '红黑树黑高性质',
          contentMd: '从任一节点到其所有叶子的简单路径包含相同的什么？',
          answerMd: '相同数量的黑色节点（黑高 $bh(x)$）。',
          priority: 80,
        },
        tReview + 40,
      )
    ).result;

    // 4) Sync both ways: Desktop pushes first, Android pushes & detects title conflict while reviews merge cleanly
    const deskSync2 = await desktop.worker.runSync();
    assert.equal(deskSync2.ok, true, deskSync2.error ?? '');

    const andSync2 = await android.runSync();
    assert.equal(andSync2.ok, true, andSync2.error ?? '');
    assert.equal(andSync2.pushedConflicts, 1, 'Expected exactly 1 concurrent title edit conflict on Android');
    assert.equal(andSync2.uploadedBlobs, 1, 'Expected Android offline Markdown blob to upload');

    // Desktop pulls Android's review + new Markdown doc + new card
    const deskSync3 = await desktop.worker.runSync();
    assert.equal(deskSync3.ok, true, deskSync3.error ?? '');
    assert.equal(deskSync3.downloadedBlobs, 1);

    // 5) Verify deterministic bit-for-bit FSRS-6 convergence between Desktop SQLite and Android MobileEngine!
    const deskCardAfter = desktop.store.getNodeDetail(card.id)!;
    const andCardAfter = (await android.getNodeDetail(card.id))!;
    assert.equal(deskCardAfter.reps, 2);
    assert.equal(andCardAfter.reps, 2);
    assert.equal(deskCardAfter.lapses, andCardAfter.lapses);
    assert.equal(deskCardAfter.due_at, andCardAfter.due_at);
    assert.equal(deskCardAfter.fsrs_json, andCardAfter.fsrs_json, 'Desktop and Android FSRS-6 state MUST be bit-for-bit identical');

    // Verify heatmap score convergence
    const deskHm = desktop.store.getHeatmap({ days: 7, nowMs: tReview + 1000 });
    const andHm = await android.getHeatmap({ days: 7, nowMs: tReview + 1000 });
    assert.equal(deskHm.todayScoreGlobal, andHm.todayScoreGlobal);
    assert.equal(deskHm.currentStreakGlobal, andHm.currentStreakGlobal);

    // Verify Android offline Markdown doc & card arrived on Desktop byte-for-byte
    const deskMobCard = desktop.store.getNodeDetail(mobileCard.id);
    assert.ok(deskMobCard);
    assert.equal(deskMobCard.title, '红黑树黑高性质');
    const deskMobDocBytes = readFileSync(desktop.store.blobStore.getAbsolutePath(mobileDoc.blob_sha256));
    assert.deepEqual(Buffer.from(deskMobDocBytes), Buffer.from(mdBytes));

    // 6) Android resolves title conflict with 'keep_mine' and syncs -> Desktop converges with 0 second-round conflicts
    const conflicts = await android.listConflicts();
    assert.equal(conflicts.length, 1);
    const res = await android.resolveConflict(conflicts[0]!.id, 'keep_mine');
    assert.equal(res.resolved, true);
    assert.ok(res.newOpId);

    const andSync3 = await android.runSync();
    assert.equal(andSync3.ok, true, andSync3.error ?? '');
    assert.equal(andSync3.pushedConflicts, 0);

    const deskSync4 = await desktop.worker.runSync();
    assert.equal(deskSync4.ok, true, deskSync4.error ?? '');
    assert.equal(desktop.store.getNodeDetail(card.id)!.title, 'x86-64 栈对齐（安卓离线版）');
    assert.equal((await android.getNodeDetail(card.id))!.title, 'x86-64 栈对齐（安卓离线版）');
    assert.equal((await android.listConflicts()).length, 0);

    // 7) Verify Android Today Queue returns valid TodayQueuePayload shape
    const andQueue = await android.getTodayQueue({ mode: 'mixed', nowMs: tReview + 3600_000 });
    assert.ok(andQueue.studyDayKey.length === 10);
    assert.ok(andQueue.stats.item !== undefined);
    assert.ok(typeof andQueue.hydratedNodes === 'object');
  } finally {
    desktop?.close();
    if (srv) await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});
