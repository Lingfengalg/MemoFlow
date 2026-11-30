import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const repoRoot = resolve(import.meta.dirname, '..');
const installerExe = resolve(
  repoRoot,
  'apps',
  'desktop',
  'src-tauri',
  'target',
  'release',
  'bundle',
  'nsis',
  'MemoFlow_0.1.0_x64-setup.exe',
);
const pluginDistDir = resolve(repoRoot, 'apps', 'agy-plugin', 'dist-plugin');
const migrationsSrcDir = resolve(repoRoot, 'packages', 'db', 'src', 'migrations');

assert.ok(existsSync(installerExe), `Missing NSIS installer at ${installerExe}; run tauri:build first.`);
assert.ok(existsSync(pluginDistDir), `Missing packed plugin at ${pluginDistDir}; run npm run pack:plugin first.`);

const sandbox = mkdtempSync(join(tmpdir(), 'memoflow-p4-release-'));
const installDir = join(sandbox, 'App');
const userDataDir = join(sandbox, 'UserData');
const backupDir = join(sandbox, 'FullBackup');
const restoredDir = join(sandbox, 'RestoredEmpty');
const mdExportDir = join(sandbox, 'MarkdownExport');
mkdirSync(userDataDir, { recursive: true });

function waitUntil(fn, timeoutMs = 15_000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    const end = Date.now() + stepMs;
    while (Date.now() < end) {
      // short sync wait for Windows uninstaller child process
    }
  }
  return fn();
}

async function main() {
  let installed = false;
  try {
    console.log('=== 1. Non-admin silent NSIS install into isolated directory ===');
    const installRes = spawnSync(installerExe, ['/S', `/D=${installDir}`], {
      windowsHide: true,
      timeout: 60_000,
    });
    assert.equal(installRes.status, 0, `NSIS silent install failed with exit code ${installRes.status}`);
    installed = true;

    const installedExe = join(installDir, 'memoflow-desktop.exe');
    const uninstallerExe = join(installDir, 'uninstall.exe');
    assert.ok(
      waitUntil(() => existsSync(installedExe) && existsSync(uninstallerExe), 15_000),
      'Installed memoflow-desktop.exe or uninstall.exe not found after silent install',
    );
    assert.ok(existsSync(join(installDir, 'memoflow-node.exe')), 'Bundled sidecar missing in installed folder');
    assert.ok(existsSync(join(installDir, 'engine', 'engine.mjs')), 'Bundled engine.mjs missing in installed folder');
    assert.ok(existsSync(join(installDir, 'engine', 'migrations', '003_sync.sql')), 'Migration 003 missing in installed folder');
    console.log('Non-admin install OK:', { installDir, installedExe });

    console.log('=== 2. Seed legacy v2 user library & run installed MemoFlow.exe offline cold-start upgrade ===');
    const dbPath = join(userDataDir, 'memoflow.db');
    const sql1 = readFileSync(join(migrationsSrcDir, '001_core.sql'), 'utf8');
    const sql2 = readFileSync(join(migrationsSrcDir, '002_fts.sql'), 'utf8');
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    raw.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;`);
    raw.exec(sql1);
    raw.exec(sql2);
    raw.prepare(`INSERT INTO schema_migrations(version, applied_at) VALUES (1, 1700000000000), (2, 1700000001000)`).run();
    raw.prepare(`INSERT INTO local_state(key, value_json) VALUES ('search_backend', '"fts5_trigram"')`).run();
    raw.prepare(`INSERT INTO tracks(id, name, slug) VALUES ('trk_p4', 'C 语言指针', 'c-pointers')`).run();
    raw.prepare(
      `INSERT INTO nodes(id, type, track_id, title, content_md, answer_md, status, created_at)
       VALUES ('nod_p4_secret_title', 'item', 'trk_p4', 'SECRET_TITLE_ONLY_FOR_EXPORT', 'SECRET_BODY_CONTENT', 'SECRET_ANSWER_CONTENT', 'active', 1700000002000)`,
    ).run();
    raw.close();

    const cleanEnv = {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      WINDIR: process.env.WINDIR ?? 'C:\\Windows',
      TEMP: process.env.TEMP ?? tmpdir(),
      TMP: process.env.TMP ?? tmpdir(),
      PATH: 'C:\\Windows\\System32;C:\\Windows',
      MEMOFLOW_DATA_DIR: userDataDir,
    };

    const probeOut = execFileSync(installedExe, ['--phase0-probe'], {
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const probeJson = JSON.parse(probeOut.trim());
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.unauthorizedStatus, 401);
    assert.equal(probeJson.status.protocolVersion, '1.0.0');
    assert.equal(probeJson.status.schemaVersion, 3);
    assert.equal(probeJson.probe.integrityCheck, 'ok');
    assert.equal(probeJson.probe.foreignKeyViolations, 0);

    // Verify automatic pre-migration safety backup was created during upgrade!
    const upgradeBackupsRoot = join(userDataDir, 'upgrade-backups');
    assert.ok(existsSync(upgradeBackupsRoot), 'Expected automatic pre-migration backup folder');
    const preDirs = readdirSync(upgradeBackupsRoot).filter((d) => d.startsWith('pre-v2-to-v3-'));
    assert.equal(preDirs.length, 1, 'Expected exactly one pre-v2-to-v3 backup');
    const upgMeta = JSON.parse(readFileSync(join(upgradeBackupsRoot, preDirs[0], 'upgrade-meta.json'), 'utf8'));
    assert.equal(upgMeta.fromSchemaVersion, 2);
    assert.equal(upgMeta.toSchemaVersion, 3);
    assert.equal(upgMeta.verifiedIntegrityOk, true);
    console.log('Installed offline cold-start + legacy v2->v3 auto-backup upgrade OK!');

    console.log('=== 3. Backup -> clean restore, readable Markdown export & privacy-safe diagnostics ===');
    // Wait briefly for idle engine shutdown, then start engine cleanly in-process via dist-bundle to test HTTP export & diagnostics
    await new Promise((r) => setTimeout(r, 1400));
    const { startLocalEngine } = await import('../apps/server/dist/index.js');
    const eng = await startLocalEngine({ dataDir: userDataDir, idleExitMs: 0 });
    try {
      const headers = {
        Authorization: `Bearer ${eng.token}`,
        'Content-Type': 'application/json',
      };
      const base = `http://127.0.0.1:${eng.port}`;

      // Consistent backup + empty-dir restore
      const bkResp = await fetch(`${base}/api/backup/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ destDir: backupDir }),
      });
      assert.equal(bkResp.status, 200);
      const bk = await bkResp.json();
      assert.equal(bk.complete, true);

      const rsResp = await fetch(`${base}/api/backup/restore`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ backupDir, targetDataDir: restoredDir }),
      });
      assert.equal(rsResp.status, 200);
      const rs = await rsResp.json();
      assert.equal(rs.ok, true);
      assert.equal(rs.integrityCheck, 'ok');
      assert.equal(rs.foreignKeyViolations, 0);

      // Readable Markdown + JSON export
      const mdResp = await fetch(`${base}/api/export/markdown`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ destDir: mdExportDir }),
      });
      assert.equal(mdResp.status, 200);
      const mdInfo = await mdResp.json();
      assert.equal(mdInfo.stats.tracks, 1);
      assert.equal(mdInfo.stats.nodes, 1);
      assert.ok(existsSync(join(mdExportDir, 'README.md')));
      assert.ok(existsSync(join(mdExportDir, 'memoflow-export.json')));
      assert.ok(existsSync(join(mdExportDir, 'tracks', 'c-pointers', 'index.md')));
      const exportReadme = readFileSync(join(mdExportDir, 'README.md'), 'utf8');
      assert.equal(exportReadme.includes(eng.token), false, 'Export must never leak token');
      assert.equal(exportReadme.includes(sandbox), false, 'Export must never leak local absolute path');

      // Privacy-safe diagnostics (Section 9)
      const diagResp = await fetch(`${base}/api/diagnostics`, {
        headers: { Authorization: `Bearer ${eng.token}` },
      });
      assert.equal(diagResp.status, 200);
      const diagText = await diagResp.text();
      assert.equal(diagText.includes(eng.token), false, 'Diagnostics must never contain token');
      assert.equal(diagText.includes('SECRET_TITLE_ONLY_FOR_EXPORT'), false, 'Diagnostics must never contain note title');
      assert.equal(diagText.includes('SECRET_BODY_CONTENT'), false, 'Diagnostics must never contain note body');
      assert.equal(diagText.includes('SECRET_ANSWER_CONTENT'), false, 'Diagnostics must never contain user answer');
      assert.equal(diagText.includes(sandbox), false, 'Diagnostics must never contain full host path');
      const diag = JSON.parse(diagText);
      assert.equal(diag.schemaVersion, 3);
      assert.equal(diag.counts.nodes, 1);
      console.log('Backup/restore, Markdown export, and privacy-safe diagnostics OK!');
    } finally {
      await eng.close();
    }

    console.log('=== 4. Antigravity plugin artifact discovery integrity check ===');
    const pluginManifest = JSON.parse(readFileSync(join(pluginDistDir, 'plugin.json'), 'utf8'));
    const mcpCfg = JSON.parse(readFileSync(join(pluginDistDir, 'mcp_config.json'), 'utf8'));
    assert.equal(pluginManifest.name, 'memoflow');
    assert.ok(existsSync(join(pluginDistDir, 'assets', 'logo.svg')));
    assert.ok(existsSync(join(pluginDistDir, 'skills', 'memoflow-tutor', 'SKILL.md')));
    assert.ok(existsSync(join(pluginDistDir, 'dist', 'mcp-server.js')));
    assert.ok(existsSync(join(pluginDistDir, 'dist', 'panel.html')));
    assert.ok(JSON.stringify(mcpCfg).includes('mcp-server.js'));
    console.log('Antigravity plugin discovery structure OK!');

    console.log('=== 5. Uninstall MemoFlow & verify user data directory is 100% preserved ===');
    const uninstRes = spawnSync(uninstallerExe, ['/S'], {
      windowsHide: true,
      timeout: 60_000,
    });
    assert.equal(uninstRes.status, 0, `NSIS silent uninstall failed with code ${uninstRes.status}`);
    installed = false;
    assert.ok(
      waitUntil(() => !existsSync(installedExe), 15_000),
      'memoflow-desktop.exe should be removed after uninstall',
    );
    // CRITICAL PHASE 4 EXIT GATE: User data & upgrade backups remain untouched after uninstall!
    assert.ok(existsSync(dbPath), 'User database memoflow.db MUST be preserved after uninstall');
    assert.ok(existsSync(upgradeBackupsRoot), 'Upgrade backups MUST be preserved after uninstall');
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const preserved = checkDb.prepare(`SELECT title FROM nodes WHERE id = 'nod_p4_secret_title'`).get();
      assert.equal(preserved?.title, 'SECRET_TITLE_ONLY_FOR_EXPORT');
    } finally {
      checkDb.close();
    }
    console.log('\nALL PHASE 4 NON-ADMIN INSTALL, UPGRADE, EXPORT, PLUGIN & UNINSTALL PRESERVATION DRILLS PASSED!');
  } finally {
    if (installed) {
      const uninst = join(installDir, 'uninstall.exe');
      if (existsSync(uninst)) {
        spawnSync(uninst, ['/S'], { windowsHide: true, timeout: 30_000 });
        waitUntil(() => !existsSync(join(installDir, 'memoflow-desktop.exe')), 10_000);
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    try {
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
    } catch {
      // Windows NSIS self-deleting uninstaller may briefly hold sandbox handle
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
