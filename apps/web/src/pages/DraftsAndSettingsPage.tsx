import { useEffect, useState } from 'react';
import { isMobileRuntime, isTauriRuntime, memoApi, newOpId } from '../lib/api';
import type {
  AppSettings,
  EngineStatus,
  NodeItem,
  SyncConflictBackupRecord,
  SyncStatusSnapshot,
} from '../lib/types';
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
  const [tab, setTab] = useState<'drafts' | 'leech' | 'sync' | 'settings'>('drafts');
  const [drafts, setDrafts] = useState<NodeItem[]>([]);
  const [leeches, setLeeches] = useState<NodeItem[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatusSnapshot | null>(null);
  const [conflicts, setConflicts] = useState<SyncConflictBackupRecord[]>([]);
  const [syncUrl, setSyncUrl] = useState('');
  const [syncToken, setSyncToken] = useState('');
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [desktopPrefs, setDesktopPrefs] = useState<{
    closeToTray: boolean;
    autoStart: boolean;
    pluginInstalled: boolean;
    pluginStatus: string;
    installScope: string;
    uninstallPreservesData: boolean;
    platform?: string;
  } | null>(null);

  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editFront, setEditFront] = useState('');
  const [editBack, setEditBack] = useState('');
  const [editPriority, setEditPriority] = useState(75);
  const [busy, setBusy] = useState(false);
  const [lastBackupMsg, setLastBackupMsg] = useState<string | null>(null);

  async function loadAll() {
    try {
      const [dRes, lRes, sRes, syncRes, cfRes, prefsRes] = await Promise.all([
        memoApi.listDrafts(),
        memoApi.listNodes({ leechOnly: true, status: 'active' }),
        memoApi.getSettings(),
        memoApi.getSyncStatus().catch(() => null),
        memoApi.listSyncConflicts().catch(() => ({ conflicts: [] })),
        isTauriRuntime() ? memoApi.getDesktopPrefs().catch(() => null) : Promise.resolve(null),
      ]);
      setDrafts(dRes.drafts);
      setLeeches(lRes.nodes);
      setSettings(sRes);
      if (syncRes) {
        setSyncStatus(syncRes);
        setSyncUrl((prev) => prev || syncRes.remoteUrl || '');
        setSyncEnabled(syncRes.enabled);
      }
      setConflicts(cfRes.conflicts);
      if (prefsRes) {
        setDesktopPrefs(prefsRes);
      }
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

  async function handleExportMarkdown() {
    if (busy) return;
    setBusy(true);
    try {
      if (isTauriRuntime()) {
        const res = await memoApi.pickAndExportMarkdown();
        if (res.cancelled) return;
        const msg = `可读 Markdown 导出完成：共写入 ${res.stats?.filesCount ?? 0} 个文件（${res.stats?.nodes ?? 0} 个节点、${res.stats?.tracks ?? 0} 个学科）`;
        setLastBackupMsg(msg);
        onToast(msg);
      } else {
        const pkg = await memoApi.exportMarkdownPreview();
        const combined = pkg.files.map((f) => `===== ${f.relPath} =====\n${f.content}`).join('\n\n');
        const blob = new Blob([combined], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `memoflow-markdown-export-${new Date().toISOString().slice(0, 10)}.md`;
        a.click();
        URL.revokeObjectURL(url);
        onToast(`已导出可读 Markdown 汇总（${pkg.stats.filesCount} 个文件）`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleExportDiagnostics() {
    try {
      const diag = await memoApi.getDiagnostics();
      const blob = new Blob([JSON.stringify(diag, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `memoflow-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onToast('已导出脱敏诊断报告（不含令牌、正文、答案与本机路径）');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleDesktopPref(patch: { closeToTray?: boolean; autoStart?: boolean }) {
    if (!isTauriRuntime() || busy) return;
    setBusy(true);
    try {
      const updated = await memoApi.setDesktopPrefs(patch);
      setDesktopPrefs(updated);
      onToast('桌面常驻与启动偏好已更新');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSyncConfig() {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await memoApi.updateSyncConfig({
        remoteUrl: syncUrl.trim(),
        ...(syncToken.trim() ? { token: syncToken.trim() } : {}),
        enabled: syncEnabled,
      });
      setSyncStatus(updated);
      setSyncToken('');
      onToast('自部署同步配置已保存（令牌已仅存本机）');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRunSync(allowMergeExistingVault = false) {
    if (busy) return;
    setBusy(true);
    try {
      const res = await memoApi.runSync({ allowMergeExistingVault });
      setSyncStatus(res.status);
      if (res.ok) {
        onToast(
          `同步完成：推送 ${res.pushedApplied} 条，拉取 ${res.pulledEntries} 条，上传附件 ${res.uploadedBlobs}，下载附件 ${res.downloadedBlobs}`,
        );
      } else {
        onToast(`同步暂停（${res.errorCode ?? 'ERROR'}）：${res.error ?? '请检查配置与网络'}`);
      }
      await loadAll();
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRecoverEpoch() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await memoApi.recoverSyncEpoch();
      setSyncStatus(res.status);
      onToast(
        `代次恢复完成（epoch ${res.previousEpoch ?? '?'} -> ${res.newEpoch}）：已先做本机备份，救回 ${res.rescuedAppendEvents} 条事件、${res.rescuedNewEntities} 个实体，记录 ${res.recordedConflicts} 项正文差异`,
      );
      await loadAll();
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveConflict(conflictId: string, choice: 'keep_remote' | 'keep_mine') {
    if (busy) return;
    setBusy(true);
    try {
      await memoApi.resolveSyncConflict(conflictId, choice);
      onToast(
        choice === 'keep_remote'
          ? '已采用远端版本并解除冲突阻塞'
          : '已保留本机版本并基于最新 head 生成新命令，下次同步将推送',
      );
      await loadAll();
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePruneCache() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await memoApi.pruneBlobCache({ pruneAllVerified: true });
      onToast(
        `缓存清理完成：释放 ${Math.round(res.freedBytes / 1024)} KB（清理 ${res.prunedCount} 个已远端确认附件，保留 ${res.skippedUnverifiedCount} 个未上传本地副本与 ${res.skippedProtectedCount} 个受保护附件）`,
      );
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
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
            aria-selected={tab === 'sync'}
            onClick={() => setTab('sync')}
            className="mf-segmented-item tabular"
          >
            {conflicts.length > 0 ? `同步与冲突 (${conflicts.length})` : '同步与冲突'}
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

      {tab === 'sync' && (
        <div className="divide-y divide-[var(--line-hairline)] max-w-4xl">
          {/* Separated Honest Sync Status Metrics (Section 6.2.7) */}
          <section className="pb-7 space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="space-y-1">
                <h2 className="type-heading">自部署 VPS 增量同步状态</h2>
                <p className="type-sm text-[var(--ink-secondary)]">
                  元数据游标、待传附件与未裁决冲突分开统计；无网或服务端离线时不阻断日常学习。
                </p>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  disabled={busy || !syncStatus?.enabled}
                  onClick={() => void handleRunSync(false)}
                  className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-tertiary)] type-sm font-medium cursor-pointer"
                >
                  {busy ? '同步中...' : '立即同步'}
                </button>
              </div>
            </div>

            {syncStatus && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 py-4 border-t border-b border-[var(--line-hairline)] tabular">
                <div className="space-y-1">
                  <div className="type-sm text-[var(--ink-secondary)]">元数据游标与队列</div>
                  <div className="text-[1.25rem] font-semibold text-[var(--ink-primary)]">
                    #{syncStatus.pullCursor} / #{syncStatus.remoteHeadSeq ?? '—'}
                  </div>
                  <div className="type-sm text-[var(--ink-secondary)]">
                    待发 {syncStatus.pendingOutboxCount} 条 · 受阻 {syncStatus.blockedConflictCount} 条
                  </div>
                </div>
                <div className="space-y-1 sm:border-l sm:border-[var(--line-hairline)] sm:pl-6">
                  <div className="type-sm text-[var(--ink-secondary)]">附件传输与缓存</div>
                  <div className="text-[1.25rem] font-semibold text-[var(--ink-primary)]">
                    待传 {syncStatus.pendingUploadBlobsCount} · 缺件 {syncStatus.missingLocalBlobsCount}
                  </div>
                  <div className="type-sm text-[var(--ink-secondary)]">
                    设备 {syncStatus.deviceId.slice(0, 12)} · 代次 {syncStatus.vaultEpoch ?? '未绑定'}
                  </div>
                </div>
                <div className="space-y-1 sm:border-l sm:border-[var(--line-hairline)] sm:pl-6">
                  <div className="type-sm text-[var(--ink-secondary)]">冲突与最近成功时间</div>
                  <div
                    className={`text-[1.25rem] font-semibold ${
                      syncStatus.unresolvedConflictsCount > 0 ? 'text-[var(--warn-ink)]' : 'text-[var(--ink-primary)]'
                    }`}
                  >
                    未裁决冲突 {syncStatus.unresolvedConflictsCount} 项
                  </div>
                  <div className="type-sm text-[var(--ink-secondary)]">
                    {syncStatus.lastSuccessAt
                      ? `上次成功：${new Date(syncStatus.lastSuccessAt).toLocaleString('zh-CN')}`
                      : '尚未完成首次同步'}
                  </div>
                </div>
              </div>
            )}

            {syncStatus?.authInvalid && (
              <div className="p-4 rounded-lg bg-[var(--danger-bg)] border border-[var(--danger-line)] type-sm text-[var(--danger-ink)]">
                设备同步令牌已失效或被撤销，自动重试已停止。请在 VPS 重新签发令牌并在下方更新后重试。
              </div>
            )}

            {syncStatus?.epochMismatch && (
              <div className="p-4 rounded-lg bg-[var(--warn-bg)] border border-[var(--warn-line)] space-y-3">
                <p className="type-sm text-[var(--warn-ink)]">
                  检测到服务端恢复代次变更（可能进行了 VPS 快照回退）。系统已暂停自动同步以防覆盖。点击下方按钮将先创建完整本机备份，再对照拉取新代次快照并救回丢失的历史复习记录。
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRecoverEpoch()}
                  className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
                >
                  先备份本机并执行代次安全恢复
                </button>
              </div>
            )}

            {syncStatus?.vaultMismatch && (
              <div className="p-4 rounded-lg bg-[var(--warn-bg)] border border-[var(--warn-line)] space-y-3">
                <p className="type-sm text-[var(--warn-ink)]">
                  本机资料库与远端资料库均已有数据或资料库标识不一致，系统已禁止默认全量覆盖。确认要将本机基线合并接入当前远端资料库时，请显式点击下方确认。
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRunSync(true)}
                  className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
                >
                  显式确认合并基线并同步
                </button>
              </div>
            )}

            {syncStatus?.lastError && !syncStatus.authInvalid && !syncStatus.epochMismatch && !syncStatus.vaultMismatch && (
              <p className="type-sm text-[var(--warn-ink)]">最近提示：{syncStatus.lastError}</p>
            )}
          </section>

          {/* Unresolved Conflicts Side-by-Side Resolution */}
          <section className="py-7 space-y-4">
            <h2 className="type-heading">未裁决正文冲突 ({conflicts.length})</h2>
            <p className="type-sm text-[var(--ink-secondary)]">
              复习评分按事件 ID 自动重放合并，绝不丢记录；正文并发编辑冲突保留双侧原文，由你基于最新版本裁决，不静默覆盖。
            </p>
            {conflicts.length === 0 ? (
              <p className="type-body text-[var(--ink-secondary)] py-3">当前无未裁决冲突。</p>
            ) : (
              <div className="space-y-5">
                {conflicts.map((cf) => (
                  <div
                    key={cf.id}
                    className="rounded-xl border border-[var(--warn-line)] bg-[var(--bg-surface)] p-5 space-y-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="type-body font-semibold text-[var(--ink-primary)]">
                          {cf.entity_type} · {cf.entity_id}
                        </div>
                        <div className="type-sm text-[var(--warn-ink)]">{cf.reason}</div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResolveConflict(cf.id, 'keep_remote')}
                          className="mf-btn type-sm font-medium text-[var(--ink-primary)] hover:text-[var(--accent-ink)] hover:underline cursor-pointer"
                        >
                          采用远端版本
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResolveConflict(cf.id, 'keep_mine')}
                          className="mf-btn px-3.5 py-1.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
                        >
                          保留本机版本并重新提交
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 type-sm">
                      <div className="space-y-1.5">
                        <div className="font-medium text-[var(--ink-secondary)]">本机提交草稿</div>
                        <pre className="p-3 rounded-lg bg-[var(--bg-code)] border border-[var(--line-hairline)] overflow-x-auto max-h-56 font-code text-[var(--ink-primary)]">
                          {JSON.stringify(JSON.parse(cf.proposed_json), null, 2)}
                        </pre>
                      </div>
                      <div className="space-y-1.5">
                        <div className="font-medium text-[var(--ink-secondary)]">远端当前版本</div>
                        <pre className="p-3 rounded-lg bg-[var(--bg-code)] border border-[var(--line-hairline)] overflow-x-auto max-h-56 font-code text-[var(--ink-primary)]">
                          {JSON.stringify(JSON.parse(cf.current_json), null, 2)}
                        </pre>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* VPS Connection & Safe Cache Prune */}
          <section className="pt-7 space-y-5">
            <div className="space-y-1">
              <h2 className="type-heading">连接自部署 VPS 与安全缓存清理</h2>
              <p className="type-sm text-[var(--ink-secondary)]">
                服务端仅开放同步与附件路由；令牌在 VPS 端仅存 SHA-256 摘要且按设备独立撤销。
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 type-sm">
              <label className="space-y-1.5">
                <span className="text-[var(--ink-secondary)]">VPS 同步地址 (HTTPS)</span>
                <input
                  value={syncUrl}
                  onChange={(e) => setSyncUrl(e.target.value)}
                  placeholder="https://sync.example.com"
                  className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-[var(--ink-secondary)]">本机设备令牌（留空则保持原令牌）</span>
                <input
                  type="password"
                  value={syncToken}
                  onChange={(e) => setSyncToken(e.target.value)}
                  placeholder="mf_sync_..."
                  className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--line-strong)] px-3 py-2 font-code text-[var(--ink-primary)]"
                />
              </label>
            </div>
            <label className="inline-flex items-center gap-2 type-sm text-[var(--ink-primary)] cursor-pointer">
              <input
                type="checkbox"
                checked={syncEnabled}
                onChange={(e) => setSyncEnabled(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>启用自部署 VPS 增量同步</span>
            </label>
            <div className="flex flex-wrap items-center gap-4">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSaveSyncConfig()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                保存同步配置
              </button>
              <button
                type="button"
                disabled={busy || !syncStatus?.enabled}
                onClick={() => void handlePruneCache()}
                className="mf-btn type-sm font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-4 disabled:opacity-50 cursor-pointer"
              >
                清理已远端确认的本机附件缓存
              </button>
            </div>
          </section>
        </div>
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
              {!isMobileRuntime() && (
                <>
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
                </>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExportMarkdown()}
                className={
                  isMobileRuntime()
                    ? 'mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer'
                    : 'mf-btn type-sm font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-4 cursor-pointer'
                }
              >
                导出可读 Markdown
              </button>
              <button
                type="button"
                onClick={() => void handleExportJson()}
                className="mf-btn type-sm text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-4 cursor-pointer"
              >
                导出可读 JSON
              </button>
              <button
                type="button"
                onClick={() => void handleExportDiagnostics()}
                className="mf-btn type-sm text-[var(--ink-tertiary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-4 cursor-pointer"
              >
                导出脱敏诊断
              </button>
            </div>
            <p className="type-sm text-[var(--ink-tertiary)]">
              Markdown 与 JSON 导出用于通用阅读和迁移，不代替完整一致备份；软件升级前会自动创建验证过的升级前快照。
            </p>
            {lastBackupMsg && (
              <p className="type-sm text-[var(--accent-ink)] tabular">{lastBackupMsg}</p>
            )}
          </section>

          {/* Desktop Tray & Non-Admin Auto-Start */}
          <section className="py-7 space-y-4">
            <div className="space-y-1">
              <h2 className="type-heading">系统托盘与开机自启</h2>
              <p className="type-sm text-[var(--ink-secondary)]">
                开机自启写入当前用户启动项（无需管理员权限），并以隐藏到系统托盘的方式静默就绪；卸载程序默认保留全部学习资料目录。
              </p>
            </div>
            {desktopPrefs ? (
              <div className="space-y-3 type-sm">
                <label className="flex items-center justify-between gap-4 py-2 cursor-pointer">
                  <div>
                    <div className="font-medium text-[var(--ink-primary)]">点击关闭按钮时最小化到系统托盘</div>
                    <div className="text-[var(--ink-secondary)]">保留学习计时与伴读连接；需要退出时在托盘右键选择“彻底退出”。</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={desktopPrefs.closeToTray}
                    onChange={(e) => void handleToggleDesktopPref({ closeToTray: e.target.checked })}
                    className="accent-[var(--accent)] w-4 h-4 shrink-0"
                  />
                </label>
                <label className="flex items-center justify-between gap-4 py-2 border-t border-[var(--line-hairline)] cursor-pointer">
                  <div>
                    <div className="font-medium text-[var(--ink-primary)]">
                      {desktopPrefs.platform === 'linux'
                        ? '登录 Linux 桌面会话时自动启动（XDG 当前用户）'
                        : '登录系统时自动启动（仅当前用户）'}
                    </div>
                    <div className="text-[var(--ink-secondary)]">无需管理员权限，自动以托盘模式启动。</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={desktopPrefs.autoStart}
                    onChange={(e) => void handleToggleDesktopPref({ autoStart: e.target.checked })}
                    className="accent-[var(--accent)] w-4 h-4 shrink-0"
                  />
                </label>
              </div>
            ) : isMobileRuntime() ? (
              <p className="type-sm text-[var(--ink-tertiary)]">
                当前为 Android 离线端（IndexedDB 本地持久存储 + FSRS-6 确定性算法）。请在「自部署同步」标签页连接你的 VPS 与桌面端多端收敛。
              </p>
            ) : (
              <p className="type-sm text-[var(--ink-tertiary)]">
                当前为浏览器开发预览模式；系统托盘与当前用户开机自启开关在 Windows / Linux 原生桌面安装包中自动启用。
              </p>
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
                <dd className={desktopPrefs?.pluginInstalled ? 'text-[var(--accent-ink)] font-medium' : 'text-[var(--ink-secondary)]'}>
                  {desktopPrefs ? desktopPrefs.pluginStatus : '未启用，本机离线阅读与保存锚点不受影响'}
                </dd>
              </div>
              <div className="py-3 flex justify-between gap-4">
                <dt className="text-[var(--ink-secondary)]">安装与卸载资料策略</dt>
                <dd className="text-[var(--ink-primary)]">非管理员当前用户安装 · 卸载默认保留全部资料与备份</dd>
              </div>
              <div className="py-3 flex justify-between gap-4">
                <dt className="text-[var(--ink-secondary)]">自部署 VPS 同步（可选）</dt>
                <dd className="text-[var(--ink-primary)] tabular">
                  {syncStatus?.enabled
                    ? `${syncStatus.remoteUrl ?? ''} · 游标 #${syncStatus.pullCursor}${syncStatus.unresolvedConflictsCount > 0 ? ` · ${syncStatus.unresolvedConflictsCount} 项冲突待裁决` : ''}`
                    : '未启用，本机离线学习与备份不受影响'}
                </dd>
              </div>
            </dl>
          </section>
        </div>
      )}
    </div>
  );
}
