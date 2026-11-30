import { useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  Code2,
  Inbox,
  Layers,
  Play,
  Plus,
  Undo2,
} from 'lucide-react';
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
          res.result.skippedNodeIds.length > 0 ? `（跳过 ${res.result.skippedNodeIds.length} 项刚变更节点）` : ''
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
      onToast(`今日已额外增加 ${delta} 条 ${type} 配额`);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Luogu Annual Heatmap */}
      <LuoguHeatmap
        heatmap={heatmap}
        tracks={tracks}
        selectedTrackId={heatmapTrackId}
        onSelectTrack={onSelectHeatmapTrack}
      />

      {/* Backlog Postpone Banner or Undo Strip */}
      {needsPostponeBanner && (
        <div className="rounded-xl border border-amber-700/60 bg-amber-950/35 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-amber-200">
            <CalendarClock className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              检测到部分轨道待处理量超过今日剩余预算的 1.5 倍。你可以预览温和顺延方案（严格保护 P0 核心与短期重学卡，不改原始 FSRS 到期）。
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePreviewPostpone()}
            className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-medium cursor-pointer"
          >
            预览温和顺延
          </button>
        </div>
      )}

      {lastBatchId && (
        <div className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 flex items-center justify-between text-xs">
          <span className="text-slate-300">刚刚应用了一次低优任务温和顺延</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleUndoPostpone()}
            className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300 cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5" /> 撤销本次顺延
          </button>
        </div>
      )}

      {/* Main Action Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* Left 2 cols: Three-Track Today Budget */}
        <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-slate-900/80 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-100">今日三轨学习队列</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                混合流按 6 闪卡 → 1 概念切片 → 1 实践习题 穿插推进，优先保持当前章节连续性
              </p>
            </div>
            {totalDueNow > 0 ? (
              <button
                type="button"
                onClick={() => onStartStudy('mixed')}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-medium text-white shadow cursor-pointer"
              >
                <Play className="w-4 h-4" />
                开始今日混合学习 ({queue?.queue.length ?? 0})
              </button>
            ) : (
              <button
                type="button"
                onClick={onGoTracks}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm font-medium text-slate-100 cursor-pointer"
              >
                <BookOpen className="w-4 h-4 text-emerald-400" />
                当前无到期项 · 前往学科继续阅读
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {(
              [
                { key: 'item', label: '原子闪卡 (Item)', icon: Layers, accent: 'text-sky-400', extra: 10 },
                { key: 'topic', label: '概念切片 (Topic)', icon: BookOpen, accent: 'text-emerald-400', extra: 3 },
                { key: 'exercise', label: '实践习题 (Exercise)', icon: Code2, accent: 'text-violet-400', extra: 2 },
              ] as const
            ).map(({ key, label, icon: Icon, accent, extra }) => {
              const s = stats?.[key];
              const dueNow = (s?.dueNowUnprocessed ?? 0) + (s?.shortTermDueNow ?? 0);
              return (
                <div
                  key={key}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 flex flex-col justify-between space-y-3"
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
                        <Icon className={`w-3.5 h-3.5 ${accent}`} />
                        {label}
                      </span>
                    </div>
                    <div className="text-2xl font-mono font-semibold text-slate-100">{dueNow}</div>
                    <div className="text-[11px] text-slate-400 space-y-0.5 font-mono">
                      <div>今日稍后：{s?.dueLaterToday ?? 0} {s?.shortTermWaiting ? `(+${s.shortTermWaiting}重学步)` : ''}</div>
                      <div>已处理：{s?.processedToday ?? 0} / 预算 {s?.budgetTotal ?? 0}</div>
                      <div>剩余额度：{s?.remainingBudget ?? 0}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 pt-2 border-t border-slate-800/80">
                    <button
                      type="button"
                      onClick={() => onStartStudy(key)}
                      className="flex-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 cursor-pointer"
                    >
                      单轨进入
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleAddExtra(key, extra)}
                      title={`今日再加一组 +${extra}`}
                      className="px-2 py-1.5 rounded bg-slate-900 border border-slate-700 hover:bg-slate-800 text-[11px] text-slate-300 inline-flex items-center gap-0.5 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      {extra}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Col: Draft Tray & Leech Alerts */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col justify-between space-y-4">
          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-100">待审区与卡片健康度</h2>

            <button
              type="button"
              onClick={onGoDrafts}
              className="w-full text-left rounded-lg border border-slate-800 bg-slate-950/70 hover:border-emerald-500/50 p-3.5 flex items-center justify-between transition cursor-pointer"
            >
              <div className="flex items-center gap-2.5">
                <Inbox className="w-4 h-4 text-emerald-400" />
                <div>
                  <div className="text-sm font-medium text-slate-100">候选卡待审区</div>
                  <div className="text-[11px] text-slate-400">待审卡不计入待复习，需你确认后入库</div>
                </div>
              </div>
              <span className="px-2.5 py-0.5 rounded-full bg-emerald-950 text-emerald-300 font-mono text-xs border border-emerald-700/50">
                {queue?.draftsCount ?? 0}
              </span>
            </button>

            <button
              type="button"
              onClick={onGoDrafts}
              className="w-full text-left rounded-lg border border-slate-800 bg-slate-950/70 hover:border-amber-500/50 p-3.5 flex items-center justify-between transition cursor-pointer"
            >
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                <div>
                  <div className="text-sm font-medium text-slate-100">顽固卡提醒 (Leech)</div>
                  <div className="text-[11px] text-slate-400">高频遗忘卡，建议拆分或交由 AI 体检</div>
                </div>
              </div>
              <span className="px-2.5 py-0.5 rounded-full bg-amber-950 text-amber-300 font-mono text-xs border border-amber-700/50">
                {queue?.leechCount ?? 0}
              </span>
            </button>
          </div>

          <div className="rounded-lg bg-slate-950/80 border border-slate-800 p-3 text-[11px] text-slate-400 space-y-1">
            <div className="flex items-center gap-1.5 text-emerald-400 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" /> 本机离线学习模式就绪
            </div>
            <div>数据与 PDF 均存本机 SQLite/Blob；随时可在设置页创建整库一致备份。</div>
          </div>
        </div>
      </div>

      {/* Postpone Preview Modal */}
      {preview && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => setPreview(null)}
        >
          <div
            className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-slate-100">温和顺延预览（仅修改展示延期，不改 FSRS 历史）</h3>
            <div className="space-y-2 text-xs">
              {(['item', 'topic', 'exercise'] as const).map((t) => {
                const info = preview.preview.byTrack[t];
                return (
                  <div key={t} className="p-2.5 rounded bg-slate-950 border border-slate-800 flex justify-between">
                    <span className="font-mono uppercase text-slate-300">{t}</span>
                    <span className="text-slate-400">{info.note}</span>
                  </div>
                );
              })}
            </div>
            {preview.preview.moves.length > 0 && (
              <div className="max-h-56 overflow-y-auto divide-y divide-slate-800 border border-slate-800 rounded-lg text-xs">
                {preview.preview.moves.map((m) => (
                  <div key={m.nodeId} className="px-3 py-2 flex items-center justify-between gap-2">
                    <span className="text-slate-200 truncate">{m.title}</span>
                    <span className="font-mono text-slate-400 shrink-0">
                      P{m.priority} → {m.targetStudyDay}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy || preview.preview.moves.length === 0}
                onClick={() => void handleApplyPostpone()}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-medium text-white cursor-pointer"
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
