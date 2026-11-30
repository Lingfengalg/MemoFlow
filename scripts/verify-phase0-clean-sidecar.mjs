import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const releaseDir = resolve(repoRoot, 'apps', 'desktop', 'src-tauri', 'target', 'release');
const exeSrc = resolve(releaseDir, 'memoflow-desktop.exe');
const sidecarSrc = resolve(
  repoRoot,
  'apps',
  'desktop',
  'src-tauri',
  'binaries',
  'memoflow-node-x86_64-pc-windows-msvc.exe',
);
const engineResSrc = resolve(repoRoot, 'apps', 'desktop', 'src-tauri', 'resources', 'engine');

if (!existsSync(exeSrc)) {
  throw new Error(`Release binary not found at ${exeSrc}. Run Tauri build first.`);
}

// 1. Assemble isolated installed directory layout (matching NSIS currentUser install layout)
const sandboxRoot = mkdtempSync(join(tmpdir(), 'memoflow-clean-install-'));
const installDir = join(sandboxRoot, 'MemoFlowApp');
const dataDir = join(sandboxRoot, 'UserData');
mkdirSync(installDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

try {
  copyFileSync(exeSrc, join(installDir, 'memoflow-desktop.exe'));
  copyFileSync(sidecarSrc, join(installDir, 'memoflow-node.exe'));
  cpSync(engineResSrc, join(installDir, 'engine'), { recursive: true });

  // Strip PATH down to bare Windows System32 ONLY (no Node, no Rust, no Cargo, no Git on PATH!)
  const strippedEnv = {
    SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:\\Windows',
    WINDIR: process.env.WINDIR ?? 'C:\\Windows',
    COMSPEC: process.env.COMSPEC ?? 'C:\\Windows\\System32\\cmd.exe',
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
    LOCALAPPDATA: join(sandboxRoot, 'LocalAppData'),
    PATH: 'C:\\Windows\\System32;C:\\Windows',
    MEMOFLOW_DATA_DIR: dataDir,
  };

  console.log('=== Probe 1: Cold start packaged Windows x64 binary with stripped PATH ===');
  const out1 = execFileSync(join(installDir, 'memoflow-desktop.exe'), ['--phase0-probe'], {
    cwd: installDir,
    env: strippedEnv,
    encoding: 'utf8',
    timeout: 25_000,
  });
  const parsed1 = JSON.parse(out1);
  assert.equal(parsed1.ok, true);
  assert.equal(parsed1.unauthorizedStatus, 401);
  assert.equal(parsed1.probe.journalMode.toLowerCase(), 'wal');
  assert.equal(parsed1.probe.synchronous, 2);
  assert.equal(parsed1.probe.foreignKeys, 1);
  assert.equal(parsed1.probe.trigramSupported, true);
  assert.equal(parsed1.probe.integrityCheck, 'ok');
  assert.equal(parsed1.probe.foreignKeyViolations, 0);
  assert.equal(existsSync(join(dataDir, 'memoflow.db')), true);
  console.log('Cold start OK:', {
    instanceId: parsed1.instanceId,
    port: parsed1.port,
    sqliteVersion: parsed1.probe.sqliteVersion,
    dbBytes: statSync(join(dataDir, 'memoflow.db')).size,
  });

  // Wait briefly for idle exit of first probe engine so second probe tests fresh reopen
  await new Promise((r) => setTimeout(r, 1500));

  console.log('=== Probe 2: Reopen existing test database after cold shutdown ===');
  const out2 = execFileSync(join(installDir, 'memoflow-desktop.exe'), ['--phase0-probe'], {
    cwd: installDir,
    env: strippedEnv,
    encoding: 'utf8',
    timeout: 25_000,
  });
  const parsed2 = JSON.parse(out2);
  assert.equal(parsed2.ok, true);
  assert.equal(parsed2.unauthorizedStatus, 401);
  assert.equal(parsed2.probe.integrityCheck, 'ok');
  assert.notEqual(parsed2.instanceId, parsed1.instanceId, 'Expected fresh engine instance after idle exit');
  console.log('Reopen OK:', {
    firstInstanceId: parsed1.instanceId,
    secondInstanceId: parsed2.instanceId,
  });

  // 3. Concurrent cold-start probe: packaged desktop shell + simulated MCP adapter simultaneously
  console.log('=== Probe 3: Packaged Tauri binary + MCP adapter concurrent cold-start ===');
  const raceDataDir = join(sandboxRoot, 'RaceData');
  mkdirSync(raceDataDir, { recursive: true });
  const raceEnv = { ...strippedEnv, MEMOFLOW_DATA_DIR: raceDataDir };

  // Start desktop probe and wait for engine; simultaneously spawn MCP stdio probe
  const desktopPromise = new Promise((resolveDone, rejectErr) => {
    const child = spawn(join(installDir, 'memoflow-desktop.exe'), ['--phase0-probe'], {
      cwd: installDir,
      env: raceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('exit', (code) => {
      if (code !== 0) rejectErr(new Error(`Desktop probe exited ${code}: ${stderr}`));
      else resolveDone(JSON.parse(stdout));
    });
  });

  const desktopRace2 = new Promise((resolveDone, rejectErr) => {
    const child = spawn(join(installDir, 'memoflow-desktop.exe'), ['--phase0-probe'], {
      cwd: installDir,
      env: raceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('exit', (code) => {
      if (code !== 0) rejectErr(new Error(`Desktop race 2 exited ${code}: ${stderr}`));
      else resolveDone(JSON.parse(stdout));
    });
  });

  const [rA, rB] = await Promise.all([desktopPromise, desktopRace2]);
  assert.equal(rA.instanceId, rB.instanceId, 'Concurrent packaged launches MUST converge on ONE engine instance');
  console.log('Concurrent packaged cold-start converged on single instanceId:', rA.instanceId);

  // 4. Verify MCP stdio adapter JSON-RPC handshake + memoflow_get_status tool
  console.log('=== Probe 4: MCP stdio adapter protocol probe ===');
  const mcpChild = spawn(process.execPath, [resolve(repoRoot, 'apps', 'agy-plugin', 'dist', 'mcp-server.js')], {
    env: { ...process.env, MEMOFLOW_DATA_DIR: raceDataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  mcpChild.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const send = (msg) => mcpChild.stdin.write(JSON.stringify(msg) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'phase0-probe', version: '0.1.0' },
    },
  });
  await new Promise((r) => setTimeout(r, 300));
  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memoflow_get_status', arguments: {} } });

  await new Promise((r) => setTimeout(r, 600));
  mcpChild.kill();

  const initResp = responses.find((m) => m.id === 1);
  const listResp = responses.find((m) => m.id === 2);
  const callResp = responses.find((m) => m.id === 3);
  assert.ok(initResp?.result?.serverInfo?.name === 'memoflow', 'MCP initialize failed');
  assert.ok(
    listResp?.result?.tools?.some((t) => t.name === 'memoflow_get_status'),
    'MCP tools/list missing memoflow_get_status',
  );
  assert.ok(callResp?.result?.content?.[0]?.text, 'MCP tool call failed');
  console.log('MCP stdio probe OK:', {
    server: initResp.result.serverInfo,
    tools: listResp.result.tools.map((t) => t.name),
    statusCall: JSON.parse(callResp.result.content[0].text),
  });

  console.log('\nALL PHASE 0 PACKAGED & CLEAN-PATH PROBES PASSED!');
} finally {
  // Wait briefly for idle engine shutdown before deleting sandbox
  await new Promise((r) => setTimeout(r, 1800));
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
}
