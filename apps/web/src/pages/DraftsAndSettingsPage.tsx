import { useEffect, useState } from 'react';
import { memoApi, newOpId } from '../lib/api';
import type { AppSettings, EngineStatus, NodeItem } from '../lib/types';
import { MarkdownMath } from '../components/MarkdownMath';

interface DraftsAndSettingsPageProps {
  engineStatus: EngineStatus | null;
  onDataChanged: () => void;
  onToast: (msg: string) => void;
}

export function DraftsAndSettingsPage({
  engineStatus,
  onDataChanged,
  onToast,
}: DraftsAndSettingsPageProps) {
  const [tab, setTab] = useState<'drafts' | 'leech' | 'settings'>('drafts');
  const [drafts, setDrafts] = useState<NodeItem[]>([]);
  const [leeches, setLeeches] = useState<NodeItem[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);

  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editFront, setEditFront] = useState('');
  const [editBack, setEditBack] = useState('');
  const [editPriority, setEditPriority] = useState(75);
  const [busy, setBusy] = useState(false);
  const [lastBackupMsg, setLastBackupMsg] = useState<string | null>(null);

  async function loadAll() {
    try {
      const [dRes, lRes, sRes] = await Promise.all([
        memoApi.listDrafts(),
        memoApi.listNodes({ leechOnly: true, status: 'active' }),
        memoApi.getSettings(),
      ]);
      setDrafts(dRes.drafts);
      setLeeches(lRes.nodes);
      setSettings(sRes);
      if (dRes.drafts.length > 0 && (!activeDraftId || !dRes.drafts.some((d) => d.id === activeDraftId))) {
        selectDraft(dRes.drafts[0]!);
      } else if (dRes.drafts.length === 0) {
        setActiveDraftId(null);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  function selectDraft(d: NodeItem) {
    setActiveDraftId(d.id);
    setEditTitle(d.title);
    setEditFront(d.content_md);
    setEditBack(d.answer_md);
    setEditPriority(d.priority);
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleApproveDraft() {
    if (!activeDraftId || busy) return;
    setBusy(true);
    try {
      await memoApi.approveDraft(newOpId('appr'), activeDraftId, {
        title: editTitle.trim(),
        contentMd: editFront,
        answerMd: editBack,
        priority: editPriority,
      });
      onToast('已采纳入库，正式进入 FSRS 复习队列');
      await loadAll();
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDiscardDraft() {
    if (!activeDraftId || busy) return;
    setBusy(true);
    try {
      await memoApi.discardDraft(newOpId('disc'), activeDraftId);
      onToast('已丢弃该草稿卡');
      await loadAll();
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSettings() {
    if (!settings || busy) return;
    setBusy(true);
    try {
      await memoApi.updateSettings(newOpId('set'), settings);
      onToast('学习规则已更新（仅作用于后续事件）');
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleBackup() {
    setBusy(true);
    try {
      const res = await memoApi.pickAndCreateBackup();
      if (res.cancelled) return;
      const msg = res.complete
        ? `完整备份成功：数据库 ${Math.round((res.dbSizeBytes ?? 0) / 1024)} KB 与 ${res.blobs?.length ?? 0} 个附件均校验一致`
        : `警告：备份不完整，缺失 ${res.missingBlobs?.length ?? 0} 个附件`;
      setLastBackupMsg(msg);
      onToast(msg);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setLastBackupMsg(`备份失败：${m}`);
      onToast(m);
    } finally {
      setBusy(false);
    }
  }

  async function handleRestore() {
    setBusy(true);
    try {
      const res = await memoApi.pickAndRestoreBackup();
      if (res.cancelled) return;
      const msg = `空目录安全恢复通过：已校验并恢复 ${res.restoredBlobs ?? 0} 个附件至 ${res.targetDataDir ?? ''}（${res.elapsedMs ?? 0} ms）`;
      setLastBackupMsg(msg);
      onToast(msg);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setLastBackupMsg(`恢复拒绝：${m}`);
      onToast(m);
    } finally {
      setBusy(false);
    }
  }

  async function handleExportJson() {
    try {
      const bundle = await memoApi.exportBundle();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = window.document.createElement('a');
      a.href = url;
      a.download = `memoflow-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onToast('已导出可读 JSON 数据包');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  const activeDraft = drafts.find((d) => d.id === activeDraftId) ?? null;

  return (
    <div className="space-y-7">
      {/* Page Masthead + Connected Segmented Switch */}
      <div className="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-[var(--line-hairline)]">
        <div className="space-y-1">
          <h1 className="type-page-title">待审与系统设置</h1>
          <p className="type-sm text-[var(--ink-secondary)]">
            核对候选卡片、处理高频遗忘顽固卡，并管理本机一致备份与学习预算。
          </p>
        </div>

        <div className="mf-segmented" role="tablist" aria-label="切换管理视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'drafts'}
            onClick={() => setTab('drafts')}
            className="mf-segmented-item tabular"
          >
            候选卡待审 ({drafts.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'leech'}
            onClick={() => setTab('leech')}
            className="mf-segmented-item tabular"
          >
            顽固卡 ({leeches.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'settings'}
            onClick={() => setTab('settings')}
            className="mf-segmented-item"
          >
            备份与规则
          </button>
        </div>
      </div>

      {tab === 'drafts' && (
        <div className="grid grid-cols-1 lg:grid-cols-[280px_1fr] gap-8 items-start">
          <div className="lg:border-r lg:border-[var(--line-hairline)] lg:pr-6 space-y-2">
            <h2 className="type-heading">待核对列表</h2>
            {drafts.length === 0 ? (
              <p className="type-sm text-[var(--ink-secondary)] py-4">待审区为空，所有候选卡均已处理。</p>
            ) : (
              <div className="space-y-1">
                {drafts.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => selectDraft(d)}
                    className={`mf-btn w-full text-left pl-3 pr-2 py-2.5 rounded-r-md border-l-2 cursor-pointer ${
                      d.id === activeDraftId
                        ? 'border-l-[var(--accent)] bg-[var(--accent-tint)]'
                        : 'border-l-transparent hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <div className="type-body font-medium text-[var(--ink-primary)] truncate">{d.title}</div>
                    {d.ai_audit_note && (
                      <div className="type-sm text-[var(--ink-secondary)] line-clamp-2 mt-0.5">
                        {d.ai_audit_note}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="min-w-0 space-y-5">
            {!activeDraft ? (
              <p className="type-body text-[var(--ink-secondary)] py-6">
                从左侧选择一张候选卡核对来源与正反面，确认后才正式进入 FSRS 队列。
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[var(--line-hairline)]">
                  <div className="type-sm text-[var(--ink-secondary)]">
                    拟卡理由：{activeDraft.ai_audit_note || '错题反溯或手工草稿'}
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDiscardDraft()}
                      className="mf-btn type-sm text-[var(--danger-ink)] hover:underline underline-offset-4 cursor-pointer"
                    >
                      丢弃草稿
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleApproveDraft()}
                      className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
                    >
                      确认采纳入库
                    </button>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                    <input
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="sm:col-span-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 type-body text-[var(--ink-primary)]"
                    />
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={editPriority}
                      onChange={(e) => setEditPriority(Number(e.target.value) || 75)}
                      className="rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 type-sm tabular text-[var(--ink-primary)]"
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="type-sm font-medium text-[var(--ink-secondary)]">正面问题</label>
                      <textarea
                        rows={4}
                        value={editFront}
                        onChange={(e) => setEditFront(e.target.value)}
                        className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2.5 type-sm font-code text-[var(--ink-primary)]"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <span className="type-sm font-medium text-[var(--ink-secondary)]">实时渲染预览</span>
                      <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--line-hairline)] p-3.5 min-h-28">
                        <MarkdownMath content={editFront} />
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="type-sm font-medium text-[var(--ink-secondary)]">背面答案</label>
                      <textarea
                        rows={4}
                        value={editBack}
                        onChange={(e) => setEditBack(e.target.value)}
                        className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2.5 type-sm font-code text-[var(--ink-primary)]"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <span className="type-sm font-medium text-[var(--ink-secondary)]">答案预览</span>
                      <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--line-hairline)] p-3.5 min-h-28">
                        <MarkdownMath content={editBack} />
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'leech' && (
        <section className="space-y-3">
          <h2 className="type-heading">顽固错卡列表</h2>
          <p className="type-sm text-[var(--ink-secondary)]">
            遗忘次数达到 4 次，或复习满 5 次且 FSRS 难度达到 8.5 以上的卡片会出现在此处。建议暂停后拆分为更小的原子问题。
          </p>
          {leeches.length === 0 ? (
            <p className="type-body text-[var(--ink-secondary)] py-6 border-t border-[var(--line-hairline)]">
              目前没有触发顽固卡阈值的卡片，记忆负担处于健康区间。
            </p>
          ) : (
            <div className="divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)]">
              {leeches.map((l) => (
                <div key={l.id} className="py-3.5 flex items-center justify-between gap-4">
                  <div>
                    <div className="type-body font-medium text-[var(--ink-primary)]">{l.title}</div>
                    <div className="type-sm text-[var(--ink-secondary)] tabular">
                      遗忘 {l.lapses} 次 · 已复习 {l.reps} 次 · 优先级 {l.priority}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await memoApi.updateNode(newOpId('susp'), l.id, { status: 'suspended' });
                      onToast('已暂停该顽固卡，历史记录保留');
                      await loadAll();
                      onDataChanged();
                    }}
                    className="mf-btn type-sm font-medium text-[var(--accent-ink)] hover:underline cursor-pointer"
                  >
                    暂停此卡
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {tab === 'settings' && (
        <div className="divide-y divide-[var(--line-hairline)] max-w-3xl">
          {/* Consistent Backup & Restore */}
          <section className="pb-7 space-y-4">
            <h2 className="type-heading">完整备份与空目录安全恢复</h2>
            <p className="type-body text-[var(--ink-secondary)]">
              备份包含 SQLite 一致快照与全部引用的 PDF、公式裁图并校验 SHA-256。恢复仅允许指向空目录，绝不覆盖当前工作库。
            </p>
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBackup()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                创建一致备份
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRestore()}
                className="mf-btn type-sm font-medium text-[var(--ink-primary)] hover:text-[var(--accent-ink)] hover:underline underline-offset-4 cursor-pointer"
              >
                校验并恢复到空目录
              </button>
              <button
                type="button"
                onClick={() => void handleExportJson()}
                className="mf-btn type-sm text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-4 cursor-pointer"
              >
                导出可读 JSON
              </button>
            </div>
            {lastBackupMsg && (
              <p className="type-sm text-[var(--accent-ink)] tabular">{lastBackupMsg}</p>
            )}
          </section>

          {/* Local Learning Rules */}
          {settings && (
            <section className="py-7 space-y-5">
              <div className="space-y-1">
                <h2 className="type-heading">本机学习预算与学习日</h2>
                <p className="type-sm text-[var(--ink-secondary)]">修改仅影响后续新生成的队列与事件，不改写历史打卡记录。</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 type-sm">
                <label className="space-y-1.5">
                  <span className="text-[var(--ink-secondary)]">每日闪卡预算</span>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    value={settings.dailyBudget.item}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        dailyBudget: { ...settings.dailyBudget, item: Number(e.target.value) || 0 },
                      })
                    }
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[var(--ink-secondary)]">每日概念切片预算</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={settings.dailyBudget.topic}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        dailyBudget: { ...settings.dailyBudget, topic: Number(e.target.value) || 0 },
                      })
                    }
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[var(--ink-secondary)]">每日实践习题预算</span>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    value={settings.dailyBudget.exercise}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        dailyBudget: { ...settings.dailyBudget, exercise: Number(e.target.value) || 0 },
                      })
                    }
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[var(--ink-secondary)]">学习日时区 (IANA)</span>
                  <input
                    value={settings.studyTz}
                    onChange={(e) => setSettings({ ...settings, studyTz: e.target.value })}
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[var(--ink-secondary)]">凌晨切分小时</span>
                  <input
                    type="number"
                    min={0}
                    max={12}
                    value={settings.cutoffHour}
                    onChange={(e) => setSettings({ ...settings, cutoffHour: Number(e.target.value) || 0 })}
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[var(--ink-secondary)]">每日打卡保底分数</span>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={settings.dailyStreakTarget}
                    onChange={(e) => setSettings({ ...settings, dailyStreakTarget: Number(e.target.value) || 10 })}
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
              </div>
              <div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveSettings()}
                  className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
                >
                  保存学习规则
                </button>
              </div>
            </section>
          )}

          {/* Runtime & Optional Modules Status */}
          <section className="pt-7 space-y-3">
            <h2 className="type-heading">运行环境与可选模块</h2>
            <dl className="divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)] type-sm">
              <div className="py-3 flex justify-between gap-4">
                <dt className="text-[var(--ink-secondary)]">本机单写者引擎</dt>
                <dd className="text-[var(--ink-primary)] tabular">
                  {engineStatus
                    ? `SQLite ${engineStatus.sqliteVersion} · ${engineStatus.searchBackend}`
                    : '未连接'}
                </dd>
              </div>
              <div className="py-3 flex justify-between gap-4">
                <dt className="text-[var(--ink-secondary)]">Antigravity 伴读联动（可选）</dt>
                <dd className="text-[var(--ink-secondary)]">未启用，本机离线阅读与保存锚点不受影响</dd>
              </div>
              <div className="py-3 flex justify-between gap-4">
                <dt className="text-[var(--ink-secondary)]">自部署 VPS 同步（可选）</dt>
                <dd className="text-[var(--ink-secondary)]">未启用（Phase 3 接入）</dd>
              </div>
            </dl>
          </section>
        </div>
      )}
    </div>
  );
}
