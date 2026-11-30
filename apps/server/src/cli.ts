import { join, resolve } from 'node:path';
import {
  BlobStore,
  createConsistentBackup,
  openMemoFlowDatabase,
  restoreVpsBackupToEmptyDir,
} from '@memoflow/db';
import { EngineAlreadyRunningError } from './lock.js';
import { startLocalEngine } from './engine.js';
import {
  ensureVaultIdentity,
  issueSyncTokenInDb,
  listSyncTokensInDb,
  revokeSyncTokenInDb,
  startSyncServer,
} from './sync-server.js';

function parseArg(prefix: string): string | undefined {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

async function main(): Promise<void> {
  const mode = parseArg('--mode=') ?? 'local';
  const dataDir = parseArg('--data-dir=');

  if (mode === 'sync') {
    const syncDataDir = dataDir ?? process.env.MEMOFLOW_DATA_DIR;
    if (!syncDataDir) {
      console.error('Missing --data-dir=<path> or MEMOFLOW_DATA_DIR for --mode=sync');
      process.exit(2);
    }
    const host = parseArg('--host=') ?? process.env.MEMOFLOW_SYNC_HOST ?? '127.0.0.1';
    const portRaw = parseArg('--port=') ?? process.env.MEMOFLOW_SYNC_PORT ?? '8787';
    const port = Number(portRaw);
    const maxBlobRaw = parseArg('--max-blob-bytes=');
    const srv = await startSyncServer({
      dataDir: syncDataDir,
      host,
      port: Number.isFinite(port) ? port : 8787,
      maxBlobBytes: maxBlobRaw ? Number(maxBlobRaw) : undefined,
    });
    const handleSignal = () => {
      void srv.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
    process.stdout.write(
      `${JSON.stringify({
        event: 'sync_server_ready',
        host: srv.host,
        port: srv.port,
        vaultId: srv.vaultId,
        vaultEpoch: srv.getVaultEpoch(),
      })}\n`,
    );
    return;
  }

  if (mode === 'token-issue' || mode === 'token-revoke' || mode === 'token-list' || mode === 'backup') {
    const targetDir = dataDir ?? process.env.MEMOFLOW_DATA_DIR;
    if (!targetDir) {
      console.error(`Missing --data-dir=<path> or MEMOFLOW_DATA_DIR for --mode=${mode}`);
      process.exit(2);
    }
    const absDir = resolve(targetDir);
    const handle = openMemoFlowDatabase({ dbPath: join(absDir, 'memoflow.db'), synchronous: 'FULL' });
    try {
      ensureVaultIdentity(handle);
      if (mode === 'token-issue') {
        const deviceId = parseArg('--device-id=') ?? '';
        const label = parseArg('--label=') ?? '';
        if (!deviceId) {
          console.error('Missing --device-id=<id> for --mode=token-issue');
          process.exit(2);
        }
        const issued = issueSyncTokenInDb(handle, deviceId, label);
        process.stdout.write(`${JSON.stringify(issued, null, 2)}\n`);
        return;
      }
      if (mode === 'token-revoke') {
        const tokenId = parseArg('--token-id=') ?? '';
        if (!tokenId) {
          console.error('Missing --token-id=<id> for --mode=token-revoke');
          process.exit(2);
        }
        const revoked = revokeSyncTokenInDb(handle, tokenId);
        process.stdout.write(`${JSON.stringify({ tokenId, revoked })}\n`);
        return;
      }
      if (mode === 'token-list') {
        process.stdout.write(`${JSON.stringify({ tokens: listSyncTokensInDb(handle) }, null, 2)}\n`);
        return;
      }
      if (mode === 'backup') {
        const dest = parseArg('--dest=');
        if (!dest) {
          console.error('Missing --dest=<dir> for --mode=backup');
          process.exit(2);
        }
        const manifest = createConsistentBackup(handle, new BlobStore(absDir), dest);
        process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
        if (!manifest.complete) process.exit(3);
        return;
      }
    } finally {
      handle.close();
    }
  }

  if (mode === 'restore-vps') {
    const backupDir = parseArg('--backup-dir=');
    const targetDataDir = parseArg('--target-data-dir=');
    if (!backupDir || !targetDataDir) {
      console.error('Missing --backup-dir=<dir> and --target-data-dir=<emptyDir> for --mode=restore-vps');
      process.exit(2);
    }
    const res = restoreVpsBackupToEmptyDir(backupDir, targetDataDir);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (mode !== 'local') {
    console.error(`Unknown mode '${mode}'. Supported: local, sync, token-issue, token-revoke, token-list, backup, restore-vps.`);
    process.exit(2);
  }

  const idleRaw = parseArg('--idle-exit-ms=');
  const idleExitMs = idleRaw !== undefined ? Number(idleRaw) : 15_000;
  const allowDevOrigin = parseArg('--allow-dev-origin=');

  try {
    const engine = await startLocalEngine({
      dataDir,
      idleExitMs: Number.isFinite(idleExitMs) ? idleExitMs : 15_000,
      allowDevOrigin,
    });

    const handleSignal = () => {
      void engine.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);

    // Emit structured JSON ready line only to stdout (no token!)
    process.stdout.write(
      `${JSON.stringify({
        event: 'engine_ready',
        instanceId: engine.instanceId,
        port: engine.port,
        protocolVersion: engine.discovery.protocolVersion,
        schemaVersion: engine.discovery.schemaVersion,
      })}\n`,
    );
  } catch (err) {
    if (err instanceof EngineAlreadyRunningError) {
      // Another instance legitimately won the OS exclusive lock; exit cleanly with distinct code 20
      process.exit(20);
    }
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  }
}

void main();
