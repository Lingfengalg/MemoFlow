import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { MEMOFLOW_ENGINE_VERSION } from '@memoflow/core';

interface DiscoveryInfo {
  instanceId: string;
  protocolVersion: string;
  port: number;
}

interface TokenInfo {
  instanceId: string;
  token: string;
}

const APP_PANEL_URI = 'ui://memoflow/panel.html';

function resolveDataDir(): string {
  if (process.env.MEMOFLOW_DATA_DIR?.trim()) {
    return resolve(process.env.MEMOFLOW_DATA_DIR.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return resolve(localAppData, 'MemoFlow');
  }
  return resolve(homedir(), '.memoflow');
}

function loadEngineCreds(): { baseUrl: string; token: string; instanceId: string } {
  const dataDir = resolveDataDir();
  const discPath = join(dataDir, 'engine.discovery.json');
  const tokPath = join(dataDir, 'engine.token');
  if (!existsSync(discPath) || !existsSync(tokPath)) {
    throw new Error('MemoFlow 本机引擎未运行。请先启动 MemoFlow 桌面应用，或在本机离线继续学习。');
  }
  const disc = JSON.parse(readFileSync(discPath, 'utf8')) as DiscoveryInfo;
  const tok = JSON.parse(readFileSync(tokPath, 'utf8')) as TokenInfo;
  if (disc.instanceId !== tok.instanceId) {
    throw new Error('MemoFlow 引擎发现记录与凭据实例不匹配，请稍后重试。');
  }
  return {
    baseUrl: `http://127.0.0.1:${disc.port}`,
    token: tok.token,
    instanceId: disc.instanceId,
  };
}

async function callEngineJson<T>(
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<T> {
  const creds = loadEngineCreds();
  const res = await fetch(`${creds.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${creds.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Engine HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}

async function fetchEngineBlobBase64(sha256: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const creds = loadEngineCreds();
  const res = await fetch(`${creds.baseUrl}/api/blobs/${sha256}`, {
    headers: { Authorization: `Bearer ${creds.token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const bytes = await res.bytes();
  // Keep inline MCP image payload safely below Antigravity's 1 MiB trajectory step cap
  if (bytes.byteLength > 650 * 1024) {
    return null;
  }
  return Buffer.from(bytes).toString('base64');
}

function loadPanelHtml(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const panelPath = resolve(here, 'panel.html');
  if (existsSync(panelPath)) {
    return readFileSync(panelPath, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px;background:#0f172a;color:#e2e8f0"><h3>MemoFlow Side Panel</h3><p>panel.html not built yet. Run npm --workspace @memoflow/agy-plugin run build.</p></body></html>`;
}

const server = new McpServer({
  name: 'memoflow',
  version: MEMOFLOW_ENGINE_VERSION,
});

// Register optional MCP App UI resource (single-file HTML, zero embedded tokens)
server.registerResource(
  'memoflow-panel',
  APP_PANEL_URI,
  {
    title: 'MemoFlow 学习伴读面板',
    description: 'View shared companion anchor, today three-track progress, Draft Tray count, and Luogu heatmap.',
    mimeType: 'text/html;profile=mcp-app',
  },
  async () => ({
    contents: [
      {
        uri: APP_PANEL_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: loadPanelHtml(),
      },
    ],
  }),
);

// 1. Read-only connectivity probe
server.registerTool(
  'memoflow_get_status',
  {
    title: 'Get MemoFlow engine status',
    description: 'Verify authenticated loopback connectivity to the local MemoFlow engine.',
  },
  async () => {
    try {
      const status = await callEngineJson<unknown>('GET', '/api/status');
      return { content: [{ type: 'text', text: JSON.stringify({ available: true, status }, null, 2) }] };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ available: false, error: err instanceof Error ? err.message : String(err) }, null, 2),
          },
        ],
      };
    }
  },
);

// 2. Active Companion Anchor (Section 7.2: returns text + standard MCP PNG image block, never leaks raw host paths!)
server.registerTool(
  'memoflow_get_active_anchor',
  {
    title: 'Get active shared reading anchor',
    description:
      'Retrieve the reading selection or cropped formula anchor that the user explicitly authorized for companion reading in MemoFlow. Returns source metadata, text, and a PNG image block if available (never discloses raw host filesystem paths).',
  },
  async () => {
    try {
      const data = await callEngineJson<{
        anchor: {
          id: string;
          document_id: string;
          document_title: string;
          file_ext: string;
          page_number: number | null;
          selected_text: string;
          surrounding_text: string;
          crop_blob_sha256: string | null;
          user_question: string;
          created_at: number;
        } | null;
      }>('GET', '/api/anchors/active');

      if (!data.anchor) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  hasActiveAnchor: false,
                  message: '当前没有已授权的伴读锚点。请在 MemoFlow 阅读器中划选文本或按 Alt+B 框选公式后按 Alt+Q 授权共享。',
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const a = data.anchor;
      let imageBase64: string | null = null;
      let imageStatus = 'none';
      if (a.crop_blob_sha256) {
        imageBase64 = await fetchEngineBlobBase64(a.crop_blob_sha256);
        imageStatus = imageBase64 ? 'attached_png' : 'omitted_or_oversize';
      }

      const summary = {
        hasActiveAnchor: true,
        anchorId: a.id,
        documentId: a.document_id,
        documentTitle: a.document_title,
        fileExt: a.file_ext,
        pageNumber: a.page_number,
        selectedText: a.selected_text,
        surroundingText: a.surrounding_text.slice(0, 1200),
        userQuestion: a.user_question,
        imageStatus,
      };

      const content: Array<
        { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text: JSON.stringify(summary, null, 2) }];

      if (imageBase64) {
        content.push({
          type: 'image',
          data: imageBase64,
          mimeType: 'image/png',
        });
      }

      return { content };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 3. Propose 1-3 Candidate Cards into Draft Tray ONLY (never active queue!)
server.registerTool(
  'memoflow_propose_cards',
  {
    title: 'Propose 1-3 candidate flashcards into Draft Tray',
    description:
      'Submit 1 to 3 atomic candidate flashcards into MemoFlow Draft Tray (status=draft ONLY). Cards never enter the active FSRS queue until reviewed and approved by the learner.',
    inputSchema: {
      opId: z.string().min(4).describe('Stable idempotency key for this proposal batch'),
      trackId: z.string().min(1).describe('Target track ID'),
      chapterId: z.string().nullable().optional().describe('Optional target chapter ID'),
      originAnchorId: z.string().nullable().optional().describe('Optional source reading anchor ID'),
      parentNodeId: z.string().nullable().optional().describe('Optional parent Topic or Exercise ID'),
      cards: z
        .array(
          z.object({
            title: z.string().min(1).max(120),
            contentMd: z.string().min(1).max(2000),
            answerMd: z.string().min(1).max(2000),
            cardSubtype: z.enum(['qa', 'cloze', 'code_debug']).default('qa'),
            rationale: z.string().min(1).max(400).describe('Minimum Information Principle rationale'),
            priority: z.number().int().min(0).max(100).optional(),
          }),
        )
        .min(1)
        .max(3),
    },
  },
  async (args) => {
    try {
      const created: Array<{ id: string; title: string; status: string; replayed: boolean }> = [];
      for (let i = 0; i < args.cards.length; i++) {
        const card = args.cards[i]!;
        const res = await callEngineJson<{ replayed: boolean; result: { id: string; title: string; status: string } }>(
          'POST',
          '/api/nodes',
          {
            opId: `${args.opId}::${i}`,
            type: 'item',
            trackId: args.trackId,
            chapterId: args.chapterId ?? null,
            parentId: args.parentNodeId ?? null,
            originAnchorId: args.originAnchorId ?? null,
            title: card.title,
            contentMd: card.contentMd,
            answerMd: card.answerMd,
            cardSubtype: card.cardSubtype,
            priority: card.priority,
            asDraft: true, // Strictly enforced: model can ONLY create draft cards
            aiAuditNote: card.rationale,
          },
        );
        created.push({
          id: res.result.id,
          title: res.result.title,
          status: res.result.status,
          replayed: res.replayed,
        });
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                proposedCount: created.length,
                status: 'draft',
                message: '候选卡已写入 MemoFlow 待审区（Draft Tray），需用户在桌面端审核确认后才会进入 FSRS 队列。',
                cards: created,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 4. List Tracks & Chapter Progress (read-only)
server.registerTool(
  'memoflow_list_tracks',
  {
    title: 'List MemoFlow tracks and chapters',
    description: 'Read-only listing of study tracks, chapter progress, and locked/active exercise counts.',
    inputSchema: {
      trackId: z.string().optional().describe('Optional track ID to also include its chapter tree'),
    },
  },
  async ({ trackId }) => {
    try {
      const { tracks } = await callEngineJson<{ tracks: unknown[] }>('GET', '/api/tracks');
      const chapters = trackId
        ? (await callEngineJson<{ chapters: unknown[] }>('GET', `/api/chapters?trackId=${encodeURIComponent(trackId)}`))
            .chapters
        : undefined;
      return {
        content: [{ type: 'text', text: JSON.stringify({ tracks, chapters }, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 5. Search Nodes (FTS5 trigram + short-word fallback)
server.registerTool(
  'memoflow_search_nodes',
  {
    title: 'Search MemoFlow knowledge nodes',
    description: 'Search existing Topics, Exercises, and Items using FTS5 trigram and Chinese short-word fallback.',
    inputSchema: {
      query: z.string().min(1),
      trackId: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
  },
  async ({ query, trackId, limit }) => {
    try {
      const params = new URLSearchParams({ q: query });
      if (trackId) params.set('trackId', trackId);
      if (limit) params.set('limit', String(limit));
      const res = await callEngineJson<unknown>('GET', `/api/search?${params.toString()}`);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 6. Get Dashboard Summary (today queue + heatmap + streaks)
server.registerTool(
  'memoflow_get_dashboard',
  {
    title: 'Get MemoFlow daily dashboard and heatmap summary',
    description: 'Read today three-track queue stats, Draft Tray count, Leech count, and Luogu heatmap streak.',
    inputSchema: {
      trackId: z.string().optional(),
      days: z.number().int().min(7).max(90).optional(),
    },
  },
  async ({ trackId, days }) => {
    try {
      const qParams = new URLSearchParams({ mode: 'mixed' });
      if (trackId) qParams.set('trackId', trackId);
      const hParams = new URLSearchParams({ days: String(days ?? 30) });
      if (trackId) hParams.set('trackId', trackId);

      const [queue, heatmap] = await Promise.all([
        callEngineJson<{
          studyDayKey: string;
          stats: unknown;
          draftsCount: number;
          leechCount: number;
          queue: unknown[];
        }>('GET', `/api/queue/today?${qParams.toString()}`),
        callEngineJson<unknown>('GET', `/api/heatmap?${hParams.toString()}`),
      ]);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                studyDayKey: queue.studyDayKey,
                queueCount: queue.queue.length,
                stats: queue.stats,
                draftsCount: queue.draftsCount,
                leechCount: queue.leechCount,
                heatmap,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 7. Audit Cards (read-only Leech & recent Items inspection)
server.registerTool(
  'memoflow_audit_cards',
  {
    title: 'Audit stubborn leech or recent flashcards',
    description:
      'Read-only inspection of high-lapse Leech cards or recent active flashcards so Gemini can diagnose Minimum Information Principle issues and suggest splits.',
    inputSchema: {
      trackId: z.string().optional(),
      leechOnly: z.boolean().default(true),
      limit: z.number().int().min(1).max(30).default(15),
    },
  },
  async ({ trackId, leechOnly, limit }) => {
    try {
      const params = new URLSearchParams({ type: 'item', status: 'active', limit: String(limit) });
      if (trackId) params.set('trackId', trackId);
      if (leechOnly) params.set('leechOnly', 'true');
      const res = await callEngineJson<{ nodes: unknown[] }>('GET', `/api/nodes?${params.toString()}`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: res.nodes.length, cards: res.nodes }, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 8. Preview Gentle Postpone (read-only preview, never applies directly)
server.registerTool(
  'memoflow_preview_postpone',
  {
    title: 'Preview gentle backlog postpone plan',
    description:
      'Generate a read-only preview of low-priority overdue items eligible for gentle postpone. Never mutates the queue directly; the learner confirms in MemoFlow desktop.',
  },
  async () => {
    try {
      const preview = await callEngineJson<unknown>('POST', '/api/queue/postpone-preview', {});
      return { content: [{ type: 'text', text: JSON.stringify(preview, null, 2) }] };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

// 9. Optional Side-Pane / Global MCP App Entrypoint (Section 7.1 & 7.2: accepts empty args {}, no embedded tokens!)
server.registerTool(
  'memoflow_open_panel',
  {
    title: 'MemoFlow 伴读面板',
    description: 'Open MemoFlow interactive companion panel showing shared anchor, today queue, drafts count, and Luogu heatmap.',
    _meta: {
      ui: { resourceUri: APP_PANEL_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'MemoFlow 伴读' },
          { type: 'global', title: 'MemoFlow' },
        ],
      },
    },
  },
  async () => {
    try {
      const [status, anchorRes, queue, heatmap] = await Promise.all([
        callEngineJson<unknown>('GET', '/api/status'),
        callEngineJson<{ anchor: Record<string, unknown> | null }>('GET', '/api/anchors/active'),
        callEngineJson<{ studyDayKey: string; stats: unknown; draftsCount: number; leechCount: number; queue: unknown[] }>(
          'GET',
          '/api/queue/today?mode=mixed',
        ),
        callEngineJson<unknown>('GET', '/api/heatmap?days=84'),
      ]);

      let cropDataUrl: string | null = null;
      const cropSha = anchorRes.anchor?.crop_blob_sha256;
      if (typeof cropSha === 'string') {
        const b64 = await fetchEngineBlobBase64(cropSha);
        if (b64) cropDataUrl = `data:image/png;base64,${b64}`;
      }

      const structured = {
        available: true,
        status,
        activeAnchor: anchorRes.anchor,
        cropDataUrl,
        queueSummary: {
          studyDayKey: queue.studyDayKey,
          queueLength: queue.queue.length,
          stats: queue.stats,
          draftsCount: queue.draftsCount,
          leechCount: queue.leechCount,
        },
        heatmap,
      };
      return {
        content: [
          {
            type: 'text',
            text: `MemoFlow 面板已刷新（今日队列 ${queue.queue.length} 项，待审卡 ${queue.draftsCount} 张）。`,
          },
        ],
        structuredContent: structured,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: `MemoFlow 本机引擎不可用：${msg}` }],
        structuredContent: { available: false, error: msg },
      };
    }
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

void main();
