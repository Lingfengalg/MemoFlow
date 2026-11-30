import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalEngine } from '../apps/server/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

/**
 * Phase 2 Automated MCP Protocol Probe (Section 7.2 release gate):
 * 1. Boots local engine with a PDF + authorized reading anchor containing a real PNG crop.
 * 2. Calls MCP `memoflow_get_active_anchor` -> verifies structured text + standard MCP `image` PNG block + NO leaked host absolute path.
 * 3. Calls MCP `memoflow_propose_cards` with 2 cards + duplicate retry -> verifies status='draft' ONLY and ZERO duplicate cards on retry!
 * 4. Verifies model tool list contains NO direct approve/rate mutation tool!
 * 5. Calls `memoflow_open_panel` + `resources/read ui://memoflow/panel.html` -> verifies MIME `text/html;profile=mcp-app` & no leaked Bearer token!
 */
const workDir = mkdtempSync(join(tmpdir(), 'memoflow-p2-mcp-'));
const engine = await startLocalEngine({ dataDir: workDir, idleExitMs: 0 });
const base = `http://127.0.0.1:${engine.port}`;
const auth = { Authorization: `Bearer ${engine.token}`, 'Content-Type': 'application/json' };

try {
  // Seed track, PDF, and authorized anchor with real PNG icon as unique formula crop
  const trk = (
    await fetch(`${base}/api/tracks`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ opId: 'p2_trk', name: '线性代数', slug: 'la' }),
    }).then((r) => r.json())
  ).result;

  const pdfBytes = readFileSync(resolve(repoRoot, 'tests', 'fixtures', 'sample-bookmarked-text.pdf'));
  const doc = (
    await fetch(`${base}/api/documents/upload`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        opId: 'p2_doc',
        trackId: trk.id,
        title: '线性代数讲义',
        fileExt: 'pdf',
        mimeType: 'application/pdf',
        bytesBase64: pdfBytes.toString('base64'),
        totalPages: 2,
      }),
    }).then((r) => r.json())
  ).result;

  const samplePng = readFileSync(resolve(repoRoot, 'apps', 'desktop', 'src-tauri', 'icons', '32x32.png'));
  const anc = (
    await fetch(`${base}/api/anchors`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        opId: 'p2_anc',
        documentId: doc.id,
        pageNumber: 2,
        selectedText: 'A square matrix A is invertible iff det(A) != 0 and rank(A) = n.',
        cropPngBase64: samplePng.toString('base64'),
        userQuestion: '非方阵为什么不能讨论常规可逆？',
        setActive: true,
      }),
    }).then((r) => r.json())
  ).result;

  // Launch bundled MCP server over stdio
  const mcp = spawn(process.execPath, [resolve(repoRoot, 'apps', 'agy-plugin', 'dist', 'mcp-server.js')], {
    env: { ...process.env, MEMOFLOW_DATA_DIR: workDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  mcp.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = nextId++;
      const t = setTimeout(() => rej(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        res(msg);
      });
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'phase2-verifier', version: '0.1.0' },
  });
  assert.equal(init.result.serverInfo.name, 'memoflow');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

  const toolsList = await rpc('tools/list');
  const toolNames = toolsList.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes('memoflow_get_active_anchor'));
  assert.ok(toolNames.includes('memoflow_propose_cards'));
  assert.ok(toolNames.includes('memoflow_open_panel'));
  // Ensure model CANNOT directly approve drafts or submit ratings!
  assert.equal(
    toolNames.some((n) => n.includes('approve') || n.includes('submit_review') || n.includes('_rate')),
    false,
  );

  // Test 1: get_active_anchor returns text + PNG image block, NO leaked host path or Bearer token
  const anchorResp = await rpc('tools/call', { name: 'memoflow_get_active_anchor', arguments: {} });
  const textBlock = anchorResp.result.content.find((c) => c.type === 'text');
  const imgBlock = anchorResp.result.content.find((c) => c.type === 'image');
  assert.ok(textBlock && imgBlock);
  assert.equal(imgBlock.mimeType, 'image/png');
  assert.equal(imgBlock.data, samplePng.toString('base64'));
  assert.equal(textBlock.text.includes(workDir), false, 'Must NEVER leak host absolute path to model');
  assert.equal(textBlock.text.includes(engine.token), false, 'Must NEVER leak engine token');

  // Test 2: propose_cards writes 2 drafts + idempotent retry creates 0 extra drafts!
  const proposeArgs = {
    opId: 'p2_prop_batch_1',
    trackId: trk.id,
    originAnchorId: anc.id,
    cards: [
      {
        title: '可逆矩阵的维数前提',
        contentMd: '矩阵 $A$ 存在常规逆矩阵 $A^{-1}$ 的首要形状前提是什么？',
        answerMd: '$A$ 必须是**方阵**（$n \\times n$），且 $\\det(A) \\neq 0$。',
        cardSubtype: 'qa',
        rationale: '强化线性代数定理前提条件检查',
      },
      {
        title: '满秩与可逆的等价关系',
        contentMd: '对 $n$ 阶方阵 $A$，$\\operatorname{rank}(A) = n$ 是否等价于 $A$ 可逆？',
        answerMd: '等价（$n$ 阶方阵满秩 $\\iff \\det(A) \\neq 0 \\iff A$ 可逆）。',
        cardSubtype: 'qa',
        rationale: '最小信息原则拆分独立等价命题',
      },
    ],
  };
  const prop1 = await rpc('tools/call', { name: 'memoflow_propose_cards', arguments: proposeArgs });
  const prop2 = await rpc('tools/call', { name: 'memoflow_propose_cards', arguments: proposeArgs });
  assert.equal(JSON.parse(prop1.result.content[0].text).proposedCount, 2);
  assert.equal(JSON.parse(prop2.result.content[0].text).cards[0].replayed, true);

  // Confirm DB has exactly 2 drafts and 0 active cards in review queue!
  const drafts = (await fetch(`${base}/api/drafts`, { headers: auth }).then((r) => r.json())).drafts;
  const queue = await fetch(`${base}/api/queue/today`, { headers: auth }).then((r) => r.json());
  assert.equal(drafts.length, 2);
  assert.equal(queue.queue.length, 0);

  // Test 3: Manual learner approves 1 draft -> exactly 1 active card enters queue
  await fetch(`${base}/api/drafts/${drafts[0].id}/approve`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ opId: 'p2_manual_approve' }),
  });
  const queueAfter = await fetch(`${base}/api/queue/today`, { headers: auth }).then((r) => r.json());
  assert.equal(queueAfter.queue.length, 1);
  assert.equal(queueAfter.draftsCount, 1);

  // Test 4: MCP App resource read + open_panel with empty {} args (entrypoint contract)
  const panelRes = await rpc('resources/read', { uri: 'ui://memoflow/panel.html' });
  const panelHtml = panelRes.result.contents[0].text;
  assert.equal(panelRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(panelHtml.includes('MemoFlow'));
  assert.equal(panelHtml.includes(engine.token), false, 'Panel HTML MUST NOT embed Bearer token');

  const openPanel = await rpc('tools/call', { name: 'memoflow_open_panel', arguments: {} });
  assert.equal(openPanel.result.structuredContent.available, true);
  assert.equal(openPanel.result.structuredContent.queueSummary.draftsCount, 1);

  mcp.kill();
  console.log('ALL PHASE 2 MCP PROTOCOL, IMAGE BLOCK, DRAFT IDEMPOTENCY & MCP APP CHECKS PASSED!');
} finally {
  await engine.close();
  rmSync(workDir, { recursive: true, force: true });
}
