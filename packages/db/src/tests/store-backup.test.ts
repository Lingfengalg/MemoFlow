import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BlobStore,
  createConsistentBackup,
  IdempotencyConflictError,
  MemoFlowStore,
  openMemoFlowDatabase,
  restoreBackupToEmptyDir,
} from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..', '..');

test('Phase 1A full offline workflow + idempotent retries + postpone/undo + consistent backup & empty-dir restore', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'memoflow-p1a-work-'));
  const backupDir = mkdtempSync(join(tmpdir(), 'memoflow-p1a-bkp-'));
  const restoreDir = join(tmpdir(), `memoflow-p1a-restore-${Date.now()}`);

  const handle = openMemoFlowDatabase({ dbPath: join(workDir, 'memoflow.db') });
  let handleClosed = false;
  try {
    const blobs = new BlobStore(workDir);
    const store = new MemoFlowStore(handle, blobs);

    const t0 = Date.UTC(2026, 10, 30, 5, 0, 0); // 2026-11-30 13:00+08

    // 1. Create Track & import fixture PDF
    const trk = store.createTrack('op_trk_1', { name: '计算机与线代', slug: 'cs-la' }).result;
    const pdfBytes = readFileSync(resolve(repoRoot, 'tests', 'fixtures', 'sample-bookmarked-text.pdf'));
    const doc = store.ingestDocument(
      'op_doc_1',
      {
        trackId: trk.id,
        title: 'Sample CS & LA Textbook',
        fileExt: 'pdf',
        mimeType: 'application/pdf',
        bytes: pdfBytes,
        totalPages: 2,
      },
      t0,
    ).result;
    assert.equal(doc.total_pages, 2);

    // 2. Create manual chapter bound to page 1..2 & create reading anchor with synthetic crop PNG
    const ch = store.createChapter('op_ch_1', {
      trackId: trk.id,
      title: '第1章 指针与矩阵',
      documentId: doc.id,
      pageStart: 1,
      pageEnd: 2,
    }).result;
    const fakeCrop = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const anc = store.createReadingAnchor(
      'op_anc_1',
      {
        documentId: doc.id,
        pageNumber: 1,
        rect: { v: 1, space: 'pdf-user', rects: [[72, 680, 320, 730]] },
        selectedText: 'Array names do not decay inside sizeof',
        cropPngBytes: fakeCrop,
        userQuestion: 'sizeof(arr) 为什么不退化？',
        setActive: true,
      },
      t0,
    ).result;
    assert.equal(store.getActiveAnchor()?.id, anc.id);
    store.setReaderLastPage(doc.id, 2);

    // 3. Create 2 prerequisite Topics (A & B) and 1 Exercise bound to both -> starts LOCKED
    const topicA = store.createNode(
      'op_top_a',
      {
        type: 'topic',
        trackId: trk.id,
        chapterId: ch.id,
        documentId: doc.id,
        originAnchorId: anc.id,
        title: '数组名在 sizeof 下不退化',
        contentMd: '要点摘录',
        isExtract: true,
      },
      t0,
    ).result;
    const topicB = store.createNode(
      'op_top_b',
      {
        type: 'topic',
        trackId: trk.id,
        chapterId: ch.id,
        title: '矩阵可逆等价条件',
        contentMd: 'det(A) != 0',
      },
      t0,
    ).result;
    const exercise = store.createNode(
      'op_ex_1',
      {
        type: 'exercise',
        trackId: trk.id,
        chapterId: ch.id,
        title: '手写指针与矩阵运算',
        sourceCodeRef: 'P3372',
        prerequisiteTopicIds: [topicA.id, topicB.id],
      },
      t0,
    ).result;
    assert.equal(exercise.status, 'locked');

    // 4. Mark Topic A understood -> Exercise MUST stay locked
    const rA = store.submitReview('op_rev_a', { nodeId: topicA.id, action: 'topic_understood' }, t0 + 1000).result;
    assert.equal(rA.unlockedExerciseIds.length, 0);
    assert.equal(store.getNodeDetail(exercise.id)?.status, 'locked');

    // 5. Mark Topic B understood -> Exercise MUST unlock once!
    const rB = store.submitReview('op_rev_b', { nodeId: topicB.id, action: 'topic_understood' }, t0 + 2000).result;
    assert.deepEqual(rB.unlockedExerciseIds, [exercise.id]);
    assert.equal(store.getNodeDetail(exercise.id)?.status, 'active');

    // 6. Rate Exercise Again (1) + backtrack Topic A -> Topic A returns active + boosted, Exercise stays active (never re-locks!)
    store.submitReview('op_rev_ex1', { nodeId: exercise.id, action: 'fsrs_rate', rating: 1 }, t0 + 3000);
    const bt = store.backtrackExercise(
      'op_bt_1',
      {
        exerciseId: exercise.id,
        topicIds: [topicA.id],
        wrongCauseNote: '忘记 &arr+1 步长是整个数组大小',
        draftCard: {
          title: '&arr + 1 的步长是多少？',
          contentMd: '已知 `int arr[4];`，`&arr + 1` 移动多少字节？',
          answerMd: '`sizeof(arr)` 即 `4 * sizeof(int)` 字节',
          cardSubtype: 'qa',
        },
      },
      t0 + 4000,
    ).result;
    assert.deepEqual(bt.boostedTopicIds, [topicA.id]);
    assert.ok(bt.draftNodeId);
    assert.equal(store.getNodeDetail(topicA.id)?.status, 'active');
    assert.equal(store.getNodeDetail(topicA.id)?.priority_boost, 15);
    assert.equal(store.getNodeDetail(exercise.id)?.status, 'active');

    // 7. Draft Tray: draft is NOT in review queue until approved
    assert.equal(store.listDrafts().length, 1);
    const approvedItem = store.approveDraft('op_appr_1', bt.draftNodeId!, undefined, t0 + 5000).result;
    assert.equal(approvedItem.status, 'active');
    assert.equal(store.listDrafts().length, 0);

    // 8. Rate Item Good (3) TWICE with SAME op_id -> idempotent replay, ZERO duplicate review or score!
    const rate1 = store.submitReview('op_rate_item_1', { nodeId: approvedItem.id, action: 'fsrs_rate', rating: 3 }, t0 + 6000);
    const rate1Dup = store.submitReview('op_rate_item_1', { nodeId: approvedItem.id, action: 'fsrs_rate', rating: 3 }, t0 + 6000);
    assert.equal(rate1.replayed, false);
    assert.equal(rate1Dup.replayed, true);
    assert.deepEqual(rate1.result, rate1Dup.result);

    // Same op_id with DIFFERENT payload -> 409 IdempotencyConflictError
    assert.throws(
      () => store.submitReview('op_rate_item_1', { nodeId: approvedItem.id, action: 'fsrs_rate', rating: 1 }, t0 + 6000),
      IdempotencyConflictError,
    );

    // 9. Postpone preview -> review one card -> apply skips reviewed card -> undo restores remaining
    store.updateSettings('op_cfg_budget', { dailyBudget: { item: 2, topic: 5, exercise: 3 } });
    const extraItems: string[] = [];
    for (let i = 0; i < 6; i++) {
      const it = store.createNode(
        `op_it_${i}`,
        { type: 'item', trackId: trk.id, title: `Card ${i}`, priority: 50 + i },
        t0,
      ).result;
      extraItems.push(it.id);
    }
    const pv = store.previewPostpone(t0 + 7000);
    assert.ok(pv.preview.moves.length >= 2);
    const reviewedBeforeApply = pv.preview.moves[0]!.nodeId;
    store.submitReview('op_rev_mid', { nodeId: reviewedBeforeApply, action: 'fsrs_rate', rating: 3 }, t0 + 8000);
    const applied = store.applyPostpone('op_pp_apply', pv.previewId, t0 + 9000).result;
    assert.ok(applied.skippedNodeIds.includes(reviewedBeforeApply));
    assert.ok(applied.appliedCount >= 1);
    const undone = store.undoPostpone('op_pp_undo', applied.batchId).result;
    assert.equal(undone.restoredCount, applied.appliedCount);

    // 10. Create consistent backup (SQLite VACUUM INTO + all referenced blobs: PDF + crop PNG)
    const preHeatmap = store.getHeatmap({ nowMs: t0 + 10_000, days: 7 });
    const manifest = createConsistentBackup(handle, blobs, backupDir);
    assert.equal(manifest.complete, true);
    assert.equal(manifest.missingBlobs.length, 0);
    assert.equal(manifest.blobs.length, 2); // PDF + crop PNG!
    handle.close();
    handleClosed = true;

    // 11. Restore into brand-new empty directory and verify EVERY artifact & score matches!
    const restoredReport = restoreBackupToEmptyDir(backupDir, restoreDir);
    assert.equal(restoredReport.ok, true);
    assert.equal(restoredReport.restoredBlobs, 2);
    assert.equal(restoredReport.integrityCheck, 'ok');
    assert.equal(restoredReport.foreignKeyViolations, 0);

    const restoredHandle = openMemoFlowDatabase({ dbPath: join(restoreDir, 'memoflow.db') });
    const restoredBlobs = new BlobStore(restoreDir);
    const restoredStore = new MemoFlowStore(restoredHandle, restoredBlobs);
    try {
      const restoredDoc = restoredStore.getDocument(doc.id)!;
      assert.equal(restoredDoc.last_page, 2);
      assert.equal(existsSync(restoredBlobs.getAbsolutePath(restoredDoc.blob_sha256)), true);
      assert.deepEqual(readFileSync(restoredBlobs.getAbsolutePath(restoredDoc.blob_sha256)), pdfBytes);

      const postHeatmap = restoredStore.getHeatmap({ nowMs: t0 + 10_000, days: 7 });
      assert.equal(postHeatmap.todayScoreGlobal, preHeatmap.todayScoreGlobal);
      assert.equal(restoredStore.getNodeDetail(exercise.id)?.status, 'active');
    } finally {
      restoredHandle.close();
    }

    // 12. Deliberately delete one blob from backup -> restore MUST reject as incomplete!
    const doomedBlob = join(backupDir, manifest.blobs[0]!.relPath);
    unlinkSync(doomedBlob);
    const badTarget = join(tmpdir(), `memoflow-p1a-badrestore-${Date.now()}`);
    assert.throws(() => restoreBackupToEmptyDir(backupDir, badTarget));
    assert.equal(existsSync(badTarget), false);
  } finally {
    if (!handleClosed) {
      try { handle.close(); } catch { /* ignore */ }
    }
    rmSync(workDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(restoreDir, { recursive: true, force: true });
  }
});
