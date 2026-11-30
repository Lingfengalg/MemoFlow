import { renameSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, '..');
const distDir = resolve(pluginRoot, 'dist');

// 1. Bundle standalone MCP server JS (no workspace node_modules resolution needed when installed!)
await esbuild({
  entryPoints: [resolve(pluginRoot, 'src', 'mcp-server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: resolve(distDir, 'mcp-server.js'),
  banner: {
    js: `import { createRequire as __mfPluginReq } from 'node:module'; const require = __mfPluginReq(import.meta.url);`,
  },
  external: ['node:*'],
});

// 2. Build single-file MCP App panel HTML (zero external script/style links -> passes default-src 'none' CSP)
await viteBuild({ configFile: resolve(pluginRoot, 'panel', 'vite.config.ts') });
const builtIndex = resolve(distDir, 'index.html');
const targetPanel = resolve(distDir, 'panel.html');
if (existsSync(builtIndex)) {
  renameSync(builtIndex, targetPanel);
}

console.log(`Built standalone Antigravity plugin artifacts in ${distDir}`);
