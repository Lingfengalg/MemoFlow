import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  MEMOFLOW_PROTOCOL_VERSION,
  MEMOFLOW_SYNC_PROTOCOL_VERSION,
  SYNC_LIMITS,
  type SyncEnvelope,
  type SyncHandshakeResponse,
  type SyncPullEntry,
  type SyncPullResponse,
  type SyncPushItemResult,
  type SyncPushResponse,
} from '@memoflow/core';
import {
  applyServerSyncEnvelope,
  BlobStore,
  openMemoFlowDatabase,
  readLocalStateJson,
  writeLocalStateJson,
  type MemoFlowDatabase,
} from '@memoflow/db';

const SHA256_RE = /^[0-9a-f]{64}$/;

export interface StartSyncServerOptions {
  dataDir: string;
  host?: string; // defaults to 127.0.0.1 (behind reverse proxy TLS)
  port?: number; // defaults to 8787 (pass 0 for ephemeral test port)
  migrationsDir?: string;
  maxBlobBytes?: number;
  minFreeDiskBytes?: number;
  rateLimitPerMinute?: number;
}

export interface IssuedSyncToken {
  tokenId: string;
  deviceId: string;
  label: string;
  token: string;
  createdAt: number;
}

export interface SyncTokenSummary {
  token_id: string;
  device_id: string;
  label: string;
  created_at: number;
  revoked_at: number | null;
}

export interface RunningSyncServer {
  host: string;
  port: number;
  baseUrl: string;
  dataDir: string;
  vaultId: string;
  getVaultEpoch: () => number;
  server: FastifyInstance;
  dbHandle: MemoFlowDatabase;
  blobStore: BlobStore;
  issueToken: (deviceId: string, label?: string) => IssuedSyncToken;
  revokeToken: (tokenId: string) => boolean;
  listTokens: () => SyncTokenSummary[];
  close: () => Promise<void>;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function safeHexEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function ensureVaultIdentity(handle: MemoFlowDatabase): { vaultId: string; vaultEpoch: number } {
  handle.db.exec('BEGIN IMMEDIATE;');
  try {
    let vaultId = readLocalStateJson<string>(handle.db, 'vault_id');
    if (!vaultId) {
      vaultId = `vlt_${ulid()}`;
      writeLocalStateJson(handle.db, 'vault_id', vaultId);
    }
    let vaultEpoch = readLocalStateJson<number>(handle.db, 'vault_epoch');
    if (vaultEpoch === null || !Number.isInteger(vaultEpoch) || vaultEpoch < 1) {
      vaultEpoch = 1;
      writeLocalStateJson(handle.db, 'vault_epoch', vaultEpoch);
    }
    handle.db.exec('COMMIT;');
    return { vaultId, vaultEpoch };
  } catch (err) {
    handle.db.exec('ROLLBACK;');
    throw err;
  }
}

export function issueSyncTokenInDb(
  handle: MemoFlowDatabase,
  deviceId: string,
  label: string = '',
): IssuedSyncToken {
  const cleanDevice = deviceId.trim();
  if (!cleanDevice) {
    throw new Error('deviceId cannot be empty');
  }
  const tokenId = `tok_${ulid()}`;
  const token = `mf_sync_${randomBytes(32).toString('hex')}`;
  const tokenHash = sha256Hex(token);
  const createdAt = Date.now();
  handle.db
    .prepare(
      `INSERT INTO sync_tokens(token_id, device_id, label, token_sha256, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .run(tokenId, cleanDevice, label.trim(), tokenHash, createdAt);
  return { tokenId, deviceId: cleanDevice, label: label.trim(), token, createdAt };
}

export function revokeSyncTokenInDb(handle: MemoFlowDatabase, tokenId: string): boolean {
  const res = handle.db
    .prepare(`UPDATE sync_tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL`)
    .run(Date.now(), tokenId);
  return Number(res.changes) > 0;
}

export function listSyncTokensInDb(handle: MemoFlowDatabase): SyncTokenSummary[] {
  return handle.db
    .prepare(`SELECT token_id, device_id, label, created_at, revoked_at FROM sync_tokens ORDER BY created_at DESC`)
    .all() as unknown as SyncTokenSummary[];
}

const PushBodySchema = z.object({
  envelopes: z.array(z.unknown()).min(1).max(SYNC_LIMITS.MAX_PUSH_BATCH),
  expectedEpoch: z.number().int().positive().optional(),
});

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number = 60_000,
  ) {}

  public check(key: string, nowMs: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
    if (this.limit <= 0) return { allowed: true, retryAfterSec: 0 };
    const cutoff = nowMs - this.windowMs;
    const arr = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (arr.length >= this.limit) {
      const oldest = arr[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      this.hits.set(key, arr);
      return { allowed: false, retryAfterSec };
    }
    arr.push(nowMs);
    this.hits.set(key, arr);
    return { allowed: true, retryAfterSec: 0 };
  }
}

function getFreeDiskBytesSafe(dirPath: string): number | null {
  try {
    const info = statfsSync(dirPath);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return null;
  }
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): { valid: true; start: number; end: number } | { valid: false } {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { valid: false };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { valid: false };

  let start: number;
  let end: number;
  if (!startStr && endStr) {
    // Suffix byte range: bytes=-500
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return { valid: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize) {
      return { valid: false };
    }
    end = Math.min(end, totalSize - 1);
    if (end < start) return { valid: false };
  }
  return { valid: true, start, end };
}

/**
 * Starts the self-hosted MemoFlow VPS Sync Server (`--mode=sync`).
 * Strictly exposes ONLY sync metadata and content-addressed blob routes (Section 6.1):
 * never exposes local file import, active anchors, token issuance, or local management endpoints.
 */
export async function startSyncServer(options: StartSyncServerOptions): Promise<RunningSyncServer> {
  const dataDir = resolve(options.dataDir);
  mkdirSync(dataDir, { recursive: true });

  const dbHandle = openMemoFlowDatabase({
    dbPath: join(dataDir, 'memoflow.db'),
    synchronous: 'FULL',
    migrationsDir: options.migrationsDir,
  });
  const blobStore = new BlobStore(dataDir);
  const { vaultId } = ensureVaultIdentity(dbHandle);

  const maxBlobBytes = options.maxBlobBytes ?? SYNC_LIMITS.MAX_BLOB_BYTES;
  const minFreeDiskBytes = options.minFreeDiskBytes ?? 100 * 1024 * 1024;
  const rateLimiter = new SlidingWindowRateLimiter(options.rateLimitPerMinute ?? 600);

  const getVaultEpoch = (): number => {
    return readLocalStateJson<number>(dbHandle.db, 'vault_epoch') ?? 1;
  };
  const getHeadSeq = (): number => {
    const row = dbHandle.db
      .prepare('SELECT COALESCE(MAX(server_seq), 0) AS m FROM change_log')
      .get() as { m: number };
    return Number(row.m ?? 0);
  };
  const getMinCursor = (): number => {
    // v1 does not auto-prune change_log; minCursor stays 0 unless explicitly pruned in future versions
    return readLocalStateJson<number>(dbHandle.db, 'sync_min_cursor') ?? 0;
  };

  const server = Fastify({
    logger: false,
    bodyLimit: SYNC_LIMITS.MAX_PUSH_BODY_BYTES,
    forceCloseConnections: true,
  });

  // Strict CORS allowlist exclusively for Capacitor Android / local WebView origins (Bearer auth only, no cookies)
  const isAllowedClientOrigin = (origin: string | undefined): origin is string => {
    if (!origin) return false;
    return /^(https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?|capacitor:\/\/localhost|ionic:\/\/localhost)$/.test(origin);
  };

  server.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (isAllowedClientOrigin(origin)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, HEAD, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
      reply.header('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Retry-After');
    }
    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }
  });

  // Public liveness probe: leaks zero paths, tokens, or counts
  server.get('/healthz', async () => ({ ok: true }));

  // Per-request authentication & rate limiting for all /api/* routes
  server.addHook('onRequest', async (request, reply) => {
    if (request.url === '/healthz') return;

    const auth = request.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Missing Bearer token' });
    }
    const providedToken = auth.slice('Bearer '.length).trim();
    if (!providedToken) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Empty Bearer token' });
    }
    const providedHash = sha256Hex(providedToken);
    const tokenRow = dbHandle.db
      .prepare('SELECT token_id, device_id, token_sha256, revoked_at FROM sync_tokens WHERE token_sha256 = ?')
      .get(providedHash) as
      | { token_id: string; device_id: string; token_sha256: string; revoked_at: number | null }
      | undefined;

    if (!tokenRow || !safeHexEquals(providedHash, tokenRow.token_sha256)) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid sync token' });
    }
    if (tokenRow.revoked_at !== null) {
      return reply.code(401).send({ error: 'TOKEN_REVOKED', message: 'Sync token has been revoked' });
    }

    const rl = rateLimiter.check(tokenRow.token_id);
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSec));
      return reply.code(429).send({ error: 'RATE_LIMITED', message: 'Too many requests', retryAfterSec: rl.retryAfterSec });
    }

    (request as unknown as { syncAuth?: { tokenId: string; deviceId: string } }).syncAuth = {
      tokenId: tokenRow.token_id,
      deviceId: tokenRow.device_id,
    };
  });

  // 1. Handshake
  server.get('/api/sync/handshake', async (request): Promise<SyncHandshakeResponse> => {
    const auth = (request as unknown as { syncAuth: { deviceId: string } }).syncAuth;
    return {
      vaultId,
      vaultEpoch: getVaultEpoch(),
      protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
      syncProtocolVersion: MEMOFLOW_SYNC_PROTOCOL_VERSION,
      schemaVersion: dbHandle.schemaVersion,
      headSeq: getHeadSeq(),
      minCursor: getMinCursor(),
      serverTimeMs: Date.now(),
      maxPushBatch: SYNC_LIMITS.MAX_PUSH_BATCH,
      maxPullLimit: SYNC_LIMITS.MAX_PULL_LIMIT,
      maxBlobBytes,
      deviceId: auth.deviceId,
    };
  });

  // 2. Push (batch of envelopes, each committed as an independent atomic unit)
  server.post('/api/sync/push', async (request, reply): Promise<SyncPushResponse | void> => {
    const parsed = PushBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const currentEpoch = getVaultEpoch();
    if (parsed.data.expectedEpoch !== undefined && parsed.data.expectedEpoch !== currentEpoch) {
      return reply.code(409).send({
        error: 'EPOCH_MISMATCH',
        message: `Server vault epoch is ${currentEpoch}, client expected ${parsed.data.expectedEpoch}`,
        vaultId,
        vaultEpoch: currentEpoch,
        headSeq: getHeadSeq(),
        minCursor: getMinCursor(),
      });
    }

    const results: SyncPushItemResult[] = [];
    for (const rawEnv of parsed.data.envelopes) {
      results.push(applyServerSyncEnvelope(dbHandle.db, rawEnv as SyncEnvelope, Date.now()));
    }
    return {
      vaultId,
      vaultEpoch: currentEpoch,
      results,
    };
  });

  // 3. Pull (pinned upper bound `until_seq`, strict ascending `server_seq`)
  server.get('/api/sync/pull', async (request, reply): Promise<SyncPullResponse | void> => {
    const q = request.query as {
      since_seq?: string;
      until_seq?: string;
      limit?: string;
      expected_epoch?: string;
    };
    const currentEpoch = getVaultEpoch();
    if (q.expected_epoch !== undefined) {
      const exp = Number(q.expected_epoch);
      if (!Number.isInteger(exp) || exp !== currentEpoch) {
        return reply.code(409).send({
          error: 'EPOCH_MISMATCH',
          message: `Server vault epoch is ${currentEpoch}, client expected ${String(q.expected_epoch)}`,
          vaultId,
          vaultEpoch: currentEpoch,
          headSeq: getHeadSeq(),
          minCursor: getMinCursor(),
        });
      }
    }

    const sinceSeq = q.since_seq !== undefined ? Number(q.since_seq) : 0;
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'since_seq must be a non-negative integer' });
    }
    const minCursor = getMinCursor();
    if (sinceSeq < minCursor) {
      return reply.code(409).send({
        error: 'CURSOR_EXPIRED',
        message: `Cursor ${sinceSeq} is older than minCursor ${minCursor}`,
        vaultId,
        vaultEpoch: currentEpoch,
        headSeq: getHeadSeq(),
        minCursor,
      });
    }

    const headSeq = getHeadSeq();
    let untilSeq = q.until_seq !== undefined ? Number(q.until_seq) : headSeq;
    if (!Number.isInteger(untilSeq) || untilSeq < 0) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'until_seq must be a non-negative integer' });
    }
    if (untilSeq > headSeq) {
      // Pin to current head if client passed an outdated higher bound
      untilSeq = headSeq;
    }

    const rawLimit = q.limit !== undefined ? Number(q.limit) : SYNC_LIMITS.DEFAULT_PULL_LIMIT;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > SYNC_LIMITS.MAX_PULL_LIMIT) {
      return reply.code(422).send({
        error: 'VALIDATION_ERROR',
        message: `limit must be between 1 and ${SYNC_LIMITS.MAX_PULL_LIMIT}`,
      });
    }

    const rows = dbHandle.db
      .prepare(
        `SELECT server_seq, op_id, envelope_json, applied_at
         FROM change_log
         WHERE server_seq > ? AND server_seq <= ?
         ORDER BY server_seq ASC
         LIMIT ?`,
      )
      .all(sinceSeq, untilSeq, rawLimit) as Array<{
      server_seq: number;
      op_id: string;
      envelope_json: string;
      applied_at: number;
    }>;

    const entries: SyncPullEntry[] = rows.map((r) => ({
      serverSeq: Number(r.server_seq),
      opId: r.op_id,
      envelope: JSON.parse(r.envelope_json) as SyncEnvelope,
      appliedAt: Number(r.applied_at),
    }));

    const nextCursor = entries.length > 0 ? entries[entries.length - 1]!.serverSeq : Math.max(sinceSeq, untilSeq);
    const hasMore = entries.length === rawLimit && nextCursor < untilSeq;

    return {
      vaultId,
      vaultEpoch: currentEpoch,
      entries,
      nextCursor,
      untilSeq,
      hasMore,
    };
  });

  // 4. Streaming Content-Addressed Blobs (isolated content-type parser so JSON routes remain strict)
  await server.register(async (blobApp) => {
    blobApp.removeAllContentTypeParsers();
    blobApp.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    // HEAD /api/blobs/:sha256 — true only when actual verified file exists on disk
    blobApp.head('/api/blobs/:sha256', async (request, reply) => {
      const { sha256 } = request.params as { sha256: string };
      if (!SHA256_RE.test(sha256)) {
        return reply.code(422).send();
      }
      const absPath = blobStore.getAbsolutePath(sha256);
      if (!existsSync(absPath)) {
        return reply.code(404).send();
      }
      const st = statSync(absPath);
      const meta = dbHandle.db
        .prepare('SELECT size_bytes, mime_type FROM blobs WHERE sha256 = ?')
        .get(sha256) as { size_bytes: number; mime_type: string } | undefined;
      if (meta && st.size !== Number(meta.size_bytes)) {
        return reply.code(404).send();
      }
      reply.header('Content-Length', String(st.size));
      reply.header('Content-Type', meta?.mime_type ?? 'application/octet-stream');
      reply.header('ETag', `"${sha256}"`);
      reply.header('Accept-Ranges', 'bytes');
      return reply.code(200).send();
    });

    // PUT /api/blobs/:sha256 — streaming hash verification, byte cap, disk watermark, atomic rename
    blobApp.put('/api/blobs/:sha256', async (request, reply) => {
      const { sha256 } = request.params as { sha256: string };
      if (!SHA256_RE.test(sha256)) {
        return reply.code(422).send({ error: 'INVALID_SHA256', message: 'sha256 must be 64 lowercase hex characters' });
      }

      const contentLenRaw = request.headers['content-length'];
      if (contentLenRaw !== undefined) {
        const declaredLen = Number(contentLenRaw);
        if (Number.isFinite(declaredLen) && declaredLen > maxBlobBytes) {
          return reply.code(413).send({
            error: 'PAYLOAD_TOO_LARGE',
            message: `Blob exceeds maximum allowed size (${maxBlobBytes} bytes)`,
          });
        }
      }

      const targetPath = blobStore.getAbsolutePath(sha256);
      const tmpDir = join(dataDir, 'blobs', '.tmp');
      mkdirSync(tmpDir, { recursive: true });
      const freeBytes = getFreeDiskBytesSafe(tmpDir);
      if (freeBytes !== null && freeBytes < minFreeDiskBytes) {
        return reply.code(507).send({
          error: 'INSUFFICIENT_STORAGE',
          message: 'Server disk watermark reached; refusing blob upload',
        });
      }

      const tmpPath = join(tmpDir, `${sha256}.${randomBytes(6).toString('hex')}.upload`);
      const bodyStream = request.body as Readable;
      const hash = createHash('sha256');
      let receivedBytes = 0;
      let tooLarge = false;

      const ws = createWriteStream(tmpPath);
      try {
        for await (const rawChunk of bodyStream) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          receivedBytes += chunk.byteLength;
          if (receivedBytes > maxBlobBytes) {
            tooLarge = true;
            ws.destroy();
            break;
          }
          hash.update(chunk);
          if (!ws.write(chunk)) {
            await new Promise<void>((res, rej) => {
              ws.once('drain', res);
              ws.once('error', rej);
            });
          }
        }
        if (!tooLarge) {
          await new Promise<void>((res, rej) => {
            ws.once('error', rej);
            ws.end(() => res());
          });
        }
      } catch (err) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        return reply.code(400).send({
          error: 'UPLOAD_INTERRUPTED',
          message: err instanceof Error ? err.message : 'Upload stream aborted',
        });
      }

      if (tooLarge) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        return reply.code(413).send({
          error: 'PAYLOAD_TOO_LARGE',
          message: `Blob upload exceeded limit of ${maxBlobBytes} bytes`,
        });
      }

      const actualSha = hash.digest('hex');
      if (actualSha !== sha256) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        return reply.code(422).send({
          error: 'BLOB_HASH_MISMATCH',
          message: `Uploaded bytes SHA-256 '${actualSha}' does not match path '${sha256}'`,
        });
      }

      const mimeType =
        (typeof request.headers['x-memoflow-mime'] === 'string' && request.headers['x-memoflow-mime']) ||
        (typeof request.headers['content-type'] === 'string' && request.headers['content-type'].split(';')[0]!.trim()) ||
        'application/octet-stream';

      let deduplicated = false;
      if (existsSync(targetPath)) {
        deduplicated = true;
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      } else {
        mkdirSync(dirname(targetPath), { recursive: true });
        renameSync(tmpPath, targetPath);
      }

      dbHandle.db
        .prepare(`INSERT OR IGNORE INTO blobs(sha256, size_bytes, mime_type) VALUES (?, ?, ?)`)
        .run(sha256, receivedBytes, mimeType);

      reply.header('ETag', `"${sha256}"`);
      return reply.code(deduplicated ? 200 : 201).send({
        ok: true,
        sha256,
        sizeBytes: receivedBytes,
        deduplicated,
      });
    });

    // GET /api/blobs/:sha256 — supports Range (206/416), ETag (304), immutable stream
    blobApp.get('/api/blobs/:sha256', async (request, reply) => {
      const { sha256 } = request.params as { sha256: string };
      if (!SHA256_RE.test(sha256)) {
        return reply.code(422).send({ error: 'INVALID_SHA256' });
      }
      const absPath = blobStore.getAbsolutePath(sha256);
      if (!existsSync(absPath)) {
        return reply.code(404).send({ error: 'BLOB_NOT_FOUND' });
      }
      const st = statSync(absPath);
      const totalSize = st.size;
      const meta = dbHandle.db
        .prepare('SELECT mime_type FROM blobs WHERE sha256 = ?')
        .get(sha256) as { mime_type: string } | undefined;
      const etag = `"${sha256}"`;

      reply.header('ETag', etag);
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Cache-Control', 'private, immutable');
      reply.header('Content-Type', meta?.mime_type ?? 'application/octet-stream');

      if (request.headers['if-none-match'] === etag) {
        return reply.code(304).send();
      }

      const rangeHeader = request.headers.range;
      if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
        if (totalSize === 0) {
          reply.header('Content-Range', 'bytes */0');
          return reply.code(416).send();
        }
        const parsedRange = parseSingleByteRange(rangeHeader, totalSize);
        if (!parsedRange.valid) {
          reply.header('Content-Range', `bytes */${totalSize}`);
          return reply.code(416).send();
        }
        const chunkSize = parsedRange.end - parsedRange.start + 1;
        reply.header('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
        reply.header('Content-Length', String(chunkSize));
        return reply.code(206).send(createReadStream(absPath, { start: parsedRange.start, end: parsedRange.end }));
      }

      reply.header('Content-Length', String(totalSize));
      return reply.code(200).send(createReadStream(absPath));
    });
  });

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;
  await server.listen({ host, port });
  const addr = server.server.address();
  if (!addr || typeof addr === 'string') {
    await server.close();
    dbHandle.close();
    throw new Error('Failed to resolve bound sync server port');
  }
  const boundPort = addr.port;
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await server.close();
    try {
      dbHandle.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // ignore
    }
    dbHandle.close();
  };

  return {
    host,
    port: boundPort,
    baseUrl: `http://${connectHost}:${boundPort}`,
    dataDir,
    vaultId,
    getVaultEpoch,
    server,
    dbHandle,
    blobStore,
    issueToken: (deviceId: string, label?: string) => issueSyncTokenInDb(dbHandle, deviceId, label),
    revokeToken: (tokenId: string) => revokeSyncTokenInDb(dbHandle, tokenId),
    listTokens: () => listSyncTokensInDb(dbHandle),
    close,
  };
}
