import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BlobStore,
  FutureSchemaVersionError,
  MemoFlowStore,
  openMemoFlowDatabase,
  writeReadableMarkdownExport,
} from '../index.js';

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('Phase 4: Legacy v1/v2 database auto-backups before migrating to v3, and future schema is refused untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-p4-upg-'));
  try {
    const migrationsDir = resolve(process.cwd(), 'dist', 'migrations');
    const sql1 = readFileSync(join(migrationsDir, '001_core.sql'), 'utf8');
    const sql2 = readFileSync(join(migrationsDir, '002_fts.sql'), 'utf8');

    // 1. Create a genuine legacy schema v2 database with existing user data
    const v2DbPath = join(root, 'memoflow.db');
    const raw = new DatabaseSync(v2DbPath);
    raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    raw.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;`);
    raw.exec(sql1);
    raw.exec(sql2);
    raw.prepare(`INSERT INTO schema_migrations(version, applied_at) VALUES (1, 1700000000000), (2, 1700000001000)`).run();
    raw.prepare(`INSERT INTO local_state(key, value_json) VALUES ('search_backend', '"fts5_trigram"')`).run();
    raw.prepare(`INSERT INTO tracks(id, name, slug) VALUES ('trk_legacy', '线性代数', 'la')`).run();
    raw.prepare(
      `INSERT INTO nodes(id, type, track_id, title, content_md, answer_md, status, created_at)
       VALUES ('nod_legacy', 'item', 'trk_legacy', '旧版特征值卡片', '$Av = \\lambda v$', '特征方程 $\\det(A-\\lambda I)=0$', 'active', 1700000002000)`,
    ).run();
    raw.close();

    // 2. Open with current engine -> MUST auto-backup pre-v2-to-v3 and migrate cleanly to v3
    const upgraded = openMemoFlowDatabase({ dbPath: v2DbPath });
    try {
      assert.equal(upgraded.schemaVersion, 3);
      assert.ok(upgraded.preMigrationBackupDir, 'Expected automatic pre-migration safety backup');
      assert.ok(existsSync(join(upgraded.preMigrationBackupDir!, 'memoflow.db')));
      assert.ok(existsSync(join(upgraded.preMigrationBackupDir!, 'upgrade-meta.json')));

      const meta = JSON.parse(readFileSync(join(upgraded.preMigrationBackupDir!, 'upgrade-meta.json'), 'utf8')) as {
        fromSchemaVersion: number;
        toSchemaVersion: number;
        verifiedIntegrityOk: boolean;
      };
      assert.equal(meta.fromSchemaVersion, 2);
      assert.equal(meta.toSchemaVersion, 3);
      assert.equal(meta.verifiedIntegrityOk, true);

      // Existing user node survived upgrade intact
      const node = upgraded.db.prepare(`SELECT title FROM nodes WHERE id = 'nod_legacy'`).get() as { title: string };
      assert.equal(node.title, '旧版特征值卡片');

      // Readable Markdown + JSON export works cleanly on upgraded library
      const store = new MemoFlowStore(upgraded, new BlobStore(root));
      const exportDir = join(root, 'md-export');
      const exp = writeReadableMarkdownExport(store, exportDir);
      assert.equal(exp.stats.tracks, 1);
      assert.equal(exp.stats.nodes, 1);
      assert.ok(existsSync(join(exportDir, 'README.md')));
      assert.ok(existsSync(join(exportDir, 'memoflow-export.json')));
      assert.ok(existsSync(join(exportDir, 'tracks', 'la', 'index.md')));
      const readme = readFileSync(join(exportDir, 'README.md'), 'utf8');
      assert.ok(readme.includes('线性代数'));
      assert.ok(!readme.includes(root), 'Readable export must never leak local absolute host paths');
    } finally {
      upgraded.close();
    }

    // 3. Future schema v99 protection: old binary MUST refuse to open/write & leave file untouched
    const futureDbPath = join(root, 'future.db');
    const fdb = new DatabaseSync(futureDbPath);
    fdb.exec('PRAGMA journal_mode = DELETE;');
    fdb.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;`);
    fdb.prepare(`INSERT INTO schema_migrations(version, applied_at) VALUES (99, 1800000000000)`).run();
    fdb.close();

    const hashBefore = sha256File(futureDbPath);
    assert.throws(
      () => openMemoFlowDatabase({ dbPath: futureDbPath }),
      (err: unknown) => err instanceof FutureSchemaVersionError && err.foundVersion === 99,
    );
    assert.equal(sha256File(futureDbPath), hashBefore, 'Future schema database must remain byte-for-byte untouched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
