import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2 } from 'lucide-react';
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

const TYPE_ZH: Record<string, string> = {
  topic: '概念切片',
  exercise: '实践习题',
  item: '原子闪卡',
};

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
      if (!currentNode || submitting || !revealed) return;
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
          setBtDraftTitle(`${currentNode.title} 易错点`);
          setBtDraftFront('');
          setBtDraftBack('');
        } else if (res.result.activityScoreEarned > 0) {
          onToast(`已记录评分 (+${res.result.activityScoreEarned} 分)`);
        }
        onRefresh();
      } catch (err) {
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
          onToast(`已标记已懂，并自动解锁 ${res.result.unlockedExerciseIds.length} 道配套习题`);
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
        `已提权并拉回 ${res.result.boostedTopicIds.length} 个前置概念${
          res.result.draftNodeId ? '，并生成 1 张待审卡' : ''
        }`,
      );
      setBacktrackNode(null);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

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
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Compact Workspace Top Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBackDashboard}
          className="mf-btn inline-flex items-center gap-1.5 type-sm text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" /> 返回今日
        </button>

        <div className="mf-segmented" role="tablist" aria-label="切换学习轨道">
          {(
            [
              { k: 'mixed', label: '混合流' },
              { k: 'item', label: '闪卡' },
              { k: 'topic', label: '阅读' },
              { k: 'exercise', label: '习题' },
            ] as const
          ).map((m) => (
            <button
              key={m.k}
              type="button"
              role="tab"
              aria-selected={mode === m.k}
              onClick={() => onChangeMode(m.k)}
              className="mf-segmented-item"
            >
              {m.label}
            </button>
          ))}
        </div>

        <span className="type-sm text-[var(--ink-secondary)] tabular">
          队列剩余 {queue?.queue.length ?? 0} 项
        </span>
      </div>

      {nextWaiting && waitSec > 0 && (
        <div className="px-4 py-2.5 rounded-lg bg-[var(--bg-subtle)] type-sm text-[var(--ink-secondary)] tabular">
          有 {queue?.waitingShortTerm.length} 条短期重学步骤待到点，下一条将在{' '}
          <strong className="text-[var(--ink-primary)]">{waitSec} 秒</strong> 后自动浮现。
        </div>
      )}

      {/* Serene Paper Study Sheet */}
      {!currentNode ? (
        <div className="rounded-xl border border-[var(--line-hairline)] bg-[var(--bg-surface)] px-8 py-14 text-center space-y-4">
          <CheckCircle2 className="w-8 h-8 text-[var(--accent)] mx-auto" />
          <h1 className="type-heading">当前轨道已完成</h1>
          <p className="type-body text-[var(--ink-secondary)] max-w-md mx-auto">
            可切换上方轨道继续复习，或回到今日看板查看热度图与学科路径。
          </p>
          <button
            type="button"
            onClick={onBackDashboard}
            className="mf-btn px-5 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
          >
            回到今日研习
          </button>
        </div>
      ) : (
        <article className="rounded-xl border border-[var(--line-hairline)] bg-[var(--bg-surface)] p-6 sm:p-9 space-y-6">
          <header className="space-y-1.5 pb-5 border-b border-[var(--line-hairline)]">
            <h1 className="type-page-title">{currentNode.title}</h1>
            <p className="type-sm text-[var(--ink-secondary)] tabular">
              {TYPE_ZH[currentNode.type] ?? currentNode.type}
              {currentNode.source_code_ref ? ` · ${currentNode.source_code_ref}` : ''}
              {currentEntry?.isShortTermStep ? ' · 短期重学步' : ''}
              {` · 优先级 ${currentNode.priority} · 第 ${currentNode.reps + 1} 次`}
            </p>
          </header>

          <div className="min-h-32 py-1">
            <MarkdownMath
              content={currentNode.content_md || '暂无正文内容'}
              revealCloze={currentNode.type === 'topic' || revealed}
            />
            {currentNode.source_url && (
              <p className="mt-4 type-sm text-[var(--ink-secondary)]">
                外部题面：<span className="text-[var(--accent-ink)] break-all">{currentNode.source_url}</span>
              </p>
            )}
          </div>

          {submitError && (
            <div className="px-4 py-3 rounded-lg bg-[var(--danger-bg)] border border-[var(--danger-line)] type-sm text-[var(--danger-ink)]">
              提交未完成（已保留当前输入与幂等命令 ID，可直接重试）：{submitError}
            </div>
          )}

          {currentNode.type === 'topic' ? (
            <div className="pt-5 border-t border-[var(--line-hairline)] flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-4 type-sm">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void submitTopicAction('topic_snooze')}
                  className="mf-btn text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  稍后再看
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void submitTopicAction('topic_advance')}
                  className="mf-btn font-medium text-[var(--ink-primary)] hover:text-[var(--accent-ink)] cursor-pointer"
                >
                  正常推进 (+3 分)
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void submitTopicAction('topic_digest')}
                  className="mf-btn text-[var(--ink-tertiary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  彻底归档
                </button>
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitTopicAction('topic_understood')}
                className="mf-btn px-5 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-40 text-white type-sm font-medium cursor-pointer"
              >
                标记已懂并检查解锁习题
              </button>
            </div>
          ) : !revealed ? (
            <div className="pt-5 border-t border-[var(--line-hairline)] flex justify-end">
              <button
                type="button"
                onClick={() => setRevealed(true)}
                className="mf-btn px-6 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-body font-medium cursor-pointer"
              >
                显示答案 (Space)
              </button>
            </div>
          ) : (
            <div className="mf-reveal pt-6 border-t border-[var(--line-hairline)] space-y-6">
              <div className="space-y-2">
                <h2 className="type-heading">参考答案与题解</h2>
                <MarkdownMath content={currentNode.answer_md || '暂无背面内容'} revealCloze />
              </div>

              {currentNode.type === 'exercise' && (
                <div className="flex flex-wrap items-center gap-3 type-sm text-[var(--ink-secondary)]">
                  <span>本次完成方式</span>
                  <div className="mf-segmented" role="radiogroup" aria-label="解题方式">
                    <button
                      type="button"
                      role="radio"
                      aria-pressed={effortMode === 'solo'}
                      onClick={() => setEffortMode('solo')}
                      className="mf-segmented-item"
                    >
                      独立完成 (+5 分)
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-pressed={effortMode === 'guided'}
                      onClick={() => setEffortMode('guided')}
                      className="mf-segmented-item"
                    >
                      参考题解复盘 (+3 分)
                    </button>
                  </div>
                </div>
              )}

              {/* Connected 4-step FSRS rating strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 border border-[var(--line-strong)] rounded-lg overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-[var(--line-hairline)]">
                {(
                  [
                    { r: 1, label: '1 · 不会', sub: '需重学', tone: 'text-[var(--danger-ink)] hover:bg-[var(--danger-bg)]' },
                    { r: 2, label: '2 · 费力', sub: '勉强回忆', tone: 'text-[var(--warn-ink)] hover:bg-[var(--warn-bg)]' },
                    { r: 3, label: '3 · 良好', sub: '正常掌握', tone: 'text-[var(--accent-ink)] hover:bg-[var(--accent-tint)] font-semibold' },
                    { r: 4, label: '4 · 轻松', sub: '大幅拉长', tone: 'text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)]' },
                  ] as const
                ).map((b) => (
                  <button
                    key={b.r}
                    type="button"
                    disabled={submitting}
                    onClick={() => void submitFsrs(b.r)}
                    className={`mf-btn py-3 px-2 text-center bg-[var(--bg-surface)] disabled:opacity-40 cursor-pointer ${b.tone}`}
                  >
                    <div className="type-sm font-medium">{b.label}</div>
                    <div className="type-sm text-[var(--ink-tertiary)]">{b.sub}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </article>
      )}

      {/* Non-blocking Wrong-Cause Backtrack Modal */}
      {backtrackNode && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="mf-reveal w-full max-w-lg rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="type-heading">错题反溯前置概念</h2>
              <button
                type="button"
                onClick={() => setBacktrackNode(null)}
                className="mf-btn type-sm text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                跳过
              </button>
            </div>
            <p className="type-sm text-[var(--ink-secondary)]">
              勾选需要拉回队列并提权 +15（持续 7 天）的前置概念，也可顺手拟一张错因卡送入待审区。
            </p>
            <div className="divide-y divide-[var(--line-hairline)] border border-[var(--line-hairline)] rounded-lg">
              {(backtrackNode.prerequisites ?? []).map((p) => (
                <label
                  key={p.id}
                  className="flex items-center gap-2.5 px-3 py-2.5 type-sm text-[var(--ink-primary)] cursor-pointer hover:bg-[var(--bg-subtle)]"
                >
                  <input
                    type="checkbox"
                    checked={btTopics.includes(p.id)}
                    onChange={(e) =>
                      setBtTopics((prev) =>
                        e.target.checked ? [...prev, p.id] : prev.filter((x) => x !== p.id),
                      )
                    }
                  />
                  <span>{p.title}</span>
                </label>
              ))}
            </div>
            <input
              value={btNote}
              onChange={(e) => setBtNote(e.target.value)}
              placeholder="一句错因复盘（可选）"
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 type-sm text-[var(--ink-primary)]"
            />
            <div className="pt-2 border-t border-[var(--line-hairline)] space-y-2 type-sm">
              <div className="font-medium text-[var(--ink-primary)]">可选：拟 1 张错因草稿卡进待审区</div>
              <input
                value={btDraftTitle}
                onChange={(e) => setBtDraftTitle(e.target.value)}
                placeholder="草稿卡标题"
                className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
              />
              <textarea
                rows={2}
                value={btDraftFront}
                onChange={(e) => setBtDraftFront(e.target.value)}
                placeholder="正面问题（留空则不建卡）"
                className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 font-code text-[var(--ink-primary)]"
              />
              <textarea
                rows={2}
                value={btDraftBack}
                onChange={(e) => setBtDraftBack(e.target.value)}
                placeholder="背面答案"
                className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 font-code text-[var(--ink-primary)]"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBacktrackNode(null)}
                className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
              >
                跳过
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmBacktrack()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                确认反溯
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
