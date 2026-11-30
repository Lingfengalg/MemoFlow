import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MEMOFLOW_PROTOCOL_VERSION } from '@memoflow/core';
import {
  LATEST_SCHEMA_VERSION,
  openMemoFlowDatabase,
  type MemoFlowDatabase,
} from './connection.js';
import { assertValidSha256, type BlobStore } from './blob-store.js';

export interface BackupBlobEntry {
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  relPath: string;
}

export interface BackupManifest {
  manifestVersion: 1;
  createdAt: number;
  protocolVersion: string;
  schemaVersion: number;
  complete: boolean;
  dbFile: 'memoflow.db';
  dbSha256: string;
  dbSizeBytes: number;
  syncMeta?: {
    vaultId: string | null;
    vaultEpoch: number | null;
    pullCursor: number;
    serverHeadSeq: number;
    pendingOutboxCount: number;
    unresolvedConflictsCount: number;
  };
  counts: {
    tracks: number;
    chapters: number;
    documents: number;
    nodes: number;
    reviewLogs: number;
    activityEvents: number;
    blobsReferenced: number;
  };
  blobs: BackupBlobEntry[];
  missingBlobs: string[];
}

export interface RestoreResult {
  ok: true;
  targetDataDir: string;
  manifestCreatedAt: number;
  restoredBlobs: number;
  counts: BackupManifest['counts'];
  integrityCheck: string;
  foreignKeyViolations: number;
  elapsedMs: number;
}

function sha256File(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength,
  };
}

function escapeSqliteStringLiteral(val: string): string {
  return val.replaceAll("'", "''");
}

/**
 * Section 6.4 Consistent Full Backup:
 * 1. Creates an independent consistent SQLite snapshot via `VACUUM INTO` (never raw-copies live WAL DB).
 * 2. Enumerates ALL referenced blobs from the SNAPSHOT (not live DB).
 * 3. Copies & verifies SHA-256 + byte length of every referenced immutable blob.
 * 4. Marks `complete: false` if any referenced blob is missing (never claims complete on missing files).
 */
export function createConsistentBackup(
  handle: MemoFlowDatabase,
  blobStore: BlobStore,
  destDir: string,
): BackupManifest {
  const absDest = resolve(destDir);
  mkdirSync(absDest, { recursive: true });

  const stagingDbPath = join(absDest, `memoflow.db.staging.${Date.now()}`);
  const finalDbPath = join(absDest, 'memoflow.db');
  if (existsSync(stagingDbPath)) rmSync(stagingDbPath, { force: true });

  handle.db.exec(`VACUUM INTO '${escapeSqliteStringLiteral(stagingDbPath)}';`);

  const snapshotDb = new DatabaseSync(stagingDbPath, { readOnly: true });
  const blobsManifest: BackupBlobEntry[] = [];
  const missingBlobs: string[] = [];
  let counts: BackupManifest['counts'];
  let syncMeta: BackupManifest['syncMeta'] = undefined;

  try {
    const countOf = (table: string): number => {
      const row = snapshotDb.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number };
      return Number(row.c);
    };
    const readLocalState = <T>(key: string): T | null => {
      const row = snapshotDb
        .prepare(`SELECT value_json FROM local_state WHERE key = ?`)
        .get(key) as { value_json: string } | undefined;
      return row ? (JSON.parse(row.value_json) as T) : null;
    };

    const hasSyncTables = Boolean(
      snapshotDb
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'change_log'`)
        .get(),
    );
    if (hasSyncTables) {
      const headRow = snapshotDb
        .prepare(`SELECT COALESCE(MAX(server_seq), 0) AS m FROM change_log`)
        .get() as { m: number };
      const pendingOutbox = (
        snapshotDb
          .prepare(`SELECT count(*) AS c FROM sync_outbox WHERE status IN ('pending', 'blocked_conflict')`)
          .get() as { c: number }
      ).c;
      const unresolvedConflicts = (
        snapshotDb
          .prepare(`SELECT count(*) AS c FROM conflict_backups WHERE resolved = 0`)
          .get() as { c: number }
      ).c;
      syncMeta = {
        vaultId: readLocalState<string>('vault_id'),
        vaultEpoch: readLocalState<number>('vault_epoch'),
        pullCursor: readLocalState<number>('sync_pull_cursor') ?? 0,
        serverHeadSeq: Number(headRow.m ?? 0),
        pendingOutboxCount: Number(pendingOutbox ?? 0),
        unresolvedConflictsCount: Number(unresolvedConflicts ?? 0),
      };
    }

    const referencedRows = snapshotDb
      .prepare(
        `SELECT DISTINCT b.sha256, b.size_bytes, b.mime_type
         FROM blobs b
         WHERE b.sha256 IN (
           SELECT blob_sha256 FROM documents WHERE blob_sha256 IS NOT NULL
           UNION
           SELECT crop_blob_sha256 FROM reading_anchors WHERE crop_blob_sha256 IS NOT NULL
         )
         ORDER BY b.sha256 ASC`,
      )
      .all() as Array<{ sha256: string; size_bytes: number; mime_type: string }>;

    counts = {
      tracks: countOf('tracks'),
      chapters: countOf('chapters'),
      documents: countOf('documents'),
      nodes: countOf('nodes'),
      reviewLogs: countOf('review_logs'),
      activityEvents: countOf('activity_events'),
      blobsReferenced: referencedRows.length,
    };

    for (const row of referencedRows) {
      assertValidSha256(row.sha256);
      const srcPath = blobStore.getAbsolutePath(row.sha256);
      if (!existsSync(srcPath)) {
        missingBlobs.push(row.sha256);
        continue;
      }
      const verified = sha256File(srcPath);
      if (verified.sha256 !== row.sha256 || verified.sizeBytes !== row.size_bytes) {
        missingBlobs.push(row.sha256);
        continue;
      }
      const relPath = `blobs/${row.sha256.slice(0, 2)}/${row.sha256}`;
      const dstBlobDir = join(absDest, 'blobs', row.sha256.slice(0, 2));
      mkdirSync(dstBlobDir, { recursive: true });
      copyFileSync(srcPath, join(absDest, relPath));
      blobsManifest.push({
        sha256: row.sha256,
        sizeBytes: row.size_bytes,
        mimeType: row.mime_type,
        relPath,
      });
    }
  } finally {
    snapshotDb.close();
  }

  const dbHash = sha256File(stagingDbPath);
  if (existsSync(finalDbPath)) rmSync(finalDbPath, { force: true });
  renameSync(stagingDbPath, finalDbPath);

  const manifest: BackupManifest = {
    manifestVersion: 1,
    createdAt: Date.now(),
    protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
    schemaVersion: handle.schemaVersion,
    complete: missingBlobs.length === 0,
    dbFile: 'memoflow.db',
    dbSha256: dbHash.sha256,
    dbSizeBytes: dbHash.sizeBytes,
    syncMeta,
    counts,
    blobs: blobsManifest,
    missingBlobs,
  };

  const manifestTmp = join(absDest, `manifest.json.tmp.${Date.now()}`);
  writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2), 'utf8');
  renameSync(manifestTmp, join(absDest, 'manifest.json'));

  return manifest;
}

/**
 * Section 6.4 Clean-Directory Restore:
 * Refuses incomplete backups, tampered checksums, missing blobs, or non-empty target directories.
 * Verifies integrity_check and foreign_key_check on the restored database before returning.
 */
export function restoreBackupToEmptyDir(
  backupDir: string,
  targetDataDir: string,
  migrationsDir?: string,
): RestoreResult {
  const started = Date.now();
  const absBackup = resolve(backupDir);
  const absTarget = resolve(targetDataDir);

  if (existsSync(absTarget) && readdirSync(absTarget).length > 0) {
    throw new Error(
      `Restore target directory '${absTarget}' is not empty. Restore must target an empty directory to protect working data.`,
    );
  }

  const manifestPath = join(absBackup, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found at '${manifestPath}'.`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (manifest.manifestVersion !== 1) {
    throw new Error(`Unsupported backup manifest version: ${String(manifest.manifestVersion)}`);
  }
  if (!manifest.complete || manifest.missingBlobs.length > 0) {
    throw new Error(
      `Backup is incomplete (missing ${manifest.missingBlobs.length} referenced blob(s): ${manifest.missingBlobs.join(', ')}). Refusing to restore.`,
    );
  }
  if (manifest.schemaVersion > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `Backup schema version ${manifest.schemaVersion} exceeds supported version ${LATEST_SCHEMA_VERSION}.`,
    );
  }

  const backupDbPath = join(absBackup, manifest.dbFile);
  if (!existsSync(backupDbPath)) {
    throw new Error(`Backup database file missing: '${backupDbPath}'.`);
  }
  const actualDbHash = sha256File(backupDbPath);
  if (actualDbHash.sha256 !== manifest.dbSha256 || actualDbHash.sizeBytes !== manifest.dbSizeBytes) {
    throw new Error('Backup database SHA-256 or size mismatch — archive may be corrupted.');
  }

  // Verify every single blob BEFORE touching targetDataDir
  for (const blob of manifest.blobs) {
    assertValidSha256(blob.sha256);
    const blobFile = join(absBackup, blob.relPath);
    if (!existsSync(blobFile)) {
      throw new Error(`Backup is missing declared blob '${blob.sha256}' at '${blob.relPath}'.`);
    }
    const check = sha256File(blobFile);
    if (check.sha256 !== blob.sha256 || check.sizeBytes !== blob.sizeBytes) {
      throw new Error(`Blob checksum/size mismatch for '${blob.sha256}'.`);
    }
  }

  // Stage into clean target directory
  mkdirSync(absTarget, { recursive: true });
  copyFileSync(backupDbPath, join(absTarget, 'memoflow.db'));
  for (const blob of manifest.blobs) {
    const destBlobDir = join(absTarget, 'blobs', blob.sha256.slice(0, 2));
    mkdirSync(destBlobDir, { recursive: true });
    copyFileSync(join(absBackup, blob.relPath), join(absTarget, blob.relPath));
  }

  // Open restored DB via standard opener, verify integrity_check & foreign_key_check, update local_blob_cache
  const restored = openMemoFlowDatabase({
    dbPath: join(absTarget, 'memoflow.db'),
    synchronous: 'FULL',
    migrationsDir,
  });

  try {
    const ic = restored.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    const fkc = restored.db.prepare('PRAGMA foreign_key_check').all();
    if (ic.integrity_check !== 'ok' || fkc.length > 0) {
      throw new Error(
        `Restored database failed validation: integrity_check=${ic.integrity_check}, fk_violations=${fkc.length}`,
      );
    }

    // Confirm restored blobs are marked present in local_blob_cache (clear remote verification until re-verified against live epoch)
    restored.db.exec('BEGIN IMMEDIATE;');
    try {
      const stmt = restored.db.prepare(
        `INSERT INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at, remote_vault_id, remote_epoch)
         VALUES (?, 1, NULL, ?, NULL, NULL)
         ON CONFLICT(sha256) DO UPDATE SET local_present = 1, remote_verified_at = NULL, remote_vault_id = NULL, remote_epoch = NULL, last_accessed_at = excluded.last_accessed_at`,
      );
      const now = Date.now();
      for (const blob of manifest.blobs) {
        stmt.run(blob.sha256, now);
      }
      restored.db.exec('COMMIT;');
    } catch (err) {
      restored.db.exec('ROLLBACK;');
      throw err;
    }

    return {
      ok: true,
      targetDataDir: absTarget,
      manifestCreatedAt: manifest.createdAt,
      restoredBlobs: manifest.blobs.length,
      counts: manifest.counts,
      integrityCheck: ic.integrity_check,
      foreignKeyViolations: fkc.length,
      elapsedMs: Date.now() - started,
    };
  } finally {
    restored.close();
  }
}

export interface VpsRestoreResult extends RestoreResult {
  vaultId: string;
  previousEpoch: number;
  newEpoch: number;
}

/**
 * Restores a consistent VPS snapshot into an empty directory and atomically increments `vault_epoch`
 * so reconnecting clients detect the server rollback/restore and reconcile safely without silent overwrite.
 */
export function restoreVpsBackupToEmptyDir(
  backupDir: string,
  targetDataDir: string,
  migrationsDir?: string,
): VpsRestoreResult {
  const base = restoreBackupToEmptyDir(backupDir, targetDataDir, migrationsDir);
  const restored = openMemoFlowDatabase({
    dbPath: join(base.targetDataDir, 'memoflow.db'),
    synchronous: 'FULL',
    migrationsDir,
  });
  try {
    restored.db.exec('BEGIN IMMEDIATE;');
    try {
      const vRow = restored.db
        .prepare(`SELECT value_json FROM local_state WHERE key = 'vault_id'`)
        .get() as { value_json: string } | undefined;
      const eRow = restored.db
        .prepare(`SELECT value_json FROM local_state WHERE key = 'vault_epoch'`)
        .get() as { value_json: string } | undefined;
      const vaultId = vRow ? (JSON.parse(vRow.value_json) as string) : `vlt_restored_${Date.now()}`;
      const previousEpoch = eRow ? Number(JSON.parse(eRow.value_json)) : 1;
      const newEpoch = previousEpoch + 1;
      restored.db
        .prepare(
          `INSERT INTO local_state(key, value_json) VALUES ('vault_id', ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(JSON.stringify(vaultId));
      restored.db
        .prepare(
          `INSERT INTO local_state(key, value_json) VALUES ('vault_epoch', ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(JSON.stringify(newEpoch));
      restored.db.exec('COMMIT;');
      return {
        ...base,
        vaultId,
        previousEpoch,
        newEpoch,
      };
    } catch (err) {
      restored.db.exec('ROLLBACK;');
      throw err;
    }
  } finally {
    restored.close();
  }
}

export function getDirectorySizeBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += getDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}
