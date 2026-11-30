import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Dev-only server-side bridge to a running local MemoFlow engine (when MEMOFLOW_DEV_DATA_DIR is set).
 * Keeps Bearer tokens strictly inside Node dev middleware — NEVER bundled or exposed in production builds!
 */
function memoFlowDevPreviewProxy(): Plugin {
  return {
    name: 'memoflow-dev-preview-proxy',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__dev_api', async (req, res, next) => {
        const devDir = process.env.MEMOFLOW_DEV_DATA_DIR;
        if (!devDir) return next();
        const discPath = join(devDir, 'engine.discovery.json');
        const tokPath = join(devDir, 'engine.token');
        if (!existsSync(discPath) || !existsSync(tokPath)) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: 'DEV_ENGINE_NOT_RUNNING' }));
          return;
        }
        try {
          const disc = JSON.parse(readFileSync(discPath, 'utf8')) as { port: number };
          const tok = JSON.parse(readFileSync(tokPath, 'utf8')) as { token: string };
          const targetUrl = `http://127.0.0.1:${disc.port}${req.url ?? ''}`;
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
          const upstream = await fetch(targetUrl, {
            method: req.method ?? 'GET',
            headers: {
              Authorization: `Bearer ${tok.token}`,
              ...(req.headers['content-type'] ? { 'Content-Type': String(req.headers['content-type']) } : {}),
            },
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
          });
          res.statusCode = upstream.status;
          const ct = upstream.headers.get('content-type');
          if (ct) res.setHeader('Content-Type', ct);
          const out = Buffer.from(await upstream.bytes());
          res.end(out);
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const isMobile = mode === 'mobile';
  return {
    base: isMobile ? './' : '/',
    plugins: [react(), tailwindcss(), memoFlowDevPreviewProxy()],
    clearScreen: false,
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
    },
    build: {
      target: 'es2022',
      outDir: isMobile ? 'dist-mobile' : 'dist',
      emptyOutDir: true,
    },
  };
});
