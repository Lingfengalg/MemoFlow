import { spawn } from 'node:child_process';
import { MEMOFLOW_PROTOCOL_VERSION } from '@memoflow/core';
import {
  readDiscoveryRecord,
  readTokenRecord,
  resolveDefaultDataDir,
  type EngineDiscoveryRecord,
} from './discovery.js';

export interface VerifiedEngineConnection {
  baseUrl: string;
  token: string;
  discovery: EngineDiscoveryRecord;
}

export interface EnsureEngineOptions {
  dataDir?: string;
  nodeExecutable?: string;
  engineScriptPath: string;
  idleExitMs?: number;
  timeoutMs?: number;
}

async function verifyExistingEngine(dataDir: string): Promise<VerifiedEngineConnection | null> {
  const discovery = readDiscoveryRecord(dataDir);
  const tokenRec = readTokenRecord(dataDir);
  if (!discovery || !tokenRec) return null;
  if (discovery.instanceId !== tokenRec.instanceId) return null;

  const baseUrl = `http://127.0.0.1:${discovery.port}`;
  try {
    const res = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${tokenRec.token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { instanceId?: string; protocolVersion?: string };
    if (body.instanceId !== discovery.instanceId) return null;
    if (body.protocolVersion !== MEMOFLOW_PROTOCOL_VERSION) {
      throw new Error(
        `Incompatible MemoFlow engine protocol '${String(body.protocolVersion)}' (expected '${MEMOFLOW_PROTOCOL_VERSION}')`,
      );
    }
    return { baseUrl, token: tokenRec.token, discovery };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Incompatible MemoFlow engine protocol')) {
      throw err;
    }
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Shared client launcher: connects to an already-running authenticated engine for dataDir,
 * or spawns a detached engine process and arbitrates races via the kernel exclusive lock.
 */
export async function ensureLocalEngine(options: EnsureEngineOptions): Promise<VerifiedEngineConnection> {
  const dataDir = resolveDefaultDataDir(options.dataDir);
  const existing = await verifyExistingEngine(dataDir);
  if (existing) return existing;

  const nodeBin = options.nodeExecutable ?? process.execPath;
  const args = [options.engineScriptPath, '--mode=local', `--data-dir=${dataDir}`];
  if (options.idleExitMs !== undefined) {
    args.push(`--idle-exit-ms=${options.idleExitMs}`);
  }

  const child = spawn(nodeBin, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    const conn = await verifyExistingEngine(dataDir);
    if (conn) return conn;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for MemoFlow local engine in '${dataDir}'`);
}
