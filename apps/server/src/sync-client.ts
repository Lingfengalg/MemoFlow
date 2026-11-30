import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ulid } from 'ulid';
import {
  MEMOFLOW_SYNC_PROTOCOL_VERSION,
  SYNC_LIMITS,
  type EditableEntityKind,
  type SyncConflictBackupRecord,
  type SyncEnvelope,
  type SyncHandshakeResponse,
  type SyncMutation,
  type SyncPullResponse,
  type SyncPushResponse,
  type SyncStatusSnapshot,
} from '@memoflow/core';
import {
  applyClientPullPage,
  assertValidSha256,
  createConsistentBackup,
  hasExistingBusinessData,
  LATEST_SCHEMA_VERSION,
  listUnresolvedConflicts,
  pickAllowedSyncFields,
  prepareBaselineOutbox,
  readLocalStateJson,
  recordClientPushResults,
  resolveClientConflict,
  writeLocalStateJson,
  type MemoFlowStore,
} from '@memoflow/db';

export interface LocalSyncConfig {
  enabled: boolean;
  remoteUrl: string;
  token: string;
}

interface LocalSyncRuntimeMeta {
  lastSuccessAt: number | null;
  lastError: string | null;
  lastErrorCode: string | null;
  authInvalid: boolean;
  epochMismatch: boolean;
  vaultMismatch: boolean;
  remoteHeadSeq: number | null;
}

export interface RunSyncOptions {
  pullLimit?: number;
  skipBlobUpload?: boolean;
  skipBlobDownload?: boolean;
  pushOnly?: boolean;
  pullOnly?: boolean;
  allowMergeExistingVault?: boolean;
  /** Optional hook strictly for deterministic pagination-concurrency tests */
  onBeforePullPage?: (pageIndex: number, pinnedUntilSeq: number | null) => Promise<void>;
}

export interface RunSyncResult {
  ok: boolean;
  handshake: SyncHandshakeResponse | null;
  pushedApplied: number;
  pushedConflicts: number;
  pulledEntries: number;
  uploadedBlobs: number;
  downloadedBlobs: number;
  blobErrors: Array<{ sha256: string; reason: string }>;
  errorCode: string | null;
  error: string | null;
  status: SyncStatusSnapshot;
}

export interface EpochRecoveryResult {
  ok: true;
  localBackupDir: string;
  previousEpoch: number | null;
  newEpoch: number;
  rescuedAppendEvents: number;
  rescuedNewEntities: number;
  recordedConflicts: number;
  status: SyncStatusSnapshot;
}

export interface PruneBlobCacheOptions {
  maxCacheBytes?: number;
  pruneAllVerified?: boolean;
  pinnedSha256s?: string[];
  openDocumentId?: string | null;
}

export interface PruneBlobCacheResult {
  prunedCount: number;
  freedBytes: number;
  skippedUnverifiedCount: number;
  skippedProtectedCount: number;
  remainingCachedBytes: number;
}

function sha256Buffer(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = readFileSync(filePath);
  return { sha256: sha256Buffer(buf), sizeBytes: buf.byteLength };
}

function normalizeRemoteUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Remote sync URL must use http:// or https://');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function defaultRuntimeMeta(): LocalSyncRuntimeMeta {
  return {
    lastSuccessAt: null,
    lastError: null,
    lastErrorCode: null,
    authInvalid: false,
    epochMismatch: false,
    vaultMismatch: false,
    remoteHeadSeq: null,
  };
}

/**
 * Single serialized local sync worker (Section 6.2.7):
 * - Coalesces concurrent sync triggers so two rounds never overlap.
 * - Keeps Push ACK strictly decoupled from Pull cursor.
 * - Supports resumable SHA-256 verified blob transfer, safe LRU pruning, and epoch-change backup+rescue recovery.
 */
export class LocalSyncWorker {
  private inFlight: Promise<RunSyncResult> | null = null;
  private syncing = false;

  constructor(
    private readonly store: MemoFlowStore,
    private readonly dataDir: string,
  ) {}

  private get db() {
    return this.store.handle.db;
  }

  public getConfig(): LocalSyncConfig | null {
    return readLocalStateJson<LocalSyncConfig>(this.db, 'sync_config');
  }

  private getRuntimeMeta(): LocalSyncRuntimeMeta {
    return {
      ...defaultRuntimeMeta(),
      ...(readLocalStateJson<Partial<LocalSyncRuntimeMeta>>(this.db, 'sync_runtime_meta') ?? {}),
    };
  }

  private saveRuntimeMeta(patch: Partial<LocalSyncRuntimeMeta>): void {
    const next = { ...this.getRuntimeMeta(), ...patch };
    writeLocalStateJson(this.db, 'sync_runtime_meta', next);
  }

  public updateConfig(input: {
    remoteUrl?: string;
    token?: string;
    enabled?: boolean;
    resetVaultBinding?: boolean;
  }): SyncStatusSnapshot {
    const prev = this.getConfig() ?? { enabled: false, remoteUrl: '', token: '' };
    const nextUrl =
      input.remoteUrl !== undefined
        ? input.remoteUrl.trim()
          ? normalizeRemoteUrl(input.remoteUrl)
          : ''
        : prev.remoteUrl;
    const nextToken = input.token !== undefined ? input.token.trim() : prev.token;
    const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const urlChanged = prev.remoteUrl && nextUrl && prev.remoteUrl !== nextUrl;
      writeLocalStateJson(this.db, 'sync_config', {
        enabled: nextEnabled,
        remoteUrl: nextUrl,
        token: nextToken,
      });

      if (urlChanged || input.resetVaultBinding) {
        // Switching remote invalidates previous remote blob verifications (Section 6.3)
        this.db.exec(
          `UPDATE local_blob_cache SET remote_verified_at = NULL, remote_vault_id = NULL, remote_epoch = NULL`,
        );
        if (input.resetVaultBinding) {
          this.db.prepare(`DELETE FROM local_state WHERE key IN ('vault_id', 'vault_epoch', 'sync_pull_cursor')`).run();
          this.db.exec(`DELETE FROM entity_heads`);
        }
      }

      this.saveRuntimeMeta({
        authInvalid: false,
        vaultMismatch: false,
        epochMismatch: false,
        lastError: null,
        lastErrorCode: null,
      });
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    return this.getStatus();
  }

  public getStatus(): SyncStatusSnapshot {
    const cfg = this.getConfig();
    const meta = this.getRuntimeMeta();
    const vaultId = readLocalStateJson<string>(this.db, 'vault_id');
    const vaultEpoch = readLocalStateJson<number>(this.db, 'vault_epoch');
    const pullCursor = readLocalStateJson<number>(this.db, 'sync_pull_cursor') ?? 0;

    const pendingOutboxCount = Number(
      (
        this.db
          .prepare(`SELECT count(*) AS c FROM sync_outbox WHERE status = 'pending'`)
          .get() as { c: number }
      ).c,
    );
    const blockedConflictCount = Number(
      (
        this.db
          .prepare(`SELECT count(*) AS c FROM sync_outbox WHERE status = 'blocked_conflict'`)
          .get() as { c: number }
      ).c,
    );
    const unresolvedConflictsCount = Number(
      (
        this.db
          .prepare(`SELECT count(*) AS c FROM conflict_backups WHERE resolved = 0`)
          .get() as { c: number }
      ).c,
    );

    const pendingUploadBlobsCount = Number(
      (
        this.db
          .prepare(
            `SELECT count(*) AS c FROM local_blob_cache
             WHERE local_present = 1
               AND (remote_verified_at IS NULL OR remote_vault_id IS NOT ? OR remote_epoch IS NOT ?)`,
          )
          .get(vaultId, vaultEpoch) as { c: number }
      ).c,
    );

    const missingLocalBlobsCount = Number(
      (
        this.db
          .prepare(
            `SELECT count(*) AS c
             FROM blobs b
             LEFT JOIN local_blob_cache c ON c.sha256 = b.sha256
             WHERE COALESCE(c.local_present, 0) = 0
               AND (
                 b.sha256 IN (SELECT blob_sha256 FROM documents WHERE deleted_at IS NULL)
                 OR b.sha256 IN (SELECT crop_blob_sha256 FROM reading_anchors WHERE deleted_at IS NULL AND crop_blob_sha256 IS NOT NULL)
               )`,
          )
          .get() as { c: number }
      ).c,
    );

    return {
      enabled: Boolean(cfg?.enabled && cfg.remoteUrl && cfg.token),
      remoteUrl: cfg?.remoteUrl || null,
      deviceId: this.store.deviceId,
      vaultId,
      vaultEpoch,
      pullCursor,
      remoteHeadSeq: meta.remoteHeadSeq,
      pendingOutboxCount,
      blockedConflictCount,
      unresolvedConflictsCount,
      pendingUploadBlobsCount,
      missingLocalBlobsCount,
      lastSuccessAt: meta.lastSuccessAt,
      lastError: meta.lastError,
      lastErrorCode: meta.lastErrorCode,
      authInvalid: meta.authInvalid,
      epochMismatch: meta.epochMismatch,
      vaultMismatch: meta.vaultMismatch,
      syncing: this.syncing,
    };
  }

  public listConflicts(): SyncConflictBackupRecord[] {
    return listUnresolvedConflicts(this.db);
  }

  public resolveConflict(
    conflictId: string,
    choice: 'keep_remote' | 'keep_mine' | 'merged',
    mergedData?: Record<string, unknown>,
  ) {
    return resolveClientConflict(this.db, this.store.deviceId, conflictId, choice, mergedData);
  }

  private async fetchRemote(
    cfg: LocalSyncConfig,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${cfg.token}`);
    return fetch(`${cfg.remoteUrl}${path}`, {
      ...init,
      headers,
    });
  }

  /**
   * Serialized single-worker sync entrypoint (never starts concurrent rounds).
   */
  public async runSync(options: RunSyncOptions = {}): Promise<RunSyncResult> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.syncing = true;
    const p = this.executeSyncRound(options).finally(() => {
      this.syncing = false;
      this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }

  private async executeSyncRound(options: RunSyncOptions): Promise<RunSyncResult> {
    const cfg = this.getConfig();
    if (!cfg || !cfg.enabled || !cfg.remoteUrl || !cfg.token) {
      return {
        ok: false,
        handshake: null,
        pushedApplied: 0,
        pushedConflicts: 0,
        pulledEntries: 0,
        uploadedBlobs: 0,
        downloadedBlobs: 0,
        blobErrors: [],
        errorCode: 'SYNC_NOT_CONFIGURED',
        error: 'Sync is not enabled or missing remoteUrl/token',
        status: this.getStatus(),
      };
    }

    let handshake: SyncHandshakeResponse | null = null;
    let pushedApplied = 0;
    let pushedConflicts = 0;
    let pulledEntries = 0;
    let uploadedBlobs = 0;
    let downloadedBlobs = 0;
    const blobErrors: Array<{ sha256: string; reason: string }> = [];

    try {
      // 1. Handshake
      const hsResp = await this.fetchRemote(cfg, '/api/sync/handshake', { method: 'GET' });
      if (hsResp.status === 401 || hsResp.status === 403) {
        const msg = `Remote authentication failed (HTTP ${hsResp.status})`;
        this.saveRuntimeMeta({ authInvalid: true, lastError: msg, lastErrorCode: 'AUTH_INVALID' });
        return {
          ok: false,
          handshake: null,
          pushedApplied: 0,
          pushedConflicts: 0,
          pulledEntries: 0,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          blobErrors,
          errorCode: 'AUTH_INVALID',
          error: msg,
          status: this.getStatus(),
        };
      }
      if (!hsResp.ok) {
        const text = await hsResp.text();
        const code = hsResp.status === 429 ? 'RATE_LIMITED' : `HTTP_${hsResp.status}`;
        this.saveRuntimeMeta({ lastError: text || code, lastErrorCode: code });
        return {
          ok: false,
          handshake: null,
          pushedApplied: 0,
          pushedConflicts: 0,
          pulledEntries: 0,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          blobErrors,
          errorCode: code,
          error: text || code,
          status: this.getStatus(),
        };
      }

      handshake = (await hsResp.json()) as SyncHandshakeResponse;
      this.saveRuntimeMeta({ authInvalid: false, remoteHeadSeq: handshake.headSeq });

      if (handshake.syncProtocolVersion !== MEMOFLOW_SYNC_PROTOCOL_VERSION) {
        const msg = `Incompatible remote sync protocol '${handshake.syncProtocolVersion}'`;
        this.saveRuntimeMeta({ lastError: msg, lastErrorCode: 'PROTOCOL_INCOMPATIBLE' });
        return {
          ok: false,
          handshake,
          pushedApplied: 0,
          pushedConflicts: 0,
          pulledEntries: 0,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          blobErrors,
          errorCode: 'PROTOCOL_INCOMPATIBLE',
          error: msg,
          status: this.getStatus(),
        };
      }
      if (handshake.schemaVersion > LATEST_SCHEMA_VERSION) {
        const msg = `Remote schema version ${handshake.schemaVersion} is newer than local ${LATEST_SCHEMA_VERSION}; upgrade client before write sync`;
        this.saveRuntimeMeta({ lastError: msg, lastErrorCode: 'SCHEMA_INCOMPATIBLE' });
        return {
          ok: false,
          handshake,
          pushedApplied: 0,
          pushedConflicts: 0,
          pulledEntries: 0,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          blobErrors,
          errorCode: 'SCHEMA_INCOMPATIBLE',
          error: msg,
          status: this.getStatus(),
        };
      }

      const localVaultId = readLocalStateJson<string>(this.db, 'vault_id');
      const localVaultEpoch = readLocalStateJson<number>(this.db, 'vault_epoch');

      if (!localVaultId) {
        if (hasExistingBusinessData(this.db) && handshake.headSeq > 0 && !options.allowMergeExistingVault) {
          const msg =
            'Local database already has data while remote vault is non-empty; confirm explicit merge or switch library before syncing';
          this.saveRuntimeMeta({
            vaultMismatch: true,
            lastError: msg,
            lastErrorCode: 'VAULT_MISMATCH_CONFIRM_REQUIRED',
          });
          return {
            ok: false,
            handshake,
            pushedApplied: 0,
            pushedConflicts: 0,
            pulledEntries: 0,
            uploadedBlobs: 0,
            downloadedBlobs: 0,
            blobErrors,
            errorCode: 'VAULT_MISMATCH_CONFIRM_REQUIRED',
            error: msg,
            status: this.getStatus(),
          };
        }
        this.db.exec('BEGIN IMMEDIATE;');
        try {
          writeLocalStateJson(this.db, 'vault_id', handshake.vaultId);
          writeLocalStateJson(this.db, 'vault_epoch', handshake.vaultEpoch);
          this.db.exec(
            `UPDATE local_blob_cache SET remote_verified_at = NULL, remote_vault_id = NULL, remote_epoch = NULL`,
          );
          this.db.exec('COMMIT;');
        } catch (err) {
          this.db.exec('ROLLBACK;');
          throw err;
        }
      } else if (localVaultId !== handshake.vaultId) {
        const msg = `Remote vault '${handshake.vaultId}' does not match local vault '${localVaultId}'; explicit switch required`;
        this.saveRuntimeMeta({ vaultMismatch: true, lastError: msg, lastErrorCode: 'VAULT_MISMATCH' });
        return {
          ok: false,
          handshake,
          pushedApplied: 0,
          pushedConflicts: 0,
          pulledEntries: 0,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          blobErrors,
          errorCode: 'VAULT_MISMATCH',
          error: msg,
          status: this.getStatus(),
        };
      } else if (localVaultEpoch !== handshake.vaultEpoch) {
        // Server restored / rolled back to a new epoch: invalidate old remote blob verifications and halt until explicit recovery
        this.db.exec(
          `UPDATE local_blob_cache SET remote_verified_at = NULL, remote_vault_id = NULL, remote_epoch = NULL`,
        );
        const msg = `Server vault epoch changed (${String(localVaultEpoch)} -> ${handshake.vaultEpoch}); backup local library and run epoch recovery`;
        this.saveRuntimeMeta({ epochMismatch: true, lastError: msg, lastErrorCode: 'EPOCH_MISMATCH' });
        return {
          ok: false,
          handshake,
          pushedApplied: 0,
          pushedConflicts: 0,
          pulledEntries: 0,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          blobErrors,
          errorCode: 'EPOCH_MISMATCH',
          error: msg,
          status: this.getStatus(),
        };
      }

      // 2. Atomic write-barrier baseline enqueueing (re-entrant no-op if already completed)
      prepareBaselineOutbox(this.db, this.store.deviceId);

      // 3. Upload local blobs (failures here NEVER block metadata sync!)
      if (!options.skipBlobUpload && !options.pullOnly) {
        const toUpload = this.db
          .prepare(
            `SELECT c.sha256, b.mime_type
             FROM local_blob_cache c
             JOIN blobs b ON b.sha256 = c.sha256
             WHERE c.local_present = 1
               AND (c.remote_verified_at IS NULL OR c.remote_vault_id IS NOT ? OR c.remote_epoch IS NOT ?)`,
          )
          .all(handshake.vaultId, handshake.vaultEpoch) as Array<{ sha256: string; mime_type: string }>;

        for (const item of toUpload) {
          const up = await this.uploadBlobToRemote(
            cfg,
            item.sha256,
            item.mime_type,
            handshake.vaultId,
            handshake.vaultEpoch,
          );
          if (up.ok) {
            if (!up.alreadyRemote) uploadedBlobs += 1;
          } else {
            blobErrors.push({ sha256: item.sha256, reason: up.reason });
          }
        }
      }

      // 4. Push pending outbox commands in strict local_order ASC
      if (!options.pullOnly) {
        const batchSize = Math.min(handshake.maxPushBatch, 25);
        for (;;) {
          const pending = this.db
            .prepare(
              `SELECT op_id, payload_json FROM sync_outbox
               WHERE status = 'pending'
               ORDER BY local_order ASC
               LIMIT ?`,
            )
            .all(batchSize) as Array<{ op_id: string; payload_json: string }>;

          if (pending.length === 0) break;

          // Build a dependency-safe batch: never include a later envelope in the same HTTP batch
          // if it chains base_op_id onto an earlier un-ACKed op_id in this batch, so a conflict on
          // op1 cleanly cascades blocked_conflict to op2 without creating duplicate conflict records.
          const batchOpIds = new Set<string>();
          const envelopes: SyncEnvelope[] = [];
          for (const row of pending) {
            const env = JSON.parse(row.payload_json) as SyncEnvelope;
            const dependsOnCurrentBatch = env.mutations.some(
              (m) => m.op !== 'append' && m.base_op_id !== null && batchOpIds.has(m.base_op_id),
            );
            if (envelopes.length > 0 && dependsOnCurrentBatch) {
              break;
            }
            envelopes.push(env);
            batchOpIds.add(env.op_id);
          }

          const pushResp = await this.fetchRemote(cfg, '/api/sync/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              envelopes,
              expectedEpoch: handshake.vaultEpoch,
            }),
          });

          if (pushResp.status === 401 || pushResp.status === 403) {
            this.saveRuntimeMeta({
              authInvalid: true,
              lastError: 'Auth failed during push',
              lastErrorCode: 'AUTH_INVALID',
            });
            return {
              ok: false,
              handshake,
              pushedApplied,
              pushedConflicts,
              pulledEntries,
              uploadedBlobs,
              downloadedBlobs,
              blobErrors,
              errorCode: 'AUTH_INVALID',
              error: 'Auth failed during push',
              status: this.getStatus(),
            };
          }
          if (pushResp.status === 409) {
            const body = (await pushResp.json().catch(() => ({}))) as { error?: string; message?: string };
            if (body.error === 'EPOCH_MISMATCH') {
              this.db.exec(
                `UPDATE local_blob_cache SET remote_verified_at = NULL, remote_vault_id = NULL, remote_epoch = NULL`,
              );
              this.saveRuntimeMeta({
                epochMismatch: true,
                lastError: body.message ?? 'Epoch mismatch during push',
                lastErrorCode: 'EPOCH_MISMATCH',
              });
              return {
                ok: false,
                handshake,
                pushedApplied,
                pushedConflicts,
                pulledEntries,
                uploadedBlobs,
                downloadedBlobs,
                blobErrors,
                errorCode: 'EPOCH_MISMATCH',
                error: body.message ?? 'Epoch mismatch during push',
                status: this.getStatus(),
              };
            }
          }
          if (!pushResp.ok) {
            const text = await pushResp.text();
            throw new Error(`Push failed (HTTP ${pushResp.status}): ${text}`);
          }

          const pushData = (await pushResp.json()) as SyncPushResponse;
          const rec = recordClientPushResults(this.db, pushData.results);
          pushedApplied += rec.ackedOpIds.length;
          pushedConflicts += rec.conflictedOpIds.length;

          // If nothing progressed in this batch, stop pushing to avoid spinning
          if (rec.ackedOpIds.length === 0 && rec.conflictedOpIds.length === 0) {
            break;
          }
        }
      }

      // 5. Pull remote changes with pinned `until_seq` (never floats mid-pagination!)
      if (!options.pushOnly) {
        const pullLimit = Math.max(
          1,
          Math.min(options.pullLimit ?? SYNC_LIMITS.DEFAULT_PULL_LIMIT, handshake.maxPullLimit),
        );
        let cursor = readLocalStateJson<number>(this.db, 'sync_pull_cursor') ?? 0;
        let pinnedUntilSeq: number | null = null;
        let pageIndex = 0;

        for (;;) {
          if (options.onBeforePullPage) {
            await options.onBeforePullPage(pageIndex, pinnedUntilSeq);
          }
          const qs = new URLSearchParams({
            since_seq: String(cursor),
            limit: String(pullLimit),
            expected_epoch: String(handshake.vaultEpoch),
          });
          if (pinnedUntilSeq !== null) {
            qs.set('until_seq', String(pinnedUntilSeq));
          }

          const pullResp = await this.fetchRemote(cfg, `/api/sync/pull?${qs.toString()}`, { method: 'GET' });
          if (pullResp.status === 409) {
            const body = (await pullResp.json().catch(() => ({}))) as { error?: string; message?: string };
            const errCode = body.error ?? 'PULL_CONFLICT';
            if (errCode === 'EPOCH_MISMATCH' || errCode === 'CURSOR_EXPIRED') {
              this.saveRuntimeMeta({
                epochMismatch: errCode === 'EPOCH_MISMATCH',
                lastError: body.message ?? errCode,
                lastErrorCode: errCode,
              });
              return {
                ok: false,
                handshake,
                pushedApplied,
                pushedConflicts,
                pulledEntries,
                uploadedBlobs,
                downloadedBlobs,
                blobErrors,
                errorCode: errCode,
                error: body.message ?? errCode,
                status: this.getStatus(),
              };
            }
          }
          if (!pullResp.ok) {
            const text = await pullResp.text();
            throw new Error(`Pull failed (HTTP ${pullResp.status}): ${text}`);
          }

          const page = (await pullResp.json()) as SyncPullResponse;
          if (pinnedUntilSeq === null) {
            pinnedUntilSeq = page.untilSeq;
          }

          applyClientPullPage(this.db, page.entries, page.nextCursor);
          pulledEntries += page.entries.length;
          cursor = page.nextCursor;
          pageIndex += 1;

          if (!page.hasMore) {
            this.saveRuntimeMeta({ remoteHeadSeq: Math.max(handshake.headSeq, page.untilSeq) });
            break;
          }
        }
      }

      // 6. Download missing referenced blobs (failures never break metadata completion)
      if (!options.skipBlobDownload && !options.pushOnly) {
        const missing = this.db
          .prepare(
            `SELECT b.sha256, b.size_bytes
             FROM blobs b
             LEFT JOIN local_blob_cache c ON c.sha256 = b.sha256
             WHERE COALESCE(c.local_present, 0) = 0
               AND (
                 b.sha256 IN (SELECT blob_sha256 FROM documents WHERE deleted_at IS NULL)
                 OR b.sha256 IN (SELECT crop_blob_sha256 FROM reading_anchors WHERE deleted_at IS NULL AND crop_blob_sha256 IS NOT NULL)
               )`,
          )
          .all() as Array<{ sha256: string; size_bytes: number }>;

        for (const m of missing) {
          const dl = await this.downloadBlobFromRemote(m.sha256, {
            vaultId: handshake.vaultId,
            vaultEpoch: handshake.vaultEpoch,
            expectedSize: Number(m.size_bytes),
          });
          if (dl.ok) {
            downloadedBlobs += 1;
          } else {
            blobErrors.push({ sha256: m.sha256, reason: dl.reason });
          }
        }
      }

      this.saveRuntimeMeta({
        lastSuccessAt: Date.now(),
        lastError: blobErrors.length > 0 ? `${blobErrors.length} 个附件待传输或下载` : null,
        lastErrorCode: blobErrors.length > 0 ? 'BLOBS_PENDING' : null,
        authInvalid: false,
        epochMismatch: false,
        vaultMismatch: false,
      });

      return {
        ok: true,
        handshake,
        pushedApplied,
        pushedConflicts,
        pulledEntries,
        uploadedBlobs,
        downloadedBlobs,
        blobErrors,
        errorCode: null,
        error: null,
        status: this.getStatus(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.saveRuntimeMeta({ lastError: msg, lastErrorCode: 'NETWORK_OR_SYNC_ERROR' });
      return {
        ok: false,
        handshake,
        pushedApplied,
        pushedConflicts,
        pulledEntries,
        uploadedBlobs,
        downloadedBlobs,
        blobErrors,
        errorCode: 'NETWORK_OR_SYNC_ERROR',
        error: msg,
        status: this.getStatus(),
      };
    }
  }

  private async uploadBlobToRemote(
    cfg: LocalSyncConfig,
    sha256: string,
    mimeType: string,
    vaultId: string,
    vaultEpoch: number,
  ): Promise<{ ok: true; alreadyRemote: boolean } | { ok: false; reason: string }> {
    assertValidSha256(sha256);
    const absPath = this.store.blobStore.getAbsolutePath(sha256);
    if (!existsSync(absPath)) {
      return { ok: false, reason: 'LOCAL_BLOB_MISSING' };
    }

    try {
      const headResp = await this.fetchRemote(cfg, `/api/blobs/${sha256}`, { method: 'HEAD' });
      if (headResp.ok) {
        this.db
          .prepare(
            `UPDATE local_blob_cache
             SET remote_verified_at = ?, remote_vault_id = ?, remote_epoch = ?
             WHERE sha256 = ?`,
          )
          .run(Date.now(), vaultId, vaultEpoch, sha256);
        return { ok: true, alreadyRemote: true };
      }

      const bytes = readFileSync(absPath);
      const putResp = await this.fetchRemote(cfg, `/api/blobs/${sha256}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-MemoFlow-Mime': mimeType || 'application/octet-stream',
        },
        body: bytes,
      });
      if (!putResp.ok) {
        const errText = await putResp.text().catch(() => '');
        return { ok: false, reason: `HTTP_${putResp.status}:${errText}` };
      }

      this.db
        .prepare(
          `UPDATE local_blob_cache
           SET remote_verified_at = ?, remote_vault_id = ?, remote_epoch = ?
           WHERE sha256 = ?`,
        )
        .run(Date.now(), vaultId, vaultEpoch, sha256);
      return { ok: true, alreadyRemote: false };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Resumable, SHA-256 verified blob download from remote VPS (Section 6.3).
   * Supports `Range: bytes=<offset>-` resume when a valid partial `.dl.part` file exists,
   * and verifies full-file SHA-256 + byte length BEFORE atomic publish.
   */
  public async downloadBlobFromRemote(
    sha256: string,
    ctx?: { vaultId?: string | null; vaultEpoch?: number | null; expectedSize?: number },
  ): Promise<{ ok: true; sizeBytes: number; resumedFromBytes: number } | { ok: false; reason: string }> {
    assertValidSha256(sha256);
    const cfg = this.getConfig();
    if (!cfg || !cfg.remoteUrl || !cfg.token) {
      return { ok: false, reason: 'SYNC_NOT_CONFIGURED' };
    }

    const vaultId = ctx?.vaultId ?? readLocalStateJson<string>(this.db, 'vault_id');
    const vaultEpoch = ctx?.vaultEpoch ?? readLocalStateJson<number>(this.db, 'vault_epoch');
    const metaRow = this.db
      .prepare('SELECT size_bytes FROM blobs WHERE sha256 = ?')
      .get(sha256) as { size_bytes: number } | undefined;
    const expectedSize = ctx?.expectedSize ?? (metaRow ? Number(metaRow.size_bytes) : undefined);

    const targetPath = this.store.blobStore.getAbsolutePath(sha256);
    if (existsSync(targetPath)) {
      const check = sha256File(targetPath);
      if (check.sha256 === sha256 && (expectedSize === undefined || check.sizeBytes === expectedSize)) {
        this.db
          .prepare(
            `INSERT INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at, remote_vault_id, remote_epoch)
             VALUES (?, 1, ?, ?, ?, ?)
             ON CONFLICT(sha256) DO UPDATE SET local_present = 1, last_accessed_at = excluded.last_accessed_at`,
          )
          .run(sha256, Date.now(), Date.now(), vaultId, vaultEpoch);
        return { ok: true, sizeBytes: check.sizeBytes, resumedFromBytes: 0 };
      }
      // Existing local file is corrupt — remove and re-fetch cleanly
      unlinkSync(targetPath);
    }

    const tmpDir = join(this.dataDir, 'blobs', '.tmp');
    mkdirSync(tmpDir, { recursive: true });
    const partPath = join(tmpDir, `${sha256}.dl.part`);

    let existingPartSize = 0;
    if (existsSync(partPath)) {
      existingPartSize = statSync(partPath).size;
      if (expectedSize !== undefined && existingPartSize >= expectedSize) {
        const check = sha256File(partPath);
        if (check.sha256 === sha256 && check.sizeBytes === expectedSize) {
          mkdirSync(dirname(targetPath), { recursive: true });
          renameSync(partPath, targetPath);
          this.db
            .prepare(
              `INSERT INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at, remote_vault_id, remote_epoch)
               VALUES (?, 1, ?, ?, ?, ?)
               ON CONFLICT(sha256) DO UPDATE SET
                 local_present = 1, remote_verified_at = excluded.remote_verified_at,
                 remote_vault_id = excluded.remote_vault_id, remote_epoch = excluded.remote_epoch,
                 last_accessed_at = excluded.last_accessed_at`,
            )
            .run(sha256, Date.now(), Date.now(), vaultId, vaultEpoch);
          return { ok: true, sizeBytes: check.sizeBytes, resumedFromBytes: existingPartSize };
        }
        unlinkSync(partPath);
        existingPartSize = 0;
      }
    }

    try {
      const headers: Record<string, string> = {};
      if (existingPartSize > 0) {
        headers.Range = `bytes=${existingPartSize}-`;
        headers['If-Range'] = `"${sha256}"`;
      }

      const resp = await this.fetchRemote(cfg, `/api/blobs/${sha256}`, { method: 'GET', headers });
      if (resp.status === 404) {
        return { ok: false, reason: 'REMOTE_BLOB_NOT_UPLOADED_YET' };
      }
      if (resp.status === 416) {
        if (existsSync(partPath)) unlinkSync(partPath);
        return { ok: false, reason: 'RANGE_NOT_SATISFIABLE' };
      }
      if (!resp.ok) {
        return { ok: false, reason: `HTTP_${resp.status}` };
      }

      const chunk = Buffer.from(await resp.arrayBuffer());
      let resumedFromBytes = 0;
      if (resp.status === 206 && existingPartSize > 0) {
        appendFileSync(partPath, chunk);
        resumedFromBytes = existingPartSize;
      } else {
        writeFileSync(partPath, chunk);
      }

      // Full-file integrity verification BEFORE atomic publish (Section 6.3)
      const verified = sha256File(partPath);
      if (verified.sha256 !== sha256 || (expectedSize !== undefined && verified.sizeBytes !== expectedSize)) {
        unlinkSync(partPath);
        return {
          ok: false,
          reason: `HASH_OR_SIZE_MISMATCH(got=${verified.sha256.slice(0, 12)},size=${verified.sizeBytes})`,
        };
      }

      mkdirSync(dirname(targetPath), { recursive: true });
      renameSync(partPath, targetPath);
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at, remote_vault_id, remote_epoch)
           VALUES (?, 1, ?, ?, ?, ?)
           ON CONFLICT(sha256) DO UPDATE SET
             local_present = 1, remote_verified_at = excluded.remote_verified_at,
             remote_vault_id = excluded.remote_vault_id, remote_epoch = excluded.remote_epoch,
             last_accessed_at = excluded.last_accessed_at`,
        )
        .run(sha256, now, now, vaultId, vaultEpoch);

      return { ok: true, sizeBytes: verified.sizeBytes, resumedFromBytes };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Section 6.2.5 & 6.4 Safe Epoch Recovery (Server Restore / Rollback Reconciliation):
   * 1. Creates a full consistent local backup FIRST (DB + outbox + blobs) before modifying any state.
   * 2. Pulls the server's new-epoch history (0..pinned H) to establish the new authoritative remote baseline.
   * 3. Compares the pre-recovery local backup against the rolled-back server baseline to rescue lost ACKed history.
   */
  public async recoverFromEpochChange(backupDestDir?: string): Promise<EpochRecoveryResult> {
    const cfg = this.getConfig();
    if (!cfg || !cfg.remoteUrl || !cfg.token) {
      throw new Error('Sync is not configured');
    }

    const hsResp = await this.fetchRemote(cfg, '/api/sync/handshake', { method: 'GET' });
    if (!hsResp.ok) {
      throw new Error(`Handshake failed during epoch recovery (HTTP ${hsResp.status})`);
    }
    const hs = (await hsResp.json()) as SyncHandshakeResponse;
    const previousEpoch = readLocalStateJson<number>(this.db, 'vault_epoch');

    // 1. Create consistent local safety backup BEFORE changing any local sync state
    const localBackupDir = resolve(
      backupDestDir ?? join(this.dataDir, 'epoch-recovery-backups', `pre-epoch-${hs.vaultEpoch}-${Date.now()}`),
    );
    createConsistentBackup(this.store.handle, this.store.blobStore, localBackupDir);

    // 2. Pull remote 0..H from the new epoch into memory first to inspect authoritative server state
    const serverEntries: SyncPullResponse['entries'] = [];
    let cursor = 0;
    let pinnedUntil: number | null = null;
    for (;;) {
      const qs = new URLSearchParams({
        since_seq: String(cursor),
        limit: String(Math.min(100, hs.maxPullLimit)),
        expected_epoch: String(hs.vaultEpoch),
      });
      if (pinnedUntil !== null) qs.set('until_seq', String(pinnedUntil));
      const pr = await this.fetchRemote(cfg, `/api/sync/pull?${qs.toString()}`, { method: 'GET' });
      if (!pr.ok) {
        throw new Error(`Pull failed during epoch recovery (HTTP ${pr.status})`);
      }
      const page = (await pr.json()) as SyncPullResponse;
      if (pinnedUntil === null) pinnedUntil = page.untilSeq;
      serverEntries.push(...page.entries);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }

    const remoteEditableHeads = new Map<string, { headOpId: string; snapshot: Record<string, unknown> }>();
    const remoteReviewIds = new Set<string>();
    const remoteActivityIds = new Set<string>();
    const remoteAlgIds = new Set<string>();
    const remoteBlobShas = new Set<string>();

    for (const entry of serverEntries) {
      for (const m of entry.envelope.mutations) {
        if (m.op === 'append') {
          if (m.kind === 'review_log') remoteReviewIds.add(m.id);
          else if (m.kind === 'activity_event') remoteActivityIds.add(m.id);
          else if (m.kind === 'algorithm_config') remoteAlgIds.add(m.id);
          else if (m.kind === 'blob_meta') remoteBlobShas.add(m.id);
        } else {
          const key = `${m.kind}:${m.id}`;
          const prev = remoteEditableHeads.get(key)?.snapshot ?? {};
          remoteEditableHeads.set(key, {
            headOpId: entry.opId,
            snapshot: { ...prev, ...m.data },
          });
        }
      }
    }

    // 3. Read pre-recovery local state directly from the consistent backup DB snapshot
    const backupDb = new DatabaseSync(join(localBackupDir, 'memoflow.db'), { readOnly: true });
    let rescuedAppendEvents = 0;
    let rescuedNewEntities = 0;
    let recordedConflicts = 0;

    try {
      const rescueMutations: SyncMutation[] = [];

      const localAlgs = backupDb.prepare('SELECT id, library_version, params_json FROM algorithm_configs').all() as Array<
        Record<string, unknown>
      >;
      for (const a of localAlgs) {
        if (!remoteAlgIds.has(String(a.id))) {
          rescueMutations.push({ kind: 'algorithm_config', op: 'append', id: String(a.id), data: a });
        }
      }

      const localBlobs = backupDb.prepare('SELECT sha256, size_bytes, mime_type FROM blobs').all() as Array<
        Record<string, unknown>
      >;
      for (const b of localBlobs) {
        if (!remoteBlobShas.has(String(b.sha256))) {
          rescueMutations.push({ kind: 'blob_meta', op: 'append', id: String(b.sha256), data: b });
        }
      }

      const editableTables: Array<{ kind: EditableEntityKind; table: string }> = [
        { kind: 'track', table: 'tracks' },
        { kind: 'document', table: 'documents' },
        { kind: 'chapter', table: 'chapters' },
        { kind: 'reading_anchor', table: 'reading_anchors' },
        { kind: 'node', table: 'nodes' },
        { kind: 'node_link', table: 'node_links' },
      ];

      const pendingConflicts: Array<{
        kind: EditableEntityKind;
        id: string;
        localSnap: Record<string, unknown>;
        remoteSnap: Record<string, unknown>;
      }> = [];

      for (const { kind, table } of editableTables) {
        const rows = backupDb.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
        for (const r of rows) {
          const id = String(r.id);
          const localSnap = pickAllowedSyncFields(kind, r);
          const remoteHead = remoteEditableHeads.get(`${kind}:${id}`);
          if (!remoteHead) {
            rescueMutations.push({
              kind,
              op: localSnap.deleted_at !== null && localSnap.deleted_at !== undefined ? 'delete' : 'upsert',
              id,
              base_op_id: null,
              data: localSnap,
            });
            rescuedNewEntities += 1;
          } else {
            const remoteSnap = pickAllowedSyncFields(kind, remoteHead.snapshot);
            if (JSON.stringify(localSnap) !== JSON.stringify(remoteSnap)) {
              pendingConflicts.push({ kind, id, localSnap, remoteSnap });
            }
          }
        }
      }

      const localReviews = backupDb
        .prepare('SELECT * FROM review_logs ORDER BY reviewed_at ASC, device_id ASC, id ASC')
        .all() as Array<Record<string, unknown>>;
      for (const rev of localReviews) {
        if (!remoteReviewIds.has(String(rev.id))) {
          rescueMutations.push({ kind: 'review_log', op: 'append', id: String(rev.id), data: rev });
          rescuedAppendEvents += 1;
        }
      }

      const localActs = backupDb.prepare('SELECT * FROM activity_events ORDER BY created_at ASC, id ASC').all() as Array<
        Record<string, unknown>
      >;
      for (const act of localActs) {
        if (!remoteActivityIds.has(String(act.id))) {
          rescueMutations.push({ kind: 'activity_event', op: 'append', id: String(act.id), data: act });
          rescuedAppendEvents += 1;
        }
      }

      // 4. Atomically update local sync epoch, baseline heads, pull cursor, rescue outbox, and diverged conflicts
      const now = Date.now();
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        writeLocalStateJson(this.db, 'vault_id', hs.vaultId);
        writeLocalStateJson(this.db, 'vault_epoch', hs.vaultEpoch);
        writeLocalStateJson(this.db, 'sync_pull_cursor', 0);
        this.db.exec(
          `UPDATE local_blob_cache SET remote_verified_at = NULL, remote_vault_id = NULL, remote_epoch = NULL`,
        );
        this.db.exec(`DELETE FROM entity_heads`);
        this.db.exec(`DELETE FROM sync_outbox`);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }

      // Apply server's authoritative 0..H entries
      applyClientPullPage(this.db, serverEntries, pinnedUntil ?? hs.headSeq, now);

      // Enqueue rescued lost-after-rollback facts & record diverged editable entities as inspectable conflicts
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        if (rescueMutations.length > 0) {
          const chunkSize = 64;
          for (let i = 0; i < rescueMutations.length; i += chunkSize) {
            const slice = rescueMutations.slice(i, i + chunkSize);
            const rescueOpId = `rescue::ep${hs.vaultEpoch}::${ulid()}`;
            const env: SyncEnvelope = {
              protocol_version: MEMOFLOW_SYNC_PROTOCOL_VERSION,
              op_id: rescueOpId,
              device_id: this.store.deviceId,
              created_at: now,
              mutations: slice,
            };
            this.db
              .prepare(`INSERT INTO sync_outbox(op_id, payload_json, status, created_at) VALUES (?, ?, 'pending', ?)`)
              .run(rescueOpId, JSON.stringify(env), now);
          }
        }

        for (const c of pendingConflicts) {
          const cid = `cfb_ep_${ulid()}`;
          this.db
            .prepare(
              `INSERT INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
            )
            .run(
              cid,
              c.kind,
              c.id,
              `epoch_recovery_${hs.vaultEpoch}_${c.id}`,
              JSON.stringify(c.localSnap),
              JSON.stringify(c.remoteSnap),
              `服务端代次变更（epoch ${String(previousEpoch)} -> ${hs.vaultEpoch}）后正文存在差异，已保留本机备份与远端版本待你确认`,
              now,
            );
          recordedConflicts += 1;
        }

        writeLocalStateJson(this.db, 'sync_outbox_capture_enabled', true);
        this.saveRuntimeMeta({
          epochMismatch: false,
          vaultMismatch: false,
          lastError: null,
          lastErrorCode: null,
          remoteHeadSeq: pinnedUntil ?? hs.headSeq,
        });
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    } finally {
      backupDb.close();
    }

    // 5. Push rescued history + re-verify/re-upload local blobs onto the new epoch
    await this.runSync();

    return {
      ok: true,
      localBackupDir,
      previousEpoch,
      newEpoch: hs.vaultEpoch,
      rescuedAppendEvents,
      rescuedNewEntities,
      recordedConflicts,
      status: this.getStatus(),
    };
  }

  /**
   * Section 6.3 Safe Local Blob Cache Prune:
   * Strictly ONLY evicts blobs verified on the CURRENT `(vaultId, vaultEpoch)` with zero pending
   * outbox references, not active anchor, and not pinned/open. Never deletes an un-uploaded local PDF!
   */
  public pruneLocalBlobCache(options: PruneBlobCacheOptions = {}): PruneBlobCacheResult {
    const vaultId = readLocalStateJson<string>(this.db, 'vault_id');
    const vaultEpoch = readLocalStateJson<number>(this.db, 'vault_epoch');

    const protectedShas = new Set<string>(options.pinnedSha256s ?? []);

    if (options.openDocumentId) {
      const openDoc = this.db
        .prepare('SELECT blob_sha256 FROM documents WHERE id = ?')
        .get(options.openDocumentId) as { blob_sha256: string } | undefined;
      if (openDoc) protectedShas.add(openDoc.blob_sha256);
    }

    const activeAnchor = this.store.getActiveAnchor();
    if (activeAnchor) {
      if (activeAnchor.crop_blob_sha256) protectedShas.add(activeAnchor.crop_blob_sha256);
      const doc = this.db
        .prepare('SELECT blob_sha256 FROM documents WHERE id = ?')
        .get(activeAnchor.document_id) as { blob_sha256: string } | undefined;
      if (doc) protectedShas.add(doc.blob_sha256);
    }

    const outboxRows = this.db
      .prepare(`SELECT payload_json FROM sync_outbox WHERE status IN ('pending', 'blocked_conflict')`)
      .all() as Array<{ payload_json: string }>;
    for (const r of outboxRows) {
      const env = JSON.parse(r.payload_json) as SyncEnvelope;
      for (const m of env.mutations) {
        if (m.kind === 'blob_meta') protectedShas.add(m.id);
        if (m.kind === 'document' && typeof m.data.blob_sha256 === 'string') {
          protectedShas.add(m.data.blob_sha256);
        }
        if (m.kind === 'reading_anchor' && typeof m.data.crop_blob_sha256 === 'string') {
          protectedShas.add(m.data.crop_blob_sha256);
        }
      }
    }

    const cachedRows = this.db
      .prepare(
        `SELECT c.sha256, b.size_bytes, c.remote_verified_at, c.remote_vault_id, c.remote_epoch, c.last_accessed_at
         FROM local_blob_cache c
         JOIN blobs b ON b.sha256 = c.sha256
         WHERE c.local_present = 1
         ORDER BY COALESCE(c.last_accessed_at, 0) ASC, c.sha256 ASC`,
      )
      .all() as Array<{
      sha256: string;
      size_bytes: number;
      remote_verified_at: number | null;
      remote_vault_id: string | null;
      remote_epoch: number | null;
      last_accessed_at: number | null;
    }>;

    let totalCachedBytes = cachedRows.reduce((acc, r) => acc + Number(r.size_bytes), 0);
    const maxCacheBytes = options.pruneAllVerified ? 0 : (options.maxCacheBytes ?? 2 * 1024 * 1024 * 1024);

    let prunedCount = 0;
    let freedBytes = 0;
    let skippedUnverifiedCount = 0;
    let skippedProtectedCount = 0;

    for (const row of cachedRows) {
      const verifiedOnCurrentEpoch =
        vaultId !== null &&
        vaultEpoch !== null &&
        row.remote_verified_at !== null &&
        row.remote_vault_id === vaultId &&
        Number(row.remote_epoch) === Number(vaultEpoch);

      if (!verifiedOnCurrentEpoch) {
        skippedUnverifiedCount += 1;
        continue;
      }
      if (protectedShas.has(row.sha256)) {
        skippedProtectedCount += 1;
        continue;
      }
      if (!options.pruneAllVerified && totalCachedBytes <= maxCacheBytes) {
        break;
      }

      const absPath = this.store.blobStore.getAbsolutePath(row.sha256);
      if (existsSync(absPath)) {
        unlinkSync(absPath);
      }
      this.db.prepare(`UPDATE local_blob_cache SET local_present = 0 WHERE sha256 = ?`).run(row.sha256);
      prunedCount += 1;
      freedBytes += Number(row.size_bytes);
      totalCachedBytes = Math.max(0, totalCachedBytes - Number(row.size_bytes));
    }

    return {
      prunedCount,
      freedBytes,
      skippedUnverifiedCount,
      skippedProtectedCount,
      remainingCachedBytes: totalCachedBytes,
    };
  }
}
