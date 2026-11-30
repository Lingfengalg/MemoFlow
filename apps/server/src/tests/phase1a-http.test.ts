import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalEngine } from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..', '..');

test('Phase 1A HTTP E2E: offline daily study loop -> restart persistence -> full backup -> clean restore', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'memoflow-http-p1a-'));
  const backupDir = mkdtempSync(join(tmpdir(), 'memoflow-http-bkp-'));
  const restoreDir = join(tmpdir(), `memoflow-http-restore-${Date.now()}`);

  const pdfBytes = readFileSync(resolve(repoRoot, 'tests', 'fixtures', 'sample-bookmarked-text.pdf'));
  let docId = '';
  let trackId = '';
  let exerciseId = '';
  let itemId = '';
  let initialTodayScore = 0;

  try {
    // Session 1: Create track, upload PDF via raw binary stream, extract topic, unlock exercise, review & backup
    const eng1 = await startLocalEngine({ dataDir: workDir, idleExitMs: 0 });
    const authHeaders = { Authorization: `Bearer ${eng1.token}` };
    const base = `http://127.0.0.1:${eng1.port}`;

    try {
      const trkRes = (await fetch(`${base}/api/tracks`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'http_trk_1', name: 'C语言核心', slug: 'c-core' }),
      }).then((r) => r.json())) as { result: { id: string } };
      trackId = trkRes.result.id;

      // Upload raw PDF bytes
      const docRes = (await fetch(`${base}/api/documents/upload-raw`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'x-memoflow-op-id': 'http_doc_1',
          'x-memoflow-title': encodeURIComponent('C Pointers Fixture'),
          'x-memoflow-ext': 'pdf',
          'x-memoflow-mime': 'application/pdf',
          'x-memoflow-track-id': trackId,
          'x-memoflow-pages': '2',
        },
        body: pdfBytes,
      }).then((r) => r.json())) as { result: { id: string; blob_sha256: string } };
      docId = docRes.result.id;

      // Verify PDF file downloads cleanly byte-for-byte
      const downloadedResp = await fetch(`${base}/api/documents/${docId}/file`, { headers: authHeaders });
      const downloaded = Buffer.from(await downloadedResp.bytes());
      assert.deepEqual(downloaded, pdfBytes);

      // Update reader page to 2
      await fetch(`${base}/api/documents/${docId}/reader-state`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lastPage: 2 }),
      });

      // Create Topic + Locked Exercise + Manual Item
      const topRes = (await fetch(`${base}/api/nodes`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opId: 'http_top_1',
          type: 'topic',
          trackId,
          documentId: docId,
          title: 'sizeof 与数组名不退化',
          contentMd: 'Array names do not decay inside sizeof',
          isExtract: true,
        }),
      }).then((r) => r.json())) as { result: { id: string } };

      const exRes = (await fetch(`${base}/api/nodes`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opId: 'http_ex_1',
          type: 'exercise',
          trackId,
          title: '指针步长手写题',
          sourceCodeRef: 'P3372',
          prerequisiteTopicIds: [topRes.result.id],
        }),
      }).then((r) => r.json())) as { result: { id: string; status: string } };
      assert.equal(exRes.result.status, 'locked');
      exerciseId = exRes.result.id;

      const itRes = (await fetch(`${base}/api/nodes`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opId: 'http_it_1',
          type: 'item',
          trackId,
          title: 'sizeof(arr) 是否退化？',
          contentMd: '在 C 语言中 `sizeof(arr)` 的结果是指针大小还是数组总字节数？',
          answerMd: '数组总字节数（不退化）',
        }),
      }).then((r) => r.json())) as { result: { id: string } };
      itemId = itRes.result.id;

      // Mark topic understood -> unlocks exercise
      const revTop = (await fetch(`${base}/api/queue/review`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'http_rev_top', nodeId: topRes.result.id, action: 'topic_understood' }),
      }).then((r) => r.json())) as { result: { unlockedExerciseIds: string[] } };
      assert.deepEqual(revTop.result.unlockedExerciseIds, [exerciseId]);

      // Rate exercise solo Good (3) + duplicate retry -> must count once
      const revEx1 = (await fetch(`${base}/api/queue/review`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'http_rev_ex', nodeId: exerciseId, action: 'fsrs_rate', rating: 3, effortMode: 'solo' }),
      }).then((r) => r.json())) as { replayed: boolean };
      const revEx2 = (await fetch(`${base}/api/queue/review`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'http_rev_ex', nodeId: exerciseId, action: 'fsrs_rate', rating: 3, effortMode: 'solo' }),
      }).then((r) => r.json())) as { replayed: boolean };
      assert.equal(revEx1.replayed, false);
      assert.equal(revEx2.replayed, true);

      // Rate item Good (3)
      await fetch(`${base}/api/queue/review`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'http_rev_it', nodeId: itemId, action: 'fsrs_rate', rating: 3 }),
      });

      // Score = extract(1) + topic_understood(3) + exercise_solo(5) + item_pass(1) = 10 -> Streak 1!
      const hm = (await fetch(`${base}/api/heatmap?days=7`, { headers: authHeaders }).then((r) => r.json())) as {
        todayScoreGlobal: number;
        currentStreakGlobal: number;
        todayCompletedGlobal: boolean;
      };
      assert.equal(hm.todayScoreGlobal, 10);
      assert.equal(hm.todayCompletedGlobal, true);
      assert.equal(hm.currentStreakGlobal, 1);
      initialTodayScore = hm.todayScoreGlobal;

      // Create full consistent backup via API
      const bkpRes = (await fetch(`${base}/api/backup/create`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ destDir: backupDir }),
      }).then((r) => r.json())) as { complete: boolean; blobs: unknown[] };
      assert.equal(bkpRes.complete, true);
      assert.equal(bkpRes.blobs.length, 1);
    } finally {
      await eng1.close();
    }

    // Session 2: Restart engine on same workDir -> verify full persistence
    const eng2 = await startLocalEngine({ dataDir: workDir, idleExitMs: 0 });
    try {
      const h2 = { Authorization: `Bearer ${eng2.token}` };
      const base2 = `http://127.0.0.1:${eng2.port}`;
      const hm2 = (await fetch(`${base2}/api/heatmap?days=7`, { headers: h2 }).then((r) => r.json())) as {
        todayScoreGlobal: number;
      };
      assert.equal(hm2.todayScoreGlobal, initialTodayScore);

      // Restore backup into brand-new empty restoreDir
      const rstRes = (await fetch(`${base2}/api/backup/restore`, {
        method: 'POST',
        headers: { ...h2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupDir, targetDataDir: restoreDir }),
      }).then((r) => r.json())) as { ok: boolean; restoredBlobs: number };
      assert.equal(rstRes.ok, true);
      assert.equal(rstRes.restoredBlobs, 1);
    } finally {
      await eng2.close();
    }

    // Session 3: Boot engine directly on restored empty-dir copy -> verify PDF, page 2, exercise active, heatmap = 10!
    const eng3 = await startLocalEngine({ dataDir: restoreDir, idleExitMs: 0 });
    try {
      const h3 = { Authorization: `Bearer ${eng3.token}` };
      const base3 = `http://127.0.0.1:${eng3.port}`;

      const docRestored = (await fetch(`${base3}/api/documents/${docId}`, { headers: h3 }).then((r) => r.json())) as {
        last_page: number;
      };
      assert.equal(docRestored.last_page, 2);

      const pdfRestoredResp = await fetch(`${base3}/api/documents/${docId}/file`, { headers: h3 });
      const pdfRestored = Buffer.from(await pdfRestoredResp.bytes());
      assert.deepEqual(pdfRestored, pdfBytes);

      const hm3 = (await fetch(`${base3}/api/heatmap?days=7`, { headers: h3 }).then((r) => r.json())) as {
        todayScoreGlobal: number;
        currentStreakGlobal: number;
      };
      assert.equal(hm3.todayScoreGlobal, 10);
      assert.equal(hm3.currentStreakGlobal, 1);
    } finally {
      await eng3.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(restoreDir, { recursive: true, force: true });
  }
});
