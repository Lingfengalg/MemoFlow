import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifySearchQuery } from '@memoflow/core';

export const LATEST_SCHEMA_VERSION = 3;

export type SearchBackend = 'fts5_trigram' | 'scan';

export interface OpenDatabaseOptions {
  dbPath: string; // absolute path or ':memory:'
  synchronous?: 'FULL' | 'NORMAL';
  migrationsDir?: string;
}

export interface DatabaseProbeReport {
  sqliteVersion: string;
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  schemaVersion: number;
  searchBackend: SearchBackend;
  trigramSupported: boolean;
  integrityCheck: string;
  foreignKeyViolations: number;
}

export class FutureSchemaVersionError extends Error {
  constructor(
    public readonly foundVersion: number,
    public readonly maxSupportedVersion: number,
  ) {
    super(
      `Database schema version ${foundVersion} is newer than supported version ${maxSupportedVersion}. Upgrade MemoFlow before writing.`,
    );
    this.name = 'FutureSchemaVersionError';
  }
}

export interface MemoFlowDatabase {
  db: DatabaseSync;
  dbPath: string;
  schemaVersion: number;
  searchBackend: SearchBackend;
  preMigrationBackupDir: string | null;
  close: () => void;
}

function defaultMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, 'migrations');
}

function loadMigrationSql(migrationsDir: string, filename: string): string {
  return readFileSync(resolve(migrationsDir, filename), 'utf8');
}

function escapeSqliteString(val: string): string {
  return val.replaceAll("'", "''");
}

/**
 * Section 6.4 & Phase 4: Before applying any irreversible schema migration to an existing
 * on-disk database, automatically create a verified `VACUUM INTO` pre-migration snapshot.
 */
function createPreMigrationBackup(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
  toVersion: number,
): string {
  const dataDir = dirname(resolve(dbPath));
  const backupDir = join(
    dataDir,
    'upgrade-backups',
    `pre-v${fromVersion}-to-v${toVersion}-${Date.now()}`,
  );
  mkdirSync(backupDir, { recursive: true });
  const snapPath = join(backupDir, 'memoflow.db');
  db.exec(`VACUUM INTO '${escapeSqliteString(snapPath)}';`);

  const bytes = readFileSync(snapPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const verifyDb = new DatabaseSync(snapPath, { readOnly: true });
  try {
    const ic = verifyDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (ic.integrity_check !== 'ok') {
      throw new Error(`Pre-migration safety backup failed integrity_check: ${ic.integrity_check}`);
    }
  } finally {
    verifyDb.close();
  }

  writeFileSync(
    join(backupDir, 'upgrade-meta.json'),
    JSON.stringify(
      {
        createdAt: Date.now(),
        fromSchemaVersion: fromVersion,
        toSchemaVersion: toVersion,
        dbFile: 'memoflow.db',
        dbSha256: sha256,
        dbSizeBytes: bytes.byteLength,
        verifiedIntegrityOk: true,
      },
      null,
      2,
    ),
    'utf8',
  );
  return backupDir;
}

/**
 * Actually probes SQLite FTS5 trigram capability on a scratch in-memory database
 * (never assumes capability solely from Node.js major version).
 */
export function probeTrigramSupport(): boolean {
  const probe = new DatabaseSync(':memory:');
  try {
    probe.exec(`CREATE VIRTUAL TABLE _t USING fts5(body, tokenize='trigram');`);
    probe.prepare(`INSERT INTO _t(body) VALUES (?)`).run('矩阵可逆性');
    const hit = probe
      .prepare(`SELECT count(*) AS c FROM _t WHERE _t MATCH ?`)
      .get('"可逆性"') as { c: number } | undefined;
    return hit?.c === 1;
  } catch {
    return false;
  } finally {
    probe.close();
  }
}

export function openMemoFlowDatabase(options: OpenDatabaseOptions): MemoFlowDatabase {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
  const synchronousMode = options.synchronous ?? 'FULL';

  // Read-only future-schema guard BEFORE opening read-write or modifying PRAGMAs:
  // guarantees an older binary NEVER mutates even a single byte of a newer-schema database.
  if (options.dbPath !== ':memory:' && existsSync(options.dbPath)) {
    const ro = new DatabaseSync(options.dbPath, { readOnly: true });
    try {
      const hasMig = ro
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)
        .get();
      if (hasMig) {
        const row = ro
          .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
          .get() as { v: number };
        const found = Number(row.v);
        if (found > LATEST_SCHEMA_VERSION) {
          throw new FutureSchemaVersionError(found, LATEST_SCHEMA_VERSION);
        }
      }
    } finally {
      ro.close();
    }
  }

  const db = new DatabaseSync(options.dbPath);

  // Configure PRAGMAs outside transactions before any migration
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  const jmRow = db.prepare('PRAGMA journal_mode = WAL;').get() as { journal_mode?: string } | undefined;
  const journalMode = (jmRow?.journal_mode ?? '').toLowerCase();
  if (options.dbPath !== ':memory:' && journalMode !== 'wal') {
    db.close();
    throw new Error(`Expected SQLite journal_mode=wal for disk database, got '${journalMode}'`);
  }
  db.exec(`PRAGMA synchronous = ${synchronousMode};`);

  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;`,
  );

  const currentRow = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
    .get() as { v: number };
  let schemaVersion = Number(currentRow.v);

  if (schemaVersion > LATEST_SCHEMA_VERSION) {
    db.close();
    throw new FutureSchemaVersionError(schemaVersion, LATEST_SCHEMA_VERSION);
  }

  // Automatic pre-migration consistent backup for existing on-disk databases being upgraded
  let preMigrationBackupDir: string | null = null;
  if (
    options.dbPath !== ':memory:' &&
    schemaVersion > 0 &&
    schemaVersion < LATEST_SCHEMA_VERSION &&
    existsSync(options.dbPath)
  ) {
    preMigrationBackupDir = createPreMigrationBackup(
      db,
      options.dbPath,
      schemaVersion,
      LATEST_SCHEMA_VERSION,
    );
  }

  // Migration 1: Core schema
  if (schemaVersion < 1) {
    const sql1 = loadMigrationSql(migrationsDir, '001_core.sql');
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(sql1);
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(1, Date.now());
      db.exec('COMMIT;');
      schemaVersion = 1;
    } catch (err) {
      db.exec('ROLLBACK;');
      db.close();
      throw err;
    }
  }

  // Probe FTS5 trigram capability before applying Migration 2
  const trigramSupported = probeTrigramSupport();
  let searchBackend: SearchBackend = trigramSupported ? 'fts5_trigram' : 'scan';

  if (schemaVersion < 2) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (trigramSupported) {
        const sql2 = loadMigrationSql(migrationsDir, '002_fts.sql');
        db.exec(sql2);
      }
      db.prepare(
        `INSERT INTO local_state(key, value_json) VALUES ('search_backend', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      ).run(JSON.stringify(searchBackend));
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(2, Date.now());
      db.exec('COMMIT;');
      schemaVersion = 2;
    } catch (err) {
      db.exec('ROLLBACK;');
      db.close();
      throw err;
    }
  } else {
    const backendRow = db
      .prepare(`SELECT value_json FROM local_state WHERE key = 'search_backend'`)
      .get() as { value_json: string } | undefined;
    if (backendRow) {
      const parsed = JSON.parse(backendRow.value_json);
      if (parsed === 'fts5_trigram' || parsed === 'scan') {
        searchBackend = parsed;
      }
    }
    if (searchBackend === 'fts5_trigram' && !trigramSupported) {
      searchBackend = 'scan';
    }
  }

  // Migration 3: Sync outbox, change_log, entity_heads, conflict_backups, sync_tokens, remote blob epoch tags
  if (schemaVersion < 3) {
    const sql3 = loadMigrationSql(migrationsDir, '003_sync.sql');
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(sql3);
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(3, Date.now());
      db.exec('COMMIT;');
      schemaVersion = 3;
    } catch (err) {
      db.exec('ROLLBACK;');
      db.close();
      throw err;
    }
  }

  return {
    db,
    dbPath: options.dbPath,
    schemaVersion,
    searchBackend,
    preMigrationBackupDir,
    close: () => {
      db.close();
    },
  };
}

export interface SearchNodeHit {
  id: string;
  type: string;
  track_id: string;
  title: string;
  source_code_ref: string | null;
  status: string;
  priority: number;
}

export interface SearchNodesOptions {
  trackId?: string;
  limit?: number;
}

export function searchNodes(
  handle: MemoFlowDatabase,
  rawQuery: string,
  options: SearchNodesOptions = {},
): { backend: 'empty' | 'fts_trigram' | 'instr_fallback'; hits: SearchNodeHit[] } {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const plan = classifySearchQuery(rawQuery, handle.searchBackend === 'fts5_trigram');
  if (plan.mode === 'empty') {
    return { backend: 'empty', hits: [] };
  }

  if (plan.mode === 'fts_trigram') {
    const sql = options.trackId
      ? `SELECT n.id, n.type, n.track_id, n.title, n.source_code_ref, n.status, n.priority
         FROM nodes_fts f
         JOIN nodes n ON n.rid = f.rowid
         WHERE nodes_fts MATCH ? AND n.deleted_at IS NULL AND n.track_id = ?
         ORDER BY n.priority DESC, n.id ASC
         LIMIT ?`
      : `SELECT n.id, n.type, n.track_id, n.title, n.source_code_ref, n.status, n.priority
         FROM nodes_fts f
         JOIN nodes n ON n.rid = f.rowid
         WHERE nodes_fts MATCH ? AND n.deleted_at IS NULL
         ORDER BY n.priority DESC, n.id ASC
         LIMIT ?`;
    const rows = options.trackId
      ? (handle.db.prepare(sql).all(plan.ftsPhrase, options.trackId, limit) as unknown as SearchNodeHit[])
      : (handle.db.prepare(sql).all(plan.ftsPhrase, limit) as unknown as SearchNodeHit[]);
    return { backend: 'fts_trigram', hits: rows };
  }

  // Fallback for < 3 Unicode codepoints (e.g. "栈", "矩阵") or when FTS5 trigram is unavailable
  const sql = options.trackId
    ? `SELECT id, type, track_id, title, source_code_ref, status, priority
       FROM nodes
       WHERE deleted_at IS NULL
         AND track_id = ?
         AND (
           instr(lower(title), ?) > 0 OR
           instr(lower(content_md), ?) > 0 OR
           instr(lower(answer_md), ?) > 0 OR
           instr(lower(COALESCE(source_code_ref, '')), ?) > 0
         )
       ORDER BY priority DESC, id ASC
       LIMIT ?`
    : `SELECT id, type, track_id, title, source_code_ref, status, priority
       FROM nodes
       WHERE deleted_at IS NULL
         AND (
           instr(lower(title), ?) > 0 OR
           instr(lower(content_md), ?) > 0 OR
           instr(lower(answer_md), ?) > 0 OR
           instr(lower(COALESCE(source_code_ref, '')), ?) > 0
         )
       ORDER BY priority DESC, id ASC
       LIMIT ?`;

  const n = plan.needleLower;
  const rows = options.trackId
    ? (handle.db.prepare(sql).all(options.trackId, n, n, n, n, limit) as unknown as SearchNodeHit[])
    : (handle.db.prepare(sql).all(n, n, n, n, limit) as unknown as SearchNodeHit[]);
  return { backend: 'instr_fallback', hits: rows };
}

export function probeDatabaseCapabilities(handle: MemoFlowDatabase): DatabaseProbeReport {
  const ver = handle.db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
  const jm = handle.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  const sync = handle.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
  const fk = handle.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
  const ic = handle.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  const fkc = handle.db.prepare('PRAGMA foreign_key_check').all();
  return {
    sqliteVersion: ver.v,
    journalMode: jm.journal_mode,
    synchronous: Number(sync.synchronous),
    foreignKeys: Number(fk.foreign_keys),
    schemaVersion: handle.schemaVersion,
    searchBackend: handle.searchBackend,
    trigramSupported: probeTrigramSupport(),
    integrityCheck: ic.integrity_check,
    foreignKeyViolations: fkc.length,
  };
}
