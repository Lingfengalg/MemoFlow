import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Eye,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { memoApi, newOpId } from '../lib/api';
import type { NodeItem, QueueMode, TodayQueuePayload } from '../lib/types';
import { MarkdownMath } from '../components/MarkdownMath';

interface StudyQueuePageProps {
  queue: TodayQueuePayload | null;
  mode: QueueMode;
  onChangeMode: (m: QueueMode) => void;
  onBackDashboard: () => void;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export function StudyQueuePage({
  queue,
  mode,
  onChangeMode,
  onBackDashboard,
  onRefresh,
  onToast,
}: StudyQueuePageProps) {
  const [revealed, setRevealed] = useState(false);
  const [effortMode, setEffortMode] = useState<'solo' | 'guided'>('solo');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pendingOpIdRef = useRef<string | null>(null);
  const cardShownAtRef = useRef<number>(Date.now());

  // Non-blocking wrong-cause backtrack drawer after Exercise Again/Hard
  const [backtrackNode, setBacktrackNode] = useState<NodeItem | null>(null);
  const [btTopics, setBtTopics] = useState<string[]>([]);
  const [btNote, setBtNote] = useState('');
  const [btDraftTitle, setBtDraftTitle] = useState('');
  const [btDraftFront, setBtDraftFront] = useState('');
  const [btDraftBack, setBtDraftBack] = useState('');

  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const currentEntry = queue?.queue[0] ?? null;
  const currentNode: NodeItem | null = currentEntry ? (queue?.hydratedNodes[currentEntry.nodeId] ?? null) : null;

  useEffect(() => {
    setRevealed(false);
    setEffortMode('solo');
    setSubmitError(null);
    pendingOpIdRef.current = null;
    cardShownAtRef.current = Date.now();
  }, [currentEntry?.nodeId]);

  // Auto-refresh when a waiting short-term step reaches its exact due timestamp
  const nextWaiting = queue?.waitingShortTerm[0] ?? null;
  useEffect(() => {
    if (!nextWaiting) return;
    const msLeft = nextWaiting.dueAt - Date.now();
    if (msLeft <= 0) {
      onRefresh();
      return;
    }
    const timer = window.setTimeout(() => onRefresh(), Math.min(msLeft + 200, 60_000));
    return () => window.clearTimeout(timer);
  }, [nextWaiting?.nodeId, nextWaiting?.dueAt, onRefresh]);

  const submitFsrs = useCallback(
    async (rating: 1 | 2 | 3 | 4) => {
      if (!currentNode || submitting) return;
      if (!revealed) return; // Section 8.1: must reveal answer before rating
      setSubmitting(true);
      setSubmitError(null);
      const opId = pendingOpIdRef.current ?? newOpId('rev');
      pendingOpIdRef.current = opId;

      try {
        const elapsedMs = Math.max(0, Date.now() - cardShownAtRef.current);
        const res = await memoApi.submitReview(opId, {
          nodeId: currentNode.id,
          action: 'fsrs_rate',
          rating,
          effortMode: currentNode.type === 'exercise' ? effortMode : undefined,
          elapsedMs,
        });
        pendingOpIdRef.current = null;

        if (currentNode.type === 'exercise' && rating <= 2 && (currentNode.prerequisites?.length ?? 0) > 0) {
          setBacktrackNode(currentNode);
          setBtTopics(currentNode.prerequisites!.map((p) => p.id));
          setBtNote('');
          setBtDraftTitle(`${currentNode.title} - 易错点`);
          setBtDraftFront('');
          setBtDraftBack('');
        } else if (res.result.activityScoreEarned > 0) {
          onToast(`已记录评分 (+${res.result.activityScoreEarned} 分)`);
        }
        onRefresh();
      } catch (err) {
        // Keep stable opId & answer visible on failure so retry is idempotent!
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [currentNode, submitting, revealed, effortMode, onRefresh, onToast],
  );

  const submitTopicAction = useCallback(
    async (action: 'topic_snooze' | 'topic_advance' | 'topic_understood' | 'topic_digest') => {
      if (!currentNode || submitting) return;
      setSubmitting(true);
      setSubmitError(null);
      const opId = pendingOpIdRef.current ?? newOpId('trev');
      pendingOpIdRef.current = opId;
      try {
        const elapsedMs = Math.max(0, Date.now() - cardShownAtRef.current);
        const res = await memoApi.submitReview(opId, { nodeId: currentNode.id, action, elapsedMs });
        pendingOpIdRef.current = null;
        if (res.result.unlockedExerciseIds.length > 0) {
          onToast(`已标记已懂，并自动解锁 ${res.result.unlockedExerciseIds.length} 道配套习题！`);
        } else if (res.result.activityScoreEarned > 0) {
          onToast(`已推进概念切片 (+${res.result.activityScoreEarned} 分)`);
        } else {
          onToast('已延后至下个学习日');
        }
        onRefresh();
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [currentNode, submitting, onRefresh, onToast],
  );

  async function handleConfirmBacktrack() {
    if (!backtrackNode || btTopics.length === 0) {
      setBacktrackNode(null);
      return;
    }
    try {
      const res = await memoApi.backtrackExercise(newOpId('bt'), backtrackNode.id, {
        topicIds: btTopics,
        wrongCauseNote: btNote.trim() || undefined,
        draftCard:
          btDraftFront.trim() && btDraftBack.trim()
            ? {
                title: btDraftTitle.trim() || '错题反溯草稿卡',
                contentMd: btDraftFront,
                answerMd: btDraftBack,
              }
            : null,
      });
      onToast(
        `已拉回并提权 ${res.result.boostedTopicIds.length} 个前置概念${
          res.result.draftNodeId ? '，并生成 1 张待审卡' : ''
        }`,
      );
      setBacktrackNode(null);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  // Keyboard shortcuts: Space (flip), 1-4 (rate after flip), locked while submitting or editing
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isEditableTarget(e.target) || backtrackNode || submitting) return;
      if (!currentNode || currentNode.type === 'topic') return;
      if (e.code === 'Space') {
        e.preventDefault();
        setRevealed(true);
      } else if (revealed && (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4')) {
        e.preventDefault();
        void submitFsrs(Number(e.key) as 1 | 2 | 3 | 4);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentNode, revealed, submitting, backtrackNode, submitFsrs]);

  const waitSec = nextWaiting ? Math.max(0, Math.ceil((nextWaiting.dueAt - nowTick) / 1000)) : 0;

  return (
    <div className="max-w-3xl mx-auto space-y-5">
      {/* Top Mode Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBackDashboard}
          className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" /> 返回看板
        </button>

        <div className="flex items-center gap-1 bg-slate-900 p-1 rounded-lg border border-slate-800 text-xs">
          {(
            [
              { k: 'mixed', label: '混合流' },
              { k: 'item', label: '仅闪卡' },
              { k: 'topic', label: '仅阅读' },
              { k: 'exercise', label: '仅刷题' },
            ] as const
          ).map((m) => (
            <button
              key={m.k}
              type="button"
              onClick={() => onChangeMode(m.k)}
              className={`px-2.5 py-1 rounded cursor-pointer ${
                mode === m.k ? 'bg-emerald-600 text-white font-medium' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>

        <span className="text-xs font-mono text-slate-400">
          队列剩余：{queue?.queue.length ?? 0}
        </span>
      </div>

      {/* Waiting short-term step banner */}
      {nextWaiting && waitSec > 0 && (
        <div className="rounded-lg border border-sky-700/50 bg-sky-950/30 px-4 py-2 text-xs text-sky-200 flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 text-sky-400" />
            有 {queue?.waitingShortTerm.length} 条短期重学步骤等待中，下一条将在{' '}
            <strong className="font-mono">{waitSec}s</strong> 后自动浮现（到点前不可提前评分）
          </span>
        </div>
      )}

      {/* Main Study Card */}
      {!currentNode ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-12 text-center space-y-4">
          <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
          <h2 className="text-lg font-semibold text-slate-100">当前轨道暂无到期任务</h2>
          <p className="text-xs text-slate-400">
            你可以切换其他学习轨道，或回到学科页面导入新文档、继续渐进阅读。
          </p>
          <button
            type="button"
            onClick={onBackDashboard}
            className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
          >
            回到今日看板
          </button>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-6 space-y-5 shadow-xl">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono uppercase px-2 py-0.5 rounded bg-slate-800 text-emerald-400">
                {currentNode.type}
              </span>
              {currentEntry?.isShortTermStep && (
                <span className="text-[10px] px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-700/50">
                  短期学习/重学步
                </span>
              )}
              {currentNode.source_code_ref && (
                <span className="text-xs font-mono text-amber-300">{currentNode.source_code_ref}</span>
              )}
              <h2 className="text-base font-semibold text-slate-100">{currentNode.title}</h2>
            </div>
            <span className="text-xs font-mono text-slate-500">
              P{currentNode.priority} · 第 {currentNode.reps + 1} 次
            </span>
          </div>

          {/* Front / Topic Content */}
          <div className="min-h-36">
            <MarkdownMath
              content={currentNode.content_md || '（无正文内容）'}
              revealCloze={currentNode.type === 'topic' || revealed}
            />
            {currentNode.source_url && (
              <div className="mt-3 text-xs font-mono text-slate-400">
                外部题面地址：<span className="text-emerald-400">{currentNode.source_url}</span>
              </div>
            )}
          </div>

          {submitError && (
            <div className="rounded-lg border border-rose-700 bg-rose-950/50 p-3 text-xs text-rose-200">
              提交失败（已保留你的当前状态与幂等命令 ID，可重试）：{submitError}
            </div>
          )}

          {/* Actions Area */}
          {currentNode.type === 'topic' ? (
            <div className="pt-4 border-t border-slate-800 grid grid-cols-2 sm:grid-cols-4 gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitTopicAction('topic_snooze')}
                className="px-3 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer"
              >
                稍后再看 (下个学习日)
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitTopicAction('topic_advance')}
                className="px-3 py-2.5 rounded-lg bg-sky-700 hover:bg-sky-600 text-xs font-medium text-white cursor-pointer"
              >
                正常推进 (+3分)
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitTopicAction('topic_understood')}
                className="px-3 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
              >
                标记已懂 (解锁习题)
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitTopicAction('topic_digest')}
                className="px-3 py-2.5 rounded-lg bg-slate-950 border border-slate-700 hover:bg-slate-800 text-xs text-slate-300 cursor-pointer"
              >
                彻底归档退出队列
              </button>
            </div>
          ) : !revealed ? (
            <div className="pt-4 border-t border-slate-800 flex justify-center">
              <button
                type="button"
                onClick={() => setRevealed(true)}
                className="inline-flex items-center gap-2 px-6 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-medium text-white cursor-pointer"
              >
                <Eye className="w-4 h-4" /> 显示答案 / 题解 (Space)
              </button>
            </div>
          ) : (
            <div className="space-y-4 pt-4 border-t border-slate-800">
              <div className="rounded-lg bg-slate-950/90 border border-slate-800 p-4">
                <div className="text-[11px] uppercase tracking-wider text-emerald-400 font-semibold mb-2">
                  参考答案 / 题解
                </div>
                <MarkdownMath content={currentNode.answer_md || '（无背面内容）'} revealCloze />
              </div>

              {currentNode.type === 'exercise' && (
                <div className="flex items-center gap-3 text-xs text-slate-300">
                  <span>本次解题方式：</span>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      checked={effortMode === 'solo'}
                      onChange={() => setEffortMode('solo')}
                    />
                    独立完成 (+5分)
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      checked={effortMode === 'guided'}
                      onChange={() => setEffortMode('guided')}
                    />
                    参考题解复盘 (+3分)
                  </label>
                </div>
              )}

              <div className="grid grid-cols-4 gap-2">
                {(
                  [
                    { r: 1, label: '1 · Again', sub: '不会/靠提示', cls: 'bg-rose-900/70 hover:bg-rose-800 border-rose-700/60 text-rose-100' },
                    { r: 2, label: '2 · Hard', sub: '很费力', cls: 'bg-amber-900/70 hover:bg-amber-800 border-amber-700/60 text-amber-100' },
                    { r: 3, label: '3 · Good', sub: '正常独立', cls: 'bg-emerald-800/80 hover:bg-emerald-700 border-emerald-600/60 text-white' },
                    { r: 4, label: '4 · Easy', sub: '轻松秒杀', cls: 'bg-sky-800/80 hover:bg-sky-700 border-sky-600/60 text-white' },
                  ] as const
                ).map((b) => (
                  <button
                    key={b.r}
                    type="button"
                    disabled={submitting}
                    onClick={() => void submitFsrs(b.r)}
                    className={`rounded-lg border px-2 py-2.5 text-center transition disabled:opacity-40 cursor-pointer ${b.cls}`}
                  >
                    <div className="text-xs font-semibold">{b.label}</div>
                    <div className="text-[10px] opacity-80 mt-0.5">{b.sub}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Non-blocking Wrong-Cause Backtrack Modal */}
      {backtrackNode && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-700/60 bg-slate-900 p-5 space-y-4 text-xs shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-amber-300 flex items-center gap-2">
                <RotateCcw className="w-4 h-4" /> 错题反溯前置概念（可跳过）
              </h3>
              <button
                type="button"
                onClick={() => setBacktrackNode(null)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                跳过
              </button>
            </div>

            <div className="space-y-1.5">
              <span className="text-slate-300">选择要拉回队列并提权 (+15，持续 7 天) 的前置概念：</span>
              {(backtrackNode.prerequisites ?? []).map((p) => (
                <label key={p.id} className="flex items-center gap-2 p-2 rounded bg-slate-950 border border-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={btTopics.includes(p.id)}
                    onChange={(e) =>
                      setBtTopics((prev) =>
                        e.target.checked ? [...prev, p.id] : prev.filter((x) => x !== p.id),
                      )
                    }
                  />
                  <span className="text-slate-100">{p.title}</span>
                </label>
              ))}
            </div>

            <input
              value={btNote}
              onChange={(e) => setBtNote(e.target.value)}
              placeholder="一句错因复盘（如：忘了数组在 &arr 下不退化）"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-slate-100"
            />

            <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-3 space-y-2">
              <div className="text-emerald-300 font-medium flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" /> 可选：同时草拟 1 张错因闪卡进入待审区
              </div>
              <input
                value={btDraftTitle}
                onChange={(e) => setBtDraftTitle(e.target.value)}
                placeholder="草稿卡标题"
                className="w-full rounded bg-slate-900 border border-slate-700 px-2.5 py-1.5 text-slate-100"
              />
              <textarea
                rows={2}
                value={btDraftFront}
                onChange={(e) => setBtDraftFront(e.target.value)}
                placeholder="正面问题（留空则不建卡）"
                className="w-full rounded bg-slate-900 border border-slate-700 px-2.5 py-1.5 font-mono text-slate-100"
              />
              <textarea
                rows={2}
                value={btDraftBack}
                onChange={(e) => setBtDraftBack(e.target.value)}
                placeholder="背面答案"
                className="w-full rounded bg-slate-900 border border-slate-700 px-2.5 py-1.5 font-mono text-slate-100"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBacktrackNode(null)}
                className="px-3 py-1.5 rounded bg-slate-800 text-slate-300 cursor-pointer"
              >
                跳过不反溯
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmBacktrack()}
                className="px-4 py-1.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium cursor-pointer"
              >
                确认反溯并提权
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
