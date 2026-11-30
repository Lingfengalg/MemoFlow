import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  MEMOFLOW_ENGINE_VERSION,
  MEMOFLOW_PROTOCOL_VERSION,
} from '@memoflow/core';
import {
  openMemoFlowDatabase,
  probeDatabaseCapabilities,
  searchNodes,
  BlobStore,
  MemoFlowStore,
  type MemoFlowDatabase,
} from '@memoflow/db';
import { registerDomainRoutes } from './routes/api-routes.js';
import { LocalSyncWorker } from './sync-client.js';
import {
  acquireEngineLock,
  computeDataDirHash,
  type EngineLockHandle,
} from './lock.js';
import {
  cleanupDiscoveryIfOwned,
  publishDiscoveryAndToken,
  resolveDefaultDataDir,
  type EngineDiscoveryRecord,
} from './discovery.js';
import { LeaseManager, type ClientLeaseKind } from './leases.js';

export interface StartLocalEngineOptions {
  dataDir?: string;
  idleExitMs?: number; // 0 disables automatic idle exit
  allowDevOrigin?: string; // ONLY for local Vite dev mode, never set in release
  migrationsDir?: string;
}

export interface RunningLocalEngine {
  instanceId: string;
  port: number;
  dataDir: string;
  token: string;
  discovery: EngineDiscoveryRecord;
  server: FastifyInstance;
  dbHandle: MemoFlowDatabase;
  blobStore: BlobStore;
  store: MemoFlowStore;
  syncWorker: LocalSyncWorker;
  close: () => Promise<void>;
}

function safeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const LeaseAcquireSchema = z.object({
  clientKind: z.enum(['desktop', 'mcp', 'tray', 'cli']),
  ttlMs: z.number().int().positive().optional(),
});

const LeaseIdSchema = z.object({
  leaseId: z.string().min(1),
  ttlMs: z.number().int().positive().optional(),
});

export async function startLocalEngine(options: StartLocalEngineOptions = {}): Promise<RunningLocalEngine> {
  const dataDir = resolveDefaultDataDir(options.dataDir);
  mkdirSync(dataDir, { recursive: true });

  // 1. Acquire OS-enforced single-writer lock first
  const lock: EngineLockHandle = await acquireEngineLock(dataDir);
  const instanceId = ulid();
  const token = randomBytes(32).toString('hex');
  const dataDirHash = computeDataDirHash(dataDir);

  let dbHandle: MemoFlowDatabase | null = null;
  let server: FastifyInstance | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;
  let closing = false;
  let boundPort = 0;

  try {
    // 2. Open SQLite database & BlobStore
    const dbPath = join(dataDir, 'memoflow.db');
    dbHandle = openMemoFlowDatabase({
      dbPath,
      synchronous: 'FULL',
      migrationsDir: options.migrationsDir,
    });
    const blobStore = new BlobStore(dataDir);

    // 3. Lease manager for multi-client lifecycle
    const leases = new LeaseManager(options.idleExitMs ?? 0, () => {
      void shutdown();
    });
    sweepTimer = setInterval(() => {
      leases.sweepExpired();
    }, 5_000);
    sweepTimer.unref();

    // 4. Fastify loopback HTTP server
    server = Fastify({ logger: false });

    // Public liveness probe: MUST NOT expose paths, PID, or tokens
    server.get('/healthz', async () => {
      return { ok: true };
    });

    // Strict security gate for all /api/* routes
    server.addHook('onRequest', async (request, reply) => {
      if (request.url === '/healthz') return;

      // Host header validation (DNS rebinding protection)
      const host = request.headers.host ?? '';
      const validHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);
      if (!validHosts.has(host)) {
        return reply.code(403).send({ error: 'FORBIDDEN_HOST', message: 'Invalid Host header' });
      }

      // Origin header validation (no cross-origin access unless explicit dev origin)
      const origin = request.headers.origin;
      if (origin !== undefined) {
        if (!options.allowDevOrigin || origin !== options.allowDevOrigin) {
          return reply.code(403).send({ error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin request rejected' });
        }
        reply.header('Access-Control-Allow-Origin', origin);
        reply.header('Vary', 'Origin');
      }

      // Bearer token validation
      const auth = request.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Missing Bearer token' });
      }
      const provided = auth.slice('Bearer '.length);
      if (!safeTokenEquals(provided, token)) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid Bearer token' });
      }
    });

    const activeDb = dbHandle;
    const store = new MemoFlowStore(activeDb, blobStore);
    const syncWorker = new LocalSyncWorker(store, dataDir);

    server.get('/api/status', async () => {
      const ver = activeDb.db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
      return {
        instanceId,
        protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
        schemaVersion: activeDb.schemaVersion,
        engineVersion: MEMOFLOW_ENGINE_VERSION,
        searchBackend: activeDb.searchBackend,
        sqliteVersion: ver.v,
        activeLeases: leases.countActive(),
        mode: 'local',
      };
    });

    server.get('/api/probe', async () => {
      return probeDatabaseCapabilities(activeDb);
    });

    server.get('/api/search', async (request, reply) => {
      const q = (request.query as { q?: string; trackId?: string; limit?: string }).q ?? '';
      const trackId = (request.query as { trackId?: string }).trackId;
      const limitRaw = (request.query as { limit?: string }).limit;
      const limit = limitRaw ? Number(limitRaw) : undefined;
      if (limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 200)) {
        return reply.code(422).send({ error: 'INVALID_LIMIT', message: 'limit must be 1..200' });
      }
      return searchNodes(activeDb, q, { trackId, limit });
    });

    server.post('/api/leases/acquire', async (request, reply) => {
      const parsed = LeaseAcquireSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      const lease = leases.acquire(parsed.data.clientKind as ClientLeaseKind, parsed.data.ttlMs);
      return lease;
    });

    server.post('/api/leases/heartbeat', async (request, reply) => {
      const parsed = LeaseIdSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      const updated = leases.heartbeat(parsed.data.leaseId, parsed.data.ttlMs);
      if (!updated) {
        return reply.code(404).send({ error: 'LEASE_NOT_FOUND' });
      }
      return updated;
    });

    server.post('/api/leases/release', async (request, reply) => {
      const parsed = LeaseIdSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      const released = leases.release(parsed.data.leaseId);
      return { released, activeLeases: leases.countActive() };
    });

    registerDomainRoutes(server, store, leases, syncWorker);

    // Bind exclusively to loopback ephemeral port
    await server.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to determine bound loopback port');
    }
    boundPort = addr.port;

    const discovery: EngineDiscoveryRecord = {
      instanceId,
      protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
      schemaVersion: activeDb.schemaVersion,
      engineVersion: MEMOFLOW_ENGINE_VERSION,
      port: boundPort,
      dataDirHash,
      startedAt: Date.now(),
    };

    // 5. Atomically publish credentials and discovery record AFTER listening
    publishDiscoveryAndToken(dataDir, discovery, token);

    const shutdown = async () => {
      if (closing) return;
      closing = true;
      leases.stop();
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      cleanupDiscoveryIfOwned(dataDir, instanceId);
      if (server) {
        await server.close();
      }
      if (dbHandle) {
        try {
          dbHandle.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
        } catch {
          // WAL checkpoint is maintenance, not required for commit durability
        }
        dbHandle.close();
      }
      await lock.release();
    };

    return {
      instanceId,
      port: boundPort,
      dataDir,
      token,
      discovery,
      server,
      dbHandle: activeDb,
      blobStore,
      store,
      syncWorker,
      close: shutdown,
    };
  } catch (err) {
    if (sweepTimer) clearInterval(sweepTimer);
    cleanupDiscoveryIfOwned(dataDir, instanceId);
    if (server) {
      await server.close().catch(() => {});
    }
    if (dbHandle) {
      try {
        dbHandle.close();
      } catch {
        // ignore
      }
    }
    await lock.release();
    throw err;
  }
}

export function resolveBundledMigrationsDir(baseDir: string): string {
  return resolve(baseDir, 'migrations');
}
