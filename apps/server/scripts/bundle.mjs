import { cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(here, '..');
const repoRoot = resolve(serverRoot, '..', '..');
const outDir = resolve(serverRoot, 'dist-bundle');

mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [resolve(serverRoot, 'src', 'cli.ts')],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: resolve(outDir, 'engine.mjs'),
  banner: {
    js: `import { createRequire as __memoflowCreateRequire } from 'node:module'; const require = __memoflowCreateRequire(import.meta.url);`,
  },
  external: ['node:*'],
  sourcemap: false,
  minify: false,
});

cpSync(
  resolve(repoRoot, 'packages', 'db', 'src', 'migrations'),
  resolve(outDir, 'migrations'),
  { recursive: true },
);

console.log(`Bundled MemoFlow engine to ${outDir}`);
