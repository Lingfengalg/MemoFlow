import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const engineEntry = resolve(repoRoot, 'apps', 'server', 'dist-bundle', 'engine.mjs');
assert.ok(existsSync(engineEntry), `Missing bundled engine at ${engineEntry}; run npm run build:server:bundle first.`);

const root = mkdtempSync(join(tmpdir(), 'memoflow-p3-cli-'));
const vpsDir = join(root, 'vps-data');
const backupDir = join(root, 'vps-backup');
const restoredDir = join(root, 'vps-restored');
mkdirSync(vpsDir, { recursive: true });

function runCli(args) {
  const out = execFileSync(process.execPath, [engineEntry, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  return JSON.parse(out.trim());
}

async function main() {
  let child = null;
  try {
    console.log('=== 1. CLI token-issue & token-list on bundled VPS engine ===');
    const issued = runCli(['--mode=token-issue', `--data-dir=${vpsDir}`, '--device-id=dev_cli_1', '--label=VPS Drill']);
    assert.ok(issued.tokenId.startsWith('tok_'));
    assert.ok(issued.token.startsWith('mf_sync_'));

    const listed = runCli(['--mode=token-list', `--data-dir=${vpsDir}`]);
    assert.equal(listed.tokens.length, 1);
    assert.equal(listed.tokens[0].token_id, issued.tokenId);
    assert.equal('token_sha256' in listed.tokens[0], false, 'token-list must never leak token hashes');

    console.log('=== 2. Spawn bundled --mode=sync process and verify HTTP handshake & healthz ===');
    child = spawn(process.execPath, [engineEntry, '--mode=sync', `--data-dir=${vpsDir}`, '--host=127.0.0.1', '--port=0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const ready = await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for sync_server_ready')), 10_000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolveReady(JSON.parse(buf.slice(0, nl)));
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`VPS sync process exited early with code ${code}`));
      });
    });

    assert.equal(ready.event, 'sync_server_ready');
    assert.equal(ready.vaultEpoch, 1);
    const baseUrl = `http://127.0.0.1:${ready.port}`;

    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { ok: true });

    const hs = await fetch(`${baseUrl}/api/sync/handshake`, {
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    assert.equal(hs.status, 200);
    const hsData = await hs.json();
    assert.equal(hsData.vaultId, ready.vaultId);
    assert.equal(hsData.vaultEpoch, 1);
    assert.equal(hsData.syncProtocolVersion, 'sync-v1');

    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    child = null;

    console.log('=== 3. CLI --mode=backup & --mode=restore-vps (epoch 1 -> 2) ===');
    const manifest = runCli(['--mode=backup', `--data-dir=${vpsDir}`, `--dest=${backupDir}`]);
    assert.equal(manifest.complete, true);
    assert.equal(manifest.syncMeta.vaultEpoch, 1);

    const restored = runCli(['--mode=restore-vps', `--backup-dir=${backupDir}`, `--target-data-dir=${restoredDir}`]);
    assert.equal(restored.ok, true);
    assert.equal(restored.previousEpoch, 1);
    assert.equal(restored.newEpoch, 2);
    assert.equal(restored.integrityCheck, 'ok');
    assert.equal(restored.foreignKeyViolations, 0);

    console.log('=== 4. CLI --mode=token-revoke ===');
    const rev = runCli(['--mode=token-revoke', `--data-dir=${restoredDir}`, `--token-id=${issued.tokenId}`]);
    assert.equal(rev.revoked, true);

    console.log('\nALL PHASE 3 BUNDLED VPS CLI PROBES PASSED!', {
      vaultId: ready.vaultId,
      restoredEpoch: restored.newEpoch,
      elapsedRestoreMs: restored.elapsedMs,
    });
  } finally {
    if (child) child.kill('SIGTERM');
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
