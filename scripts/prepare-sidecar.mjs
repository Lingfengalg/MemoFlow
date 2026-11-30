import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const tauriDir = resolve(repoRoot, 'apps', 'desktop', 'src-tauri');
const binariesDir = resolve(tauriDir, 'binaries');
const engineResDir = resolve(tauriDir, 'resources', 'engine');
const bundleSrcDir = resolve(repoRoot, 'apps', 'server', 'dist-bundle');

if (!existsSync(resolve(bundleSrcDir, 'engine.mjs'))) {
  throw new Error('Missing apps/server/dist-bundle/engine.mjs — run `npm run build:server:bundle` first.');
}

function resolveTargetTriple() {
  const overrideArg = process.argv.find((a) => a.startsWith('--target='));
  if (overrideArg) return overrideArg.slice('--target='.length);

  if (process.platform === 'win32') {
    return process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  }
  if (process.platform === 'linux') {
    return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  }
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  throw new Error(`Unsupported platform/arch for sidecar bundling: ${process.platform}/${process.arch}`);
}

// 1. Copy exact locked Node 24 runtime binary with Tauri target triple suffix
const targetTriple = resolveTargetTriple();
const exeExt = targetTriple.includes('windows') ? '.exe' : '';
const sidecarDest = resolve(binariesDir, `memoflow-node-${targetTriple}${exeExt}`);
mkdirSync(binariesDir, { recursive: true });
copyFileSync(process.execPath, sidecarDest);
if (!targetTriple.includes('windows')) {
  chmodSync(sidecarDest, 0o755);
}

// 2. Copy bundled engine.mjs + SQL migrations into Tauri resources/engine
mkdirSync(engineResDir, { recursive: true });
cpSync(bundleSrcDir, engineResDir, { recursive: true, force: true });

const binSizeMb = (statSync(sidecarDest).size / (1024 * 1024)).toFixed(2);
console.log(`Prepared Tauri sidecar: ${sidecarDest} (${binSizeMb} MiB)`);
console.log(`Prepared engine resources: ${engineResDir}`);
