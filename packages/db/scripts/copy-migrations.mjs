import { cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '..', 'src', 'migrations');
const distDir = resolve(here, '..', 'dist', 'migrations');

mkdirSync(distDir, { recursive: true });
cpSync(srcDir, distDir, { recursive: true });
