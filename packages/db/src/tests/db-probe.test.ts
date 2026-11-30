import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoFlowDatabase, probeDatabaseCapabilities, searchNodes, BlobStore } from '../index.js';

test('Phase 0 SQLite probe: WAL, FULL, FK constraints, trigram >=3 & short-word fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memoflow-db-probe-'));
  const dbPath = join(dir, 'test.db');
  try {
    const handle = openMemoFlowDatabase({ dbPath });
    try {
      const report = probeDatabaseCapabilities(handle);
      assert.equal(report.journalMode.toLowerCase(), 'wal');
      assert.equal(report.synchronous, 2); // FULL = 2
      assert.equal(report.foreignKeys, 1);
      assert.equal(report.schemaVersion, 3);
      assert.equal(report.trigramSupported, true);
      assert.equal(report.searchBackend, 'fts5_trigram');
      assert.equal(report.integrityCheck, 'ok');
      assert.equal(report.foreignKeyViolations, 0);

      // Insert track & nodes with Chinese, C++, code refs, quotes
      handle.db
        .prepare(`INSERT INTO tracks(id, name, slug) VALUES (?, ?, ?)`)
        .run('trk_la', '线性代数', 'linear-algebra');
      handle.db
        .prepare(
          `INSERT INTO nodes(id, type, track_id, title, content_md, answer_md, source_code_ref, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'nod_1',
          'topic',
          'trk_la',
          '矩阵可逆性等价条件',
          '探讨 C++ 与 "栈" 内存模型及矩阵特征值',
          'det(A) != 0',
          'P3372',
          'active',
          1700000000000,
        );

      // Reject invalid foreign key
      assert.throws(() => {
        handle.db
          .prepare(
            `INSERT INTO nodes(id, type, track_id, title, status, created_at)
             VALUES ('nod_bad_fk', 'topic', 'trk_nonexistent', 'bad', 'active', 1700000000000)`,
          )
          .run();
      });

      // Reject invalid status for node type (topic cannot be 'locked')
      assert.throws(() => {
        handle.db
          .prepare(
            `INSERT INTO nodes(id, type, track_id, title, status, created_at)
             VALUES ('nod_bad_st', 'topic', 'trk_la', 'bad', 'locked', 1700000000000)`,
          )
          .run();
      });

      // >= 3 codepoints -> FTS5 trigram
      const r3 = searchNodes(handle, '可逆性');
      assert.equal(r3.backend, 'fts_trigram');
      assert.equal(r3.hits.length, 1);

      const rRef = searchNodes(handle, 'P3372');
      assert.equal(rRef.backend, 'fts_trigram');
      assert.equal(rRef.hits.length, 1);

      const rCpp = searchNodes(handle, 'c++');
      assert.equal(rCpp.backend, 'fts_trigram');
      assert.equal(rCpp.hits.length, 1);

      const rQuoted = searchNodes(handle, '"栈"');
      assert.equal(rQuoted.backend, 'fts_trigram');
      assert.equal(rQuoted.hits.length, 1);

      // < 3 codepoints -> instr fallback MUST hit "矩阵" and "栈"
      const r2 = searchNodes(handle, '矩阵');
      assert.equal(r2.backend, 'instr_fallback');
      assert.equal(r2.hits.length, 1);

      const r1 = searchNodes(handle, '栈');
      assert.equal(r1.backend, 'instr_fallback');
      assert.equal(r1.hits.length, 1);

      // Soft delete removes from search index; restore brings back
      handle.db.prepare(`UPDATE nodes SET deleted_at = ? WHERE id = 'nod_1'`).run(1700000001000);
      assert.equal(searchNodes(handle, '可逆性').hits.length, 0);
      assert.equal(searchNodes(handle, '矩阵').hits.length, 0);

      handle.db.prepare(`UPDATE nodes SET deleted_at = NULL WHERE id = 'nod_1'`).run();
      assert.equal(searchNodes(handle, '可逆性').hits.length, 1);
      assert.equal(searchNodes(handle, '矩阵').hits.length, 1);

      // BlobStore atomic content-addressed storage & deduplication
      const blobs = new BlobStore(dir);
      const payload = new TextEncoder().encode('MemoFlow Phase 0 Blob Probe');
      const first = blobs.putBuffer(payload);
      const second = blobs.putBuffer(payload);
      assert.equal(first.deduplicated, false);
      assert.equal(second.deduplicated, true);
      assert.equal(first.sha256, second.sha256);
      assert.equal(blobs.has(first.sha256), true);

      const post = probeDatabaseCapabilities(handle);
      assert.equal(post.integrityCheck, 'ok');
      assert.equal(post.foreignKeyViolations, 0);
    } finally {
      handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
