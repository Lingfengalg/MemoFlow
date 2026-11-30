import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EngineAlreadyRunningError,
  ensureLocalEngine,
  getDiscoveryPath,
  startLocalEngine,
} from '../index.js';

function rawHttpRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolveDone, rejectErr) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolveDone({ statusCode: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', rejectErr);
    req.end();
  });
}

test('Local engine security: /healthz leaks nothing; unauthorized/wrong-Host/Origin requests rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memoflow-eng-sec-'));
  const engine = await startLocalEngine({ dataDir: dir, idleExitMs: 0 });
  try {
    // 1. /healthz returns liveness only
    const h = await rawHttpRequest(engine.port, '/healthz', { Host: `127.0.0.1:${engine.port}` });
    assert.equal(h.statusCode, 200);
    assert.deepEqual(JSON.parse(h.body), { ok: true });

    // 2. Missing Bearer token -> 401
    const noTok = await rawHttpRequest(engine.port, '/api/status', { Host: `127.0.0.1:${engine.port}` });
    assert.equal(noTok.statusCode, 401);

    // 3. Wrong Bearer token -> 401
    const badTok = await rawHttpRequest(engine.port, '/api/status', {
      Host: `127.0.0.1:${engine.port}`,
      Authorization: 'Bearer deadbeef',
    });
    assert.equal(badTok.statusCode, 401);

    // 4. Spoofed Host header (DNS rebinding attempt) -> 403
    const badHost = await rawHttpRequest(engine.port, '/api/status', {
      Host: 'evil.example.com',
      Authorization: `Bearer ${engine.token}`,
    });
    assert.equal(badHost.statusCode, 403);

    // 5. Cross-origin request -> 403
    const badOrigin = await rawHttpRequest(engine.port, '/api/status', {
      Host: `127.0.0.1:${engine.port}`,
      Origin: 'https://attacker.example',
      Authorization: `Bearer ${engine.token}`,
    });
    assert.equal(badOrigin.statusCode, 403);

    // 6. Valid authenticated loopback request -> 200
    const ok = await rawHttpRequest(engine.port, '/api/status', {
      Host: `127.0.0.1:${engine.port}`,
      Authorization: `Bearer ${engine.token}`,
    });
    assert.equal(ok.statusCode, 200);
    const parsed = JSON.parse(ok.body) as { instanceId: string; mode: string; searchBackend: string };
    assert.equal(parsed.instanceId, engine.instanceId);
    assert.equal(parsed.mode, 'local');
    assert.equal(parsed.searchBackend, 'fts5_trigram');

    // 7. Second engine on same dataDir is rejected by OS exclusive lock
    await assert.rejects(() => startLocalEngine({ dataDir: dir, idleExitMs: 0 }), EngineAlreadyRunningError);
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Concurrent cold-start arbitration: desktop + simulated MCP client share ONE engine and idle-exit on last lease release', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memoflow-eng-race-'));
  const here = dirname(fileURLToPath(import.meta.url));
  const cliScript = resolve(here, '..', 'cli.js');

  try {
    // Launch two cold-start clients simultaneously against the same fresh data directory
    const [desktopConn, mcpConn] = await Promise.all([
      ensureLocalEngine({ dataDir: dir, engineScriptPath: cliScript, idleExitMs: 800, timeoutMs: 12_000 }),
      ensureLocalEngine({ dataDir: dir, engineScriptPath: cliScript, idleExitMs: 800, timeoutMs: 12_000 }),
    ]);

    assert.equal(desktopConn.discovery.instanceId, mcpConn.discovery.instanceId);
    assert.equal(desktopConn.baseUrl, mcpConn.baseUrl);
    assert.equal(desktopConn.token, mcpConn.token);

    // Acquire leases for both clients
    const leaseDesktop = (await fetch(`${desktopConn.baseUrl}/api/leases/acquire`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${desktopConn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clientKind: 'desktop' }),
    }).then((r) => r.json())) as { leaseId: string };

    const leaseMcp = (await fetch(`${mcpConn.baseUrl}/api/leases/acquire`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpConn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clientKind: 'mcp' }),
    }).then((r) => r.json())) as { leaseId: string };

    const stBoth = (await fetch(`${desktopConn.baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${desktopConn.token}` },
    }).then((r) => r.json())) as { activeLeases: number };
    assert.equal(stBoth.activeLeases, 2);

    // Closing the first client (desktop) MUST keep engine alive for surviving MCP client
    await fetch(`${desktopConn.baseUrl}/api/leases/release`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${desktopConn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ leaseId: leaseDesktop.leaseId }),
    });

    await new Promise((r) => setTimeout(r, 1100));
    const stAfterDesktopExit = (await fetch(`${mcpConn.baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${mcpConn.token}` },
    }).then((r) => r.json())) as { activeLeases: number; instanceId: string };
    assert.equal(stAfterDesktopExit.activeLeases, 1);
    assert.equal(stAfterDesktopExit.instanceId, mcpConn.discovery.instanceId);

    // Releasing the last lease triggers graceful idle shutdown and removes discovery record
    await fetch(`${mcpConn.baseUrl}/api/leases/release`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpConn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ leaseId: leaseMcp.leaseId }),
    });

    const deadline = Date.now() + 5_000;
    let exited = false;
    while (Date.now() < deadline) {
      if (!existsSync(getDiscoveryPath(dir))) {
        exited = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(exited, true, 'Engine should clean up discovery and idle-exit after last lease release');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
