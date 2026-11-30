import { createHash } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer, connect, type Server } from 'node:net';
import { join, resolve } from 'node:path';

export interface EngineLockHandle {
  lockId: string;
  release: () => Promise<void>;
}

export class EngineAlreadyRunningError extends Error {
  constructor(public readonly lockId: string) {
    super(`Another MemoFlow engine already holds exclusive lock '${lockId}'`);
    this.name = 'EngineAlreadyRunningError';
  }
}

export function normalizeDataDir(dataDir: string): string {
  const abs = resolve(dataDir);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function computeDataDirHash(dataDir: string): string {
  return createHash('sha256').update(normalizeDataDir(dataDir)).digest('hex');
}

function getLockEndpoint(dataDir: string, hash: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\memoflow-engine-${hash.slice(0, 32)}`;
  }
  return join(resolve(dataDir), 'engine.lock.sock');
}

function isUnixSocketAlive(sockPath: string): Promise<boolean> {
  return new Promise((resolveDone) => {
    const client = connect({ path: sockPath });
    client.once('connect', () => {
      client.destroy();
      resolveDone(true);
    });
    client.once('error', () => {
      client.destroy();
      resolveDone(false);
    });
  });
}

/**
 * Acquires an OS-enforced exclusive single-writer lock scoped to the normalized data directory.
 * On Windows, binds an exclusive kernel Named Pipe (auto-released by OS on crash/SIGKILL).
 */
export async function acquireEngineLock(dataDir: string): Promise<EngineLockHandle> {
  const hash = computeDataDirHash(dataDir);
  const endpoint = getLockEndpoint(dataDir, hash);

  if (process.platform !== 'win32' && existsSync(endpoint)) {
    const alive = await isUnixSocketAlive(endpoint);
    if (alive) {
      throw new EngineAlreadyRunningError(hash);
    }
    try {
      unlinkSync(endpoint);
    } catch {
      // ignore race; listen below will arbitrate
    }
  }

  const server: Server = createServer((socket) => {
    socket.end();
  });

  await new Promise<void>((resolveReady, rejectErr) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        rejectErr(new EngineAlreadyRunningError(hash));
        return;
      }
      rejectErr(err);
    });
    server.listen({ path: endpoint, exclusive: true }, () => {
      resolveReady();
    });
  });

  let released = false;
  return {
    lockId: hash,
    release: async () => {
      if (released) return;
      released = true;
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      if (process.platform !== 'win32' && existsSync(endpoint)) {
        try {
          unlinkSync(endpoint);
        } catch {
          // ignore cleanup failure
        }
      }
    },
  };
}
