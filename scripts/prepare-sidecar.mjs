import { copyFileSync, cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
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

// 1. Copy exact locked Node 24 x64 runtime binary with Tauri target triple suffix
const targetTriple = 'x86_64-pc-windows-msvc';
const sidecarDest = resolve(binariesDir, `memoflow-node-${targetTriple}.exe`);
mkdirSync(binariesDir, { recursive: true });
copyFileSync(process.execPath, sidecarDest);

// 2. Copy bundled engine.mjs + SQL migrations into Tauri resources/engine
mkdirSync(engineResDir, { recursive: true });
cpSync(bundleSrcDir, engineResDir, { recursive: true, force: true });

const binSizeMb = (statSync(sidecarDest).size / (1024 * 1024)).toFixed(2);
console.log(`Prepared Tauri sidecar: ${sidecarDest} (${binSizeMb} MiB)`);
console.log(`Prepared engine resources: ${engineResDir}`);
