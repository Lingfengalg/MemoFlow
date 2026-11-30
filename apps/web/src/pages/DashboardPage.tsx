import { useState } from 'react';
import { ArrowRight, Undo2 } from 'lucide-react';
import { memoApi, newOpId } from '../lib/api';
import type {
  HeatmapSummary,
  PostponePreviewResponse,
  QueueMode,
  TodayQueuePayload,
  TrackItem,
} from '../lib/types';
import { LuoguHeatmap } from '../components/LuoguHeatmap';

interface DashboardPageProps {
  queue: TodayQueuePayload | null;
  heatmap: HeatmapSummary | null;
  tracks: TrackItem[];
  heatmapTrackId: string | null;
  onSelectHeatmapTrack: (id: string | null) => void;
  onStartStudy: (mode: QueueMode) => void;
  onGoTracks: () => void;
  onGoDrafts: () => void;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

export function DashboardPage({
  queue,
  heatmap,
  tracks,
  heatmapTrackId,
  onSelectHeatmapTrack,
  onStartStudy,
  onGoTracks,
  onGoDrafts,
  onRefresh,
  onToast,
}: DashboardPageProps) {
  const [preview, setPreview] = useState<PostponePreviewResponse | null>(null);
  const [lastBatchId, setLastBatchId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const stats = queue?.stats;
  const totalDueNow =
    (stats?.item.dueNowUnprocessed ?? 0) +
    (stats?.topic.dueNowUnprocessed ?? 0) +
    (stats?.exercise.dueNowUnprocessed ?? 0) +
    (stats?.item.shortTermDueNow ?? 0) +
    (stats?.exercise.shortTermDueNow ?? 0);

  const totalProcessedToday =
    (stats?.item.processedToday ?? 0) +
    (stats?.topic.processedToday ?? 0) +
    (stats?.exercise.processedToday ?? 0);

  const needsPostponeBanner = Boolean(
    stats &&
      ((stats.item.remainingBudget > 0 && stats.item.dueNowUnprocessed > 1.5 * stats.item.remainingBudget) ||
        (stats.topic.remainingBudget > 0 && stats.topic.dueNowUnprocessed > 1.5 * stats.topic.remainingBudget) ||
        (stats.exercise.remainingBudget > 0 && stats.exercise.dueNowUnprocessed > 1.5 * stats.exercise.remainingBudget)),
  );

  async function handlePreviewPostpone() {
    setBusy(true);
    try {
      const res = await memoApi.previewPostpone();
      setPreview(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyPostpone() {
    if (!preview) return;
    setBusy(true);
    try {
      const res = await memoApi.applyPostpone(newOpId('ppapply'), preview.previewId);
      setLastBatchId(res.result.batchId);
      setPreview(null);
      onToast(
        `已温和顺延 ${res.result.appliedCount} 项低优任务${
          res.result.skippedNodeIds.length > 0 ? `，跳过 ${res.result.skippedNodeIds.length} 项刚变更节点` : ''
        }`,
      );
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleUndoPostpone() {
    if (!lastBatchId) return;
    setBusy(true);
    try {
      const res = await memoApi.undoPostpone(newOpId('ppundo'), lastBatchId);
      setLastBatchId(null);
      onToast(`已撤销顺延，恢复 ${res.result.restoredCount} 项`);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddExtra(type: 'item' | 'topic' | 'exercise', delta: number) {
    try {
      await memoApi.addExtraBudget(newOpId('extra'), type, delta);
      const label = type === 'item' ? '闪卡' : type === 'topic' ? '概念切片' : '实践习题';
      onToast(`今日已额外增加 ${delta} 条${label}配额`);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  const trackColumns = [
    { key: 'item' as const, label: '原子闪卡', extra: 10, desc: 'FSRS 间隔提取' },
    { key: 'topic' as const, label: '概念切片', extra: 3, desc: '渐进阅读与摘录' },
    { key: 'exercise' as const, label: '实践习题', extra: 2, desc: '前置解锁与动手验证' },
  ];

  return (
    <div className="divide-y divide-[var(--line-hairline)]">
      {/* Band 1: Direct Workspace Masthead + Single Primary CTA (Zero Hero Fluff, Zero Eyebrow) */}
      <section className="pb-7 flex flex-wrap items-end justify-between gap-6">
        <div className="space-y-2 max-w-[60ch]">
          <h1 className="type-page-title">今日研习</h1>
          <p className="type-body text-[var(--ink-secondary)] tabular">
            {totalDueNow > 0
              ? `当前有 ${totalDueNow} 项已到期任务可立即开始，今日已处理 ${totalProcessedToday} 项。混合流按 6 闪卡、1 概念切片、1 实践习题穿插推进。`
              : `今日已处理 ${totalProcessedToday} 项，当前队列已清零。可以前往学科主线继续阅读教材或解锁新习题。`}
          </p>
        </div>

        <div className="shrink-0">
          {totalDueNow > 0 ? (
            <button
              type="button"
              onClick={() => onStartStudy('mixed')}
              className="mf-btn inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-body font-medium shadow-sm cursor-pointer tabular"
            >
              <span>开始混合学习 ({queue?.queue.length ?? 0})</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onGoTracks}
              className="mf-btn inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-body font-medium shadow-sm cursor-pointer"
            >
              <span>前往学科继续阅读</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          )}
        </div>
      </section>

      {/* Optional Gentle Postpone Strip (flat surface tint, zero nested box) */}
      {(needsPostponeBanner || lastBatchId) && (
        <section className="py-4">
          {needsPostponeBanner && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-lg bg-[var(--warn-bg)] border border-[var(--warn-line)] type-sm text-[var(--warn-ink)]">
              <span>
                部分轨道待处理量已超今日剩余预算的 1.5 倍。可先预览温和顺延方案，严格保护高优核心与短期重学卡。
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePreviewPostpone()}
                className="mf-btn font-semibold underline underline-offset-4 cursor-pointer shrink-0"
              >
                预览温和顺延
              </button>
            </div>
          )}
          {lastBatchId && (
            <div className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-lg bg-[var(--bg-subtle)] type-sm text-[var(--ink-secondary)] mt-2">
              <span>刚刚已应用一次低优任务温和顺延（未修改原始 FSRS 到期日）。</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleUndoPostpone()}
                className="mf-btn inline-flex items-center gap-1.5 font-medium text-[var(--accent-ink)] hover:underline cursor-pointer"
              >
                <Undo2 className="w-3.5 h-3.5" /> 撤销顺延
              </button>
            </div>
          )}
        </section>
      )}

      {/* Band 2: Three-Track Open Architectural Ledger (Zero Nested Card Cages) */}
      <section className="py-7" aria-label="三轨今日台账">
        <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-[var(--line-hairline)]">
          {trackColumns.map(({ key, label, extra, desc }, idx) => {
            const s = stats?.[key];
            const dueNow = (s?.dueNowUnprocessed ?? 0) + (s?.shortTermDueNow ?? 0);
            const padClass =
              idx === 0
                ? 'pb-6 md:pb-0 md:pr-8'
                : idx === 1
                  ? 'py-6 md:py-0 md:px-8'
                  : 'pt-6 md:pt-0 md:pl-8';
            return (
              <div key={key} className={`${padClass} flex flex-col justify-between space-y-4`}>
                <div className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="type-heading">{label}</h2>
                    <span className="type-sm text-[var(--ink-tertiary)]">{desc}</span>
                  </div>
                  <div className="text-[2rem] font-semibold tracking-[-0.03em] leading-none text-[var(--ink-primary)] tabular pt-1">
                    {dueNow}
                    <span className="type-sm font-normal text-[var(--ink-secondary)] ml-2">项现在可做</span>
                  </div>
                  <p className="type-sm text-[var(--ink-secondary)] tabular pt-1">
                    今日稍后 {s?.dueLaterToday ?? 0}
                    {s?.shortTermWaiting ? `（含 ${s.shortTermWaiting} 短期步）` : ''} · 已处理{' '}
                    {s?.processedToday ?? 0} / 预算 {s?.budgetTotal ?? 0} · 剩余 {s?.remainingBudget ?? 0}
                  </p>
                </div>

                <div className="flex items-center gap-5 type-sm">
                  <button
                    type="button"
                    onClick={() => onStartStudy(key)}
                    className="mf-btn font-medium text-[var(--accent-ink)] hover:underline underline-offset-4 cursor-pointer"
                  >
                    单轨进入
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAddExtra(key, extra)}
                    className="mf-btn text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer tabular"
                  >
                    今日追加 +{extra}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Band 3: Full-Width Luogu 52-Week Study Heatmap */}
      <LuoguHeatmap
        heatmap={heatmap}
        tracks={tracks}
        selectedTrackId={heatmapTrackId}
        onSelectTrack={onSelectHeatmapTrack}
      />

      {/* Band 4: Quiet Utility Ledger (Drafts, Leeches, Local Data Integrity) */}
      <section className="py-7">
        <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[var(--line-hairline)]">
          <div className="pb-5 md:pb-0 md:pr-8 flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <h2 className="type-heading">候选卡待审区</h2>
              <p className="type-sm text-[var(--ink-secondary)] tabular">
                当前有 {queue?.draftsCount ?? 0} 张待审卡片，需你核对修改后才会进入 FSRS 队列。
              </p>
            </div>
            <button
              type="button"
              onClick={onGoDrafts}
              className="mf-btn type-sm font-medium text-[var(--accent-ink)] hover:underline underline-offset-4 shrink-0 cursor-pointer"
            >
              前往审核
            </button>
          </div>

          <div className="pt-5 md:pt-0 md:pl-8 flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <h2 className="type-heading">顽固错卡体检</h2>
              <p className="type-sm text-[var(--ink-secondary)] tabular">
                当前有 {queue?.leechCount ?? 0} 张高频遗忘卡片，可暂停拆分为更小的原子问题。
              </p>
            </div>
            <button
              type="button"
              onClick={onGoDrafts}
              className="mf-btn type-sm font-medium text-[var(--accent-ink)] hover:underline underline-offset-4 shrink-0 cursor-pointer"
            >
              查看列表
            </button>
          </div>
        </div>
      </section>

      {/* Postpone Preview Modal */}
      {preview && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setPreview(null)}
        >
          <div
            className="mf-reveal w-full max-w-xl rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1">
              <h2 className="type-heading">温和顺延预览</h2>
              <p className="type-sm text-[var(--ink-secondary)]">
                仅修改展示延期覆盖值，不改变 FSRS 算法状态、原始到期日或打卡分数。
              </p>
            </div>

            <div className="divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)] type-sm">
              {(['item', 'topic', 'exercise'] as const).map((t) => {
                const info = preview.preview.byTrack[t];
                const label = t === 'item' ? '原子闪卡' : t === 'topic' ? '概念切片' : '实践习题';
                return (
                  <div key={t} className="py-2.5 flex justify-between gap-4">
                    <span className="font-medium text-[var(--ink-primary)]">{label}</span>
                    <span className="text-[var(--ink-secondary)]">{info.note}</span>
                  </div>
                );
              })}
            </div>

            {preview.preview.moves.length > 0 && (
              <div className="max-h-56 overflow-y-auto divide-y divide-[var(--line-hairline)] type-sm">
                {preview.preview.moves.map((m) => (
                  <div key={m.nodeId} className="py-2 flex items-center justify-between gap-3">
                    <span className="text-[var(--ink-primary)] truncate">{m.title}</span>
                    <span className="text-[var(--ink-secondary)] tabular shrink-0">
                      优先级 {m.priority} → {m.targetStudyDay}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="flex justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy || preview.preview.moves.length === 0}
                onClick={() => void handleApplyPostpone()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-40 text-white type-sm font-medium cursor-pointer tabular"
              >
                确认应用 ({preview.preview.moves.length} 项)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
