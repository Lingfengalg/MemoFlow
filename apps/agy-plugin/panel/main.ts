import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface PanelData {
  available: boolean;
  error?: string;
  activeAnchor?: {
    id: string;
    document_title?: string;
    page_number?: number | null;
    selected_text?: string;
    user_question?: string;
  } | null;
  cropDataUrl?: string | null;
  queueSummary?: {
    studyDayKey: string;
    queueLength: number;
    draftsCount: number;
    leechCount: number;
    stats: {
      item: { dueNowUnprocessed: number; processedToday: number; budgetTotal: number };
      topic: { dueNowUnprocessed: number; processedToday: number; budgetTotal: number };
      exercise: { dueNowUnprocessed: number; processedToday: number; budgetTotal: number };
    };
  };
  heatmap?: {
    todayScoreGlobal: number;
    dailyTarget: number;
    currentStreakGlobal: number;
    days: Array<{ studyDayKey: string; score: number; level: number }>;
  };
}

const root = document.getElementById('app')!;
const app = new App({ name: 'MemoFlow Panel', version: '0.1.0' }, {});

let latestData: PanelData | null = null;
let canSendMessage = false;

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function render(data: PanelData) {
  latestData = data;
  if (!data.available) {
    root.innerHTML = `
      <div class="card">
        <div class="title">MemoFlow 本机引擎未连接</div>
        <p class="muted">${escapeHtml(data.error ?? '请先打开 MemoFlow 桌面应用。')}</p>
        <button class="btn" id="btn-refresh">重新检测</button>
      </div>
    `;
    document.getElementById('btn-refresh')?.addEventListener('click', () => void refreshPanel());
    return;
  }

  const anc = data.activeAnchor;
  const qs = data.queueSummary;
  const hm = data.heatmap;

  let hmHtml = '';
  if (hm && hm.days.length > 0) {
    const cols: string[] = [];
    for (let i = 0; i < hm.days.length; i += 7) {
      const slice = hm.days.slice(i, i + 7);
      const cells = slice
        .map(
          (d) =>
            `<span class="hm-cell lv${d.level}" title="${escapeHtml(d.studyDayKey)}: ${d.score} 分"></span>`,
        )
        .join('');
      cols.push(`<div class="hm-col">${cells}</div>`);
    }
    hmHtml = `<div class="hm-grid">${cols.join('')}</div>`;
  }

  root.innerHTML = `
    <div class="card">
      <div class="row">
        <span class="title">MemoFlow 伴读面板</span>
        <button class="btn" id="btn-refresh">刷新</button>
      </div>
      ${
        hm
          ? `<div class="row" style="margin-top:8px">
               <span class="muted">连续打卡 <strong style="color:#40c463">${hm.currentStreakGlobal} 天</strong></span>
               <span class="badge">${hm.todayScoreGlobal} / ${hm.dailyTarget} 分</span>
             </div>${hmHtml}`
          : ''
      }
    </div>

    <div class="card">
      <div class="row">
        <span class="title">当前授权伴读锚点</span>
        ${anc?.page_number ? `<span class="badge">P.${anc.page_number}</span>` : ''}
      </div>
      ${
        anc
          ? `<div class="muted" style="margin-top:6px">${escapeHtml(anc.document_title ?? '')}</div>
             ${anc.selected_text ? `<p style="margin:6px 0;font-size:12px">${escapeHtml(anc.selected_text.slice(0, 300))}</p>` : ''}
             ${anc.user_question ? `<div class="muted">问题：${escapeHtml(anc.user_question)}</div>` : ''}
             ${data.cropDataUrl ? `<img class="crop" src="${data.cropDataUrl}" alt="公式裁图" />` : ''}
             <div class="actions">
               ${canSendMessage ? `<button class="btn btn-primary" id="btn-ask">一键请 Gemini 讲解此锚点</button>` : ''}
               <button class="btn" id="btn-copy">复制提问上下文</button>
             </div>`
          : `<p class="muted" style="margin-top:6px">尚未授权伴读锚点。在 MemoFlow 桌面阅读器按 Alt+Q 授权后，点“刷新”即可在此一键提问。</p>`
      }
    </div>

    ${
      qs
        ? `<div class="card">
             <div class="row">
               <span class="title">今日三轨进度 (${escapeHtml(qs.studyDayKey)})</span>
               <span class="badge">队列 ${qs.queueLength}</span>
             </div>
             <div class="muted" style="margin-top:6px;font-family:monospace">
               闪卡 ${qs.stats.item.processedToday}/${qs.stats.item.budgetTotal} ·
               阅读 ${qs.stats.topic.processedToday}/${qs.stats.topic.budgetTotal} ·
               习题 ${qs.stats.exercise.processedToday}/${qs.stats.exercise.budgetTotal}
             </div>
             <div class="muted" style="margin-top:4px">
               候选卡待审区：<strong>${qs.draftsCount}</strong> 张 · 顽固卡 Leech：<strong>${qs.leechCount}</strong> 张
             </div>
             <div class="actions">
               ${canSendMessage && qs.leechCount > 0 ? `<button class="btn" id="btn-audit">让 Gemini 体检顽固卡</button>` : ''}
             </div>
           </div>`
        : ''
    }
  `;

  document.getElementById('btn-refresh')?.addEventListener('click', () => void refreshPanel());
  document.getElementById('btn-copy')?.addEventListener('click', () => {
    if (!anc) return;
    const prompt = `请调用 memoflow_get_active_anchor 读取我刚刚在《${anc.document_title ?? '文档'}》${anc.page_number ? `第 ${anc.page_number} 页` : ''}授权的伴读锚点，帮我讲透核心推导与易错前提。${anc.user_question ? `\n我的具体问题：${anc.user_question}` : ''}`;
    void navigator.clipboard?.writeText(prompt);
  });
  document.getElementById('btn-ask')?.addEventListener('click', () => {
    if (!anc) return;
    const text = `请调用 memoflow_get_active_anchor 讲解我刚刚在 MemoFlow 中授权的锚点（《${anc.document_title ?? '文档'}》${anc.page_number ? `第 ${anc.page_number} 页` : ''}）。${anc.user_question ? `我的疑问：${anc.user_question}` : ''}`;
    void app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
  });
  document.getElementById('btn-audit')?.addEventListener('click', () => {
    void app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: '请调用 memoflow_audit_cards 体检我当前的顽固错卡（Leech），按最小信息原则给出拆分方案并拟 1-3 张候选卡放进待审区。',
        },
      ],
    });
  });
}

async function refreshPanel() {
  try {
    const res = await app.callServerTool({ name: 'memoflow_open_panel', arguments: {} });
    if (res.structuredContent) {
      render(res.structuredContent as unknown as PanelData);
    }
  } catch (err) {
    render({ available: false, error: err instanceof Error ? err.message : String(err) });
  }
}

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    render(result.structuredContent as unknown as PanelData);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

void (async () => {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  const caps = app.getHostCapabilities();
  canSendMessage = Boolean(caps?.message);
  if (latestData) render(latestData);
})();
