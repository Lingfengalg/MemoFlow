import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  Download,
  FolderArchive,
  HardDriveDownload,
  Inbox,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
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

  // Selected draft editor state
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editFront, setEditFront] = useState('');
  const [editBack, setEditBack] = useState('');
  const [editPriority, setEditPriority] = useState(75);
  const [busy, setBusy] = useState(false);

  // Backup/Restore last feedback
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
      onToast('学习设置已保存（仅影响后续事件）');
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
        ? `完整备份成功（DB ${Math.round((res.dbSizeBytes ?? 0) / 1024)} KB + ${res.blobs?.length ?? 0} 个附件全部校验一致）`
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
      const msg = `安全恢复演练通过：已校验并恢复 ${res.restoredBlobs ?? 0} 个附件至空目录 ${res.targetDataDir ?? ''} (${res.elapsedMs ?? 0}ms)`;
      setLastBackupMsg(msg);
      onToast(msg);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setLastBackupMsg(`恢复拒绝/失败：${m}`);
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
    <div className="max-w-5xl mx-auto space-y-5">
      <div className="flex items-center gap-2 border-b border-slate-800 pb-3 text-xs">
        <button
          type="button"
          onClick={() => setTab('drafts')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg cursor-pointer ${
            tab === 'drafts' ? 'bg-emerald-600 text-white font-medium' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          <Inbox className="w-3.5 h-3.5" /> 候选卡待审区 ({drafts.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('leech')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg cursor-pointer ${
            tab === 'leech' ? 'bg-amber-600 text-white font-medium' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5" /> 顽固卡 Leech ({leeches.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('settings')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg cursor-pointer ${
            tab === 'settings' ? 'bg-emerald-600 text-white font-medium' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5" /> 备份恢复与系统设置
        </button>
      </div>

      {tab === 'drafts' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 rounded-xl border border-slate-800 bg-slate-900/80 p-3 space-y-2 max-h-[65vh] overflow-y-auto">
            {drafts.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">待审区为空，所有候选卡已处理完毕</div>
            ) : (
              drafts.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => selectDraft(d)}
                  className={`w-full text-left p-3 rounded-lg border text-xs cursor-pointer ${
                    d.id === activeDraftId
                      ? 'border-emerald-500/60 bg-emerald-950/35'
                      : 'border-slate-800 bg-slate-950/60 hover:bg-slate-800/50'
                  }`}
                >
                  <div className="font-medium text-slate-100 truncate">{d.title}</div>
                  {d.ai_audit_note && (
                    <div className="text-[11px] text-emerald-400/90 mt-1 line-clamp-2">{d.ai_audit_note}</div>
                  )}
                </button>
              ))
            )}
          </div>

          <div className="lg:col-span-8 rounded-xl border border-slate-800 bg-slate-900/80 p-5 space-y-4">
            {!activeDraft ? (
              <div className="text-xs text-slate-500 py-10 text-center">选择左侧草稿卡审核或编辑后采纳入库</div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-mono text-slate-400">
                    来源备注：{activeDraft.ai_audit_note || '手工/反溯草稿'}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDiscardDraft()}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-950 hover:bg-rose-900 border border-rose-700/50 text-xs text-rose-200 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> 丢弃
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleApproveDraft()}
                      className="inline-flex items-center gap-1 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" /> 确认采纳入库
                    </button>
                  </div>
                </div>

                <div className="space-y-3 text-xs">
                  <div className="grid grid-cols-4 gap-2">
                    <input
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="col-span-3 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100"
                    />
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={editPriority}
                      onChange={(e) => setEditPriority(Number(e.target.value) || 75)}
                      className="rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                    />
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <span className="text-slate-400">正面问题</span>
                      <textarea
                        rows={4}
                        value={editFront}
                        onChange={(e) => setEditFront(e.target.value)}
                        className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="text-slate-400">实时渲染预览 (KaTeX)</span>
                      <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-3 min-h-24">
                        <MarkdownMath content={editFront} />
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <span className="text-slate-400">背面答案</span>
                      <textarea
                        rows={4}
                        value={editBack}
                        onChange={(e) => setEditBack(e.target.value)}
                        className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="text-slate-400">答案预览</span>
                      <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-3 min-h-24">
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
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 space-y-3">
          <h3 className="text-sm font-semibold text-amber-300">
            顽固卡列表（lapses ≥ 4 或 reps ≥ 5 且难度 ≥ 8.5）
          </h3>
          {leeches.length === 0 ? (
            <p className="text-xs text-slate-500 py-4">目前没有触发顽固卡阈值的卡片，记忆状态非常健康！</p>
          ) : (
            <div className="divide-y divide-slate-800">
              {leeches.map((l) => (
                <div key={l.id} className="py-3 flex items-center justify-between text-xs">
                  <div>
                    <div className="text-sm font-medium text-slate-100">{l.title}</div>
                    <div className="text-slate-400 font-mono">
                      遗忘 {l.lapses} 次 · 复习 {l.reps} 次 · P{l.priority}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await memoApi.updateNode(newOpId('susp'), l.id, { status: 'suspended' });
                      onToast('已暂停该顽固卡（保留历史，可拆分新建更小卡片）');
                      await loadAll();
                      onDataChanged();
                    }}
                    className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  >
                    暂停此卡
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'settings' && (
        <div className="space-y-5">
          {/* Backup & Restore Card */}
          <section className="rounded-xl border border-emerald-800/50 bg-slate-900/80 p-5 space-y-4">
            <div className="flex items-center gap-2">
              <FolderArchive className="w-4 h-4 text-emerald-400" />
              <h3 className="text-sm font-semibold text-slate-100">本机完整备份与空目录安全恢复（DB + 全部 PDF/裁图）</h3>
            </div>
            <p className="text-xs text-slate-400">
              使用 SQLite <code className="text-emerald-300">VACUUM INTO</code> 生成一致快照并逐一校验所有引用附件的 SHA-256。备份与恢复、可读导出分别独立操作，恢复只允许指向空目录，绝不覆盖正在使用的工作库。
            </p>
            <div className="flex flex-wrap gap-2.5 text-xs">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBackup()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium cursor-pointer"
              >
                <Archive className="w-4 h-4" /> 创建完整一致备份
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRestore()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 cursor-pointer"
              >
                <HardDriveDownload className="w-4 h-4 text-amber-400" /> 校验并恢复到空目录
              </button>
              <button
                type="button"
                onClick={() => void handleExportJson()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 text-slate-300 cursor-pointer"
              >
                <Download className="w-4 h-4" /> 导出可读 JSON 数据包
              </button>
            </div>
            {lastBackupMsg && (
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-3 text-xs text-emerald-300 font-mono">
                {lastBackupMsg}
              </div>
            )}
          </section>

          {/* Local Learning Settings */}
          {settings && (
            <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 space-y-4 text-xs">
              <h3 className="text-sm font-semibold text-slate-100">本机学习规则设置</h3>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-400">每日闪卡预算</span>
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
                    className="w-full rounded bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">每日概念切片预算</span>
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
                    className="w-full rounded bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">每日实践习题预算</span>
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
                    className="w-full rounded bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-400">学习日 IANA 时区</span>
                  <input
                    value={settings.studyTz}
                    onChange={(e) => setSettings({ ...settings, studyTz: e.target.value })}
                    className="w-full rounded bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">学习日切分小时（默认 4）</span>
                  <input
                    type="number"
                    min={0}
                    max={12}
                    value={settings.cutoffHour}
                    onChange={(e) => setSettings({ ...settings, cutoffHour: Number(e.target.value) || 0 })}
                    className="w-full rounded bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">每日打卡保底分数</span>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={settings.dailyStreakTarget}
                    onChange={(e) => setSettings({ ...settings, dailyStreakTarget: Number(e.target.value) || 10 })}
                    className="w-full rounded bg-slate-950 border border-slate-700 px-3 py-1.5 font-mono text-slate-100"
                  />
                </label>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveSettings()}
                  className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium cursor-pointer"
                >
                  保存学习设置
                </button>
              </div>
            </section>
          )}

          {/* Module Status Transparency */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div className="p-3 rounded bg-slate-950 border border-slate-800">
              <div className="text-slate-400">本机单写者引擎</div>
              <div className="text-emerald-400 font-mono mt-1">
                {engineStatus ? `已连接 · SQLite ${engineStatus.sqliteVersion} (${engineStatus.searchBackend})` : '未连接'}
              </div>
            </div>
            <div className="p-3 rounded bg-slate-950 border border-slate-800">
              <div className="text-slate-400">Antigravity 伴读联动（可选）</div>
              <div className="text-slate-300 font-mono mt-1">未启用（本机离线阅读与锚点保存照常可用）</div>
            </div>
            <div className="p-3 rounded bg-slate-950 border border-slate-800">
              <div className="text-slate-400">自部署 VPS 同步（可选）</div>
              <div className="text-slate-300 font-mono mt-1">未启用（Phase 3 接入，当前 100% 本机运行）</div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
