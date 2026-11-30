import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface EngineDiscoveryRecord {
  instanceId: string;
  protocolVersion: string;
  schemaVersion: number;
  engineVersion: string;
  port: number;
  dataDirHash: string;
  startedAt: number;
}

export interface EngineTokenRecord {
  instanceId: string;
  token: string;
}

export function resolveDefaultDataDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return resolve(overrideDir.trim());
  }
  if (process.env.MEMOFLOW_DATA_DIR && process.env.MEMOFLOW_DATA_DIR.trim().length > 0) {
    return resolve(process.env.MEMOFLOW_DATA_DIR.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return resolve(localAppData, 'MemoFlow');
  }
  if (process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim().length > 0) {
    return resolve(process.env.XDG_DATA_HOME.trim(), 'memoflow');
  }
  return resolve(homedir(), '.memoflow');
}

export function getDiscoveryPath(dataDir: string): string {
  return join(resolve(dataDir), 'engine.discovery.json');
}

export function getTokenPath(dataDir: string): string {
  return join(resolve(dataDir), 'engine.token');
}

function writeAtomicJson(targetPath: string, payload: unknown, mode?: number): void {
  const tmpPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`;
  const data = JSON.stringify(payload, null, 2);
  writeFileSync(tmpPath, data, { encoding: 'utf8', mode });
  renameSync(tmpPath, targetPath);
}

export function publishDiscoveryAndToken(
  dataDir: string,
  discovery: EngineDiscoveryRecord,
  token: string,
): void {
  mkdirSync(resolve(dataDir), { recursive: true });
  // Write token first (0600 on POSIX; user-profile ACL on Windows), then publish discovery atomically
  writeAtomicJson(getTokenPath(dataDir), { instanceId: discovery.instanceId, token } satisfies EngineTokenRecord, 0o600);
  writeAtomicJson(getDiscoveryPath(dataDir), discovery, 0o600);
}

export function readDiscoveryRecord(dataDir: string): EngineDiscoveryRecord | null {
  const path = getDiscoveryPath(dataDir);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as EngineDiscoveryRecord;
  } catch {
    return null;
  }
}

export function readTokenRecord(dataDir: string): EngineTokenRecord | null {
  const path = getTokenPath(dataDir);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as EngineTokenRecord;
  } catch {
    return null;
  }
}

export function cleanupDiscoveryIfOwned(dataDir: string, instanceId: string): void {
  const current = readDiscoveryRecord(dataDir);
  if (current && current.instanceId === instanceId) {
    try {
      unlinkSync(getDiscoveryPath(dataDir));
    } catch {
      // ignore
    }
  }
  const currentTok = readTokenRecord(dataDir);
  if (currentTok && currentTok.instanceId === instanceId) {
    try {
      unlinkSync(getTokenPath(dataDir));
    } catch {
      // ignore
    }
  }
}
