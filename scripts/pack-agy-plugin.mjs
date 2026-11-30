import { copyFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, '..', 'apps', 'agy-plugin');
const outDir = resolve(pluginRoot, 'dist-plugin');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(resolve(outDir, 'dist'), { recursive: true });
mkdirSync(resolve(outDir, 'assets'), { recursive: true });
mkdirSync(resolve(outDir, 'skills'), { recursive: true });

copyFileSync(resolve(pluginRoot, 'plugin.json'), resolve(outDir, 'plugin.json'));
copyFileSync(resolve(pluginRoot, 'mcp_config.json'), resolve(outDir, 'mcp_config.json'));
copyFileSync(resolve(pluginRoot, 'assets', 'logo.svg'), resolve(outDir, 'assets', 'logo.svg'));
cpSync(resolve(pluginRoot, 'skills'), resolve(outDir, 'skills'), { recursive: true });
copyFileSync(resolve(pluginRoot, 'dist', 'mcp-server.js'), resolve(outDir, 'dist', 'mcp-server.js'));
copyFileSync(resolve(pluginRoot, 'dist', 'panel.html'), resolve(outDir, 'dist', 'panel.html'));

console.log(`Packed clean Antigravity plugin artifact directory at ${outDir}`);
