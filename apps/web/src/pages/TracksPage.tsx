import { useEffect, useState } from 'react';
import { FileUp, Lock, Plus, Unlock } from 'lucide-react';
import { memoApi, newOpId } from '../lib/api';
import type { ChapterItem, DocumentItem, NodeItem, TrackItem } from '../lib/types';

interface TracksPageProps {
  tracks: TrackItem[];
  selectedTrackId: string | null;
  currentChapterId: string | null;
  onSelectTrack: (trackId: string) => void;
  onSetCurrentChapter: (chapterId: string | null) => void;
  onOpenDocument: (doc: DocumentItem, page?: number) => void;
  onRefreshAll: () => void;
  onToast: (msg: string) => void;
}

type ContentFilter = 'all' | 'docs' | 'topic' | 'exercise' | 'item';

const NODE_TYPE_ZH: Record<string, string> = {
  topic: '概念切片',
  exercise: '实践习题',
  item: '原子闪卡',
};

const STATUS_ZH: Record<string, string> = {
  active: '学习中',
  understood: '已懂',
  digested: '已归档',
  locked: '待解锁',
  draft: '待审草稿',
  suspended: '已暂停',
};

export function TracksPage({
  tracks,
  selectedTrackId,
  currentChapterId,
  onSelectTrack,
  onSetCurrentChapter,
  onOpenDocument,
  onRefreshAll,
  onToast,
}: TracksPageProps) {
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [activeChapterFilter, setActiveChapterFilter] = useState<string | null>(null);
  const [contentFilter, setContentFilter] = useState<ContentFilter>('all');
  const [blockingDetail, setBlockingDetail] = useState<{
    exerciseTitle: string;
    prereqs: Array<{ id: string; title: string; status: string }>;
  } | null>(null);

  // Modals
  const [showNewTrack, setShowNewTrack] = useState(false);
  const [trackName, setTrackName] = useState('');
  const [trackColor, setTrackColor] = useState('#1b7a43');

  const [showNewChapter, setShowNewChapter] = useState(false);
  const [chTitle, setChTitle] = useState('');
  const [chDocId, setChDocId] = useState('');
  const [chStart, setChStart] = useState('1');
  const [chEnd, setChEnd] = useState('1');

  const [newNodeType, setNewNodeType] = useState<'topic' | 'exercise' | 'item' | null>(null);
  const [nodeTitle, setNodeTitle] = useState('');
  const [nodeContent, setNodeContent] = useState('');
  const [nodeAnswer, setNodeAnswer] = useState('');
  const [nodeSourceRef, setNodeSourceRef] = useState('');
  const [nodeSourceUrl, setNodeSourceUrl] = useState('');
  const [nodePriority, setNodePriority] = useState(75);
  const [selectedPrereqIds, setSelectedPrereqIds] = useState<string[]>([]);

  const trackId = selectedTrackId ?? tracks[0]?.id ?? null;
  const activeTrack = tracks.find((t) => t.id === trackId) ?? null;

  async function loadTrackContent(tid: string) {
    try {
      const [chRes, docRes, nodeRes] = await Promise.all([
        memoApi.listChapters(tid),
        memoApi.listDocuments(tid),
        memoApi.listNodes({ trackId: tid }),
      ]);
      setChapters(chRes.chapters);
      setDocuments(docRes.documents);
      setNodes(nodeRes.nodes);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    if (trackId) {
      void loadTrackContent(trackId);
    } else {
      setChapters([]);
      setDocuments([]);
      setNodes([]);
    }
  }, [trackId]);

  const trackTopics = nodes.filter((n) => n.type === 'topic');
  const chapterNodes = activeChapterFilter ? nodes.filter((n) => n.chapter_id === activeChapterFilter) : nodes;
  const filteredNodes =
    contentFilter === 'all' || contentFilter === 'docs'
      ? chapterNodes
      : chapterNodes.filter((n) => n.type === contentFilter);

  async function handleCreateTrack() {
    if (!trackName.trim()) return;
    try {
      const res = await memoApi.createTrack(newOpId('trk'), { name: trackName.trim(), color: trackColor });
      setTrackName('');
      setShowNewTrack(false);
      onRefreshAll();
      onSelectTrack(res.result.id);
      onToast(`已创建学科「${res.result.name}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateChapter() {
    if (!trackId || !chTitle.trim()) return;
    try {
      await memoApi.createChapter(newOpId('ch'), {
        trackId,
        title: chTitle.trim(),
        documentId: chDocId || null,
        pageStart: chDocId ? Number(chStart) || 1 : null,
        pageEnd: chDocId ? Number(chEnd) || 1 : null,
      });
      setChTitle('');
      setShowNewChapter(false);
      await loadTrackContent(trackId);
      onRefreshAll();
      onToast('已创建章节');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleImportDoc() {
    if (!trackId) {
      onToast('请先创建一个学科再导入文档');
      return;
    }
    try {
      const res = await memoApi.pickAndImportDocument(trackId);
      if (res.cancelled) return;
      if (res.result) {
        onToast(`已导入文档「${res.result.title}」`);
        await loadTrackContent(trackId);
        onRefreshAll();
        onOpenDocument(res.result, 1);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateNode() {
    if (!trackId || !newNodeType || !nodeTitle.trim()) return;
    try {
      const res = await memoApi.createNode(newOpId('nod'), {
        type: newNodeType,
        trackId,
        chapterId: activeChapterFilter,
        title: nodeTitle.trim(),
        contentMd: nodeContent,
        answerMd: nodeAnswer,
        sourceCodeRef: nodeSourceRef.trim() || null,
        sourceUrl: nodeSourceUrl.trim() || null,
        priority: nodePriority,
        prerequisiteTopicIds: newNodeType === 'exercise' ? selectedPrereqIds : undefined,
      });
      setNewNodeType(null);
      setNodeTitle('');
      setNodeContent('');
      setNodeAnswer('');
      setNodeSourceRef('');
      setNodeSourceUrl('');
      setSelectedPrereqIds([]);
      await loadTrackContent(trackId);
      onRefreshAll();
      onToast(
        res.result.status === 'locked'
          ? '已创建习题，待前置概念全部标记已懂后自动解锁'
          : `已创建${NODE_TYPE_ZH[newNodeType]}「${res.result.title}」`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleManualUnlock(exId: string) {
    try {
      await memoApi.unlockExercise(newOpId('unlock'), exId);
      if (trackId) await loadTrackContent(trackId);
      onRefreshAll();
      onToast('已手动提前解锁该习题');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleInspectLocked(ex: NodeItem) {
    try {
      const detail = await memoApi.getNode(ex.id);
      const blocking = (detail.prerequisites ?? []).filter(
        (p) => p.status !== 'understood' && p.status !== 'digested',
      );
      setBlockingDetail({ exerciseTitle: ex.title, prereqs: blocking });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-8 items-start">
      {/* Left Rail: Flat Track List + Chapter Path Tree (Zero Nested Card Cages) */}
      <aside className="lg:border-r lg:border-[var(--line-hairline)] lg:pr-6 space-y-8">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="type-heading">学科主线</h2>
            <button
              type="button"
              onClick={() => setShowNewTrack(true)}
              className="mf-btn inline-flex items-center gap-1 type-sm font-medium text-[var(--accent-ink)] hover:underline underline-offset-4 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> 新建
            </button>
          </div>

          {tracks.length === 0 ? (
            <p className="type-sm text-[var(--ink-secondary)]">
              尚未建立学科。点击“新建”添加如 C 语言核心或线性代数。
            </p>
          ) : (
            <div className="space-y-1">
              {tracks.map((t) => {
                const selected = t.id === trackId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      onSelectTrack(t.id);
                      setActiveChapterFilter(null);
                    }}
                    className={`mf-btn w-full text-left pl-3 pr-2 py-2.5 rounded-r-md border-l-2 cursor-pointer ${
                      selected
                        ? 'border-l-[var(--accent)] bg-[var(--accent-tint)]'
                        : 'border-l-transparent hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <div className="type-body font-medium text-[var(--ink-primary)] truncate">{t.name}</div>
                    <div className="type-sm text-[var(--ink-secondary)] tabular">
                      概念 {t.stats.topicsDone}/{t.stats.topicsTotal} · 习题 {t.stats.exercisesActive} 活
                      {t.stats.exercisesLocked > 0 ? ` / ${t.stats.exercisesLocked} 锁` : ''}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {trackId && (
          <div className="pt-6 border-t border-[var(--line-hairline)] space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="type-heading">章节路径</h2>
              <button
                type="button"
                onClick={() => setShowNewChapter(true)}
                className="mf-btn type-sm font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                + 手工建章
              </button>
            </div>

            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setActiveChapterFilter(null)}
                className={`mf-btn w-full text-left px-3 py-2 rounded-md type-sm cursor-pointer tabular ${
                  activeChapterFilter === null
                    ? 'bg-[var(--bg-subtle)] font-semibold text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)]'
                }`}
              >
                全部章节 ({nodes.length})
              </button>

              {chapters.map((ch) => {
                const isMain = currentChapterId === ch.id;
                const linkedDoc = documents.find((d) => d.id === ch.document_id);
                return (
                  <div
                    key={ch.id}
                    className={`px-3 py-2.5 rounded-md space-y-1 ${
                      activeChapterFilter === ch.id ? 'bg-[var(--bg-subtle)]' : 'hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveChapterFilter(ch.id)}
                        className="text-left type-sm font-medium text-[var(--ink-primary)] hover:text-[var(--accent-ink)] truncate cursor-pointer"
                      >
                        {ch.title}
                      </button>
                      <button
                        type="button"
                        onClick={() => onSetCurrentChapter(isMain ? null : ch.id)}
                        className={`type-sm shrink-0 cursor-pointer ${
                          isMain
                            ? 'font-semibold text-[var(--accent-ink)]'
                            : 'text-[var(--ink-tertiary)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        {isMain ? '主线' : '设为主线'}
                      </button>
                    </div>
                    <div className="flex items-center justify-between type-sm text-[var(--ink-secondary)] tabular">
                      <span>
                        已懂 {ch.stats.topicsUnderstood}/{ch.stats.topicsTotal}
                      </span>
                      {linkedDoc && ch.page_start && (
                        <button
                          type="button"
                          onClick={() => onOpenDocument(linkedDoc, ch.page_start ?? 1)}
                          className="text-[var(--accent-ink)] hover:underline cursor-pointer"
                        >
                          P.{ch.page_start}~{ch.page_end}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </aside>

      {/* Right Main Canvas */}
      <div className="min-w-0 space-y-6">
        {!activeTrack ? (
          <div className="py-12 space-y-4 max-w-lg">
            <h1 className="type-page-title">建立你的第一条学科路径</h1>
            <p className="type-body text-[var(--ink-secondary)]">
              按课程组织教材 PDF、概念切片、配套习题与原子闪卡，保持看书与刷题的顺序连贯。
            </p>
            <button
              type="button"
              onClick={() => setShowNewTrack(true)}
              className="mf-btn px-5 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-body font-medium cursor-pointer"
            >
              新建学科主线
            </button>
          </div>
        ) : (
          <>
            {/* Track Masthead + Single Primary CTA */}
            <div className="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-[var(--line-hairline)]">
              <div className="space-y-1">
                <h1 className="type-page-title">{activeTrack.name}</h1>
                <p className="type-sm text-[var(--ink-secondary)] tabular">
                  文档 {documents.length} 份 · 概念 {activeTrack.stats.topicsDone}/{activeTrack.stats.topicsTotal} · 习题{' '}
                  {activeTrack.stats.exercisesActive} 可做 / {activeTrack.stats.exercisesLocked} 待解锁 · 闪卡{' '}
                  {activeTrack.stats.itemsActive} 张
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleImportDoc()}
                className="mf-btn inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                <FileUp className="w-4 h-4" /> 导入教材或源码
              </button>
            </div>

            {/* Connected Segmented Filter + Inline Create Links */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="mf-segmented max-w-full overflow-x-auto" role="tablist" aria-label="筛选学科内容">
                {(
                  [
                    { k: 'all', label: `全部 (${chapterNodes.length})` },
                    { k: 'docs', label: `教材文档 (${documents.length})` },
                    { k: 'topic', label: '概念切片' },
                    { k: 'exercise', label: '实践习题' },
                    { k: 'item', label: '原子闪卡' },
                  ] as const
                ).map((tabItem) => (
                  <button
                    key={tabItem.k}
                    type="button"
                    role="tab"
                    aria-selected={contentFilter === tabItem.k}
                    onClick={() => setContentFilter(tabItem.k)}
                    className="mf-segmented-item whitespace-nowrap tabular"
                  >
                    {tabItem.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-4 type-sm">
                <button
                  type="button"
                  onClick={() => setNewNodeType('topic')}
                  className="mf-btn font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  + 新建概念
                </button>
                <button
                  type="button"
                  onClick={() => setNewNodeType('exercise')}
                  className="mf-btn font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  + 新建习题
                </button>
                <button
                  type="button"
                  onClick={() => setNewNodeType('item')}
                  className="mf-btn font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  + 新建闪卡
                </button>
              </div>
            </div>

            {/* Documents Section (shown in 'all' and 'docs') */}
            {(contentFilter === 'all' || contentFilter === 'docs') && documents.length > 0 && (
              <section className="space-y-2">
                <h2 className="type-heading">教材与源码</h2>
                <div className="divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)]">
                  {documents.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => onOpenDocument(d, d.last_page)}
                      className="mf-btn w-full text-left py-3.5 px-2 hover:bg-[var(--bg-subtle)] flex items-center justify-between gap-4 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="type-body font-medium text-[var(--ink-primary)] truncate">{d.title}</div>
                        <div className="type-sm text-[var(--ink-secondary)] tabular">
                          {d.file_ext.toUpperCase()} · 已读至第 {d.last_page} / {d.total_pages} 页
                        </div>
                      </div>
                      <span className="type-sm font-medium text-[var(--accent-ink)] shrink-0">继续阅读</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Nodes Ledger (flat architectural rows, zero decorative pills) */}
            {contentFilter !== 'docs' && (
              <section className="space-y-2">
                <h2 className="type-heading">学习节点</h2>
                {filteredNodes.length === 0 ? (
                  <p className="type-sm text-[var(--ink-secondary)] py-6 border-t border-[var(--line-hairline)]">
                    当前筛选下暂无学习节点。可直接导入 PDF 划词摘录，或在右上方新建概念、习题与闪卡。
                  </p>
                ) : (
                  <div className="divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)]">
                    {filteredNodes.map((n) => (
                      <div
                        key={n.id}
                        className="py-3.5 px-2 flex flex-wrap items-center justify-between gap-3 hover:bg-[var(--bg-hover)]"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="type-body font-medium text-[var(--ink-primary)]">
                            {n.source_code_ref ? `${n.source_code_ref} · ` : ''}
                            {n.title}
                          </div>
                          <div className="type-sm text-[var(--ink-secondary)] tabular">
                            <span>{NODE_TYPE_ZH[n.type] ?? n.type}</span>
                            <span> · </span>
                            <span
                              className={
                                n.status === 'locked'
                                  ? 'text-[var(--warn-ink)] font-medium'
                                  : n.status === 'understood' || n.status === 'digested'
                                    ? 'text-[var(--accent-ink)] font-medium'
                                    : ''
                              }
                            >
                              {STATUS_ZH[n.status] ?? n.status}
                            </span>
                            <span> · 优先级 {n.priority}</span>
                            {n.priority_boost > 0 && (
                              <span className="text-[var(--danger-ink)] font-medium">
                                {' '}
                                (错题提权 +{n.priority_boost})
                              </span>
                            )}
                            <span> · 已复习 {n.reps} 次</span>
                            {n.is_leech === 1 && (
                              <span className="text-[var(--warn-ink)] font-medium"> · 顽固错卡</span>
                            )}
                          </div>
                        </div>

                        {n.status === 'locked' && (
                          <div className="flex items-center gap-4 type-sm shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleInspectLocked(n)}
                              className="mf-btn inline-flex items-center gap-1 text-[var(--warn-ink)] hover:underline underline-offset-4 cursor-pointer"
                            >
                              <Lock className="w-3.5 h-3.5" /> 缺少前置
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleManualUnlock(n.id)}
                              className="mf-btn inline-flex items-center gap-1 font-medium text-[var(--accent-ink)] hover:underline underline-offset-4 cursor-pointer"
                            >
                              <Unlock className="w-3.5 h-3.5" /> 手动解锁
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>

      {/* Modal: New Track */}
      {showNewTrack && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setShowNewTrack(false)}
        >
          <div
            className="mf-reveal w-full max-w-sm rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="type-heading">新建学科主线</h2>
            <input
              autoFocus
              value={trackName}
              onChange={(e) => setTrackName(e.target.value)}
              placeholder="例如：C 语言核心、线性代数"
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2.5 type-body text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
            />
            <div className="flex items-center gap-2.5 type-sm text-[var(--ink-secondary)]">
              <span>识别色</span>
              {['#1b7a43', '#2563eb', '#7c3aed', '#b45309', '#be123c'].map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`选择颜色 ${c}`}
                  onClick={() => setTrackColor(c)}
                  className={`w-6 h-6 rounded-full border-2 cursor-pointer ${
                    trackColor === c ? 'border-[var(--ink-primary)] scale-110' : 'border-transparent'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowNewTrack(false)}
                className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleCreateTrack()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                创建学科
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: New Chapter */}
      {showNewChapter && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setShowNewChapter(false)}
        >
          <div
            className="mf-reveal w-full max-w-md rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="type-heading">手工新建章节</h2>
            <input
              autoFocus
              value={chTitle}
              onChange={(e) => setChTitle(e.target.value)}
              placeholder="例如：第 5 章 指针与数组"
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2.5 type-body text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
            />
            <select
              value={chDocId}
              onChange={(e) => setChDocId(e.target.value)}
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 type-sm text-[var(--ink-primary)]"
            >
              <option value="">不绑定教材文档</option>
              {documents.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.title}（共 {d.total_pages} 页）
                </option>
              ))}
            </select>
            {chDocId && (
              <div className="grid grid-cols-2 gap-3 type-sm">
                <label className="space-y-1">
                  <span className="text-[var(--ink-secondary)]">起始物理页</span>
                  <input
                    type="number"
                    min={1}
                    value={chStart}
                    onChange={(e) => setChStart(e.target.value)}
                    className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[var(--ink-secondary)]">结束物理页</span>
                  <input
                    type="number"
                    min={1}
                    value={chEnd}
                    onChange={(e) => setChEnd(e.target.value)}
                    className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 tabular text-[var(--ink-primary)]"
                  />
                </label>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowNewChapter(false)}
                className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleCreateChapter()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                保存章节
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: New Topic / Exercise / Item */}
      {newNodeType && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setNewNodeType(null)}
        >
          <div
            className="mf-reveal w-full max-w-lg rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="type-heading">新建{NODE_TYPE_ZH[newNodeType]}</h2>
            <input
              autoFocus
              value={nodeTitle}
              onChange={(e) => setNodeTitle(e.target.value)}
              placeholder="标题"
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2.5 type-body text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
            />
            <textarea
              rows={4}
              value={nodeContent}
              onChange={(e) => setNodeContent(e.target.value)}
              placeholder={
                newNodeType === 'item'
                  ? '正面问题（支持 $LaTeX$、代码块、{{c1::挖空}}）'
                  : newNodeType === 'exercise'
                    ? '题面要点、证明目标或 C 语言实现要求'
                    : '概念推导笔记（Markdown + $LaTeX$）'
              }
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2.5 type-sm font-code text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
            />
            {newNodeType !== 'topic' && (
              <textarea
                rows={3}
                value={nodeAnswer}
                onChange={(e) => setNodeAnswer(e.target.value)}
                placeholder={newNodeType === 'exercise' ? '参考思路、关键代码或边界条件' : '标准答案'}
                className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2.5 type-sm font-code text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
              />
            )}
            {newNodeType === 'exercise' && (
              <>
                <div className="grid grid-cols-2 gap-3 type-sm">
                  <input
                    value={nodeSourceRef}
                    onChange={(e) => setNodeSourceRef(e.target.value)}
                    placeholder="题号（如 P3372）"
                    className="rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
                  />
                  <input
                    value={nodeSourceUrl}
                    onChange={(e) => setNodeSourceUrl(e.target.value)}
                    placeholder="题面链接（可选）"
                    className="rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
                  />
                </div>
                {trackTopics.length > 0 && (
                  <div className="space-y-1.5 type-sm">
                    <span className="text-[var(--ink-secondary)]">绑定前置概念（全部已懂后自动解锁）：</span>
                    <div className="max-h-32 overflow-y-auto divide-y divide-[var(--line-hairline)] border border-[var(--line-hairline)] rounded-lg">
                      {trackTopics.map((tp) => (
                        <label
                          key={tp.id}
                          className="flex items-center gap-2.5 px-3 py-2 text-[var(--ink-primary)] cursor-pointer hover:bg-[var(--bg-subtle)]"
                        >
                          <input
                            type="checkbox"
                            checked={selectedPrereqIds.includes(tp.id)}
                            onChange={(e) =>
                              setSelectedPrereqIds((prev) =>
                                e.target.checked ? [...prev, tp.id] : prev.filter((x) => x !== tp.id),
                              )
                            }
                          />
                          <span className="truncate flex-1">{tp.title}</span>
                          <span className="text-[var(--ink-tertiary)]">{STATUS_ZH[tp.status] ?? tp.status}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 type-sm text-[var(--ink-secondary)]">
                优先级
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={nodePriority}
                  onChange={(e) => setNodePriority(Number(e.target.value) || 75)}
                  className="w-20 rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-2.5 py-1.5 tabular text-[var(--ink-primary)]"
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setNewNodeType(null)}
                  className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateNode()}
                  className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Blocking Prerequisite Detail */}
      {blockingDetail && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setBlockingDetail(null)}
        >
          <div
            className="mf-reveal w-full max-w-md rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="type-heading">习题尚未解锁</h2>
            <p className="type-sm text-[var(--ink-secondary)]">
              「{blockingDetail.exerciseTitle}」依赖的前置概念尚未全部标记为已懂：
            </p>
            <ul className="divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)] type-sm">
              {blockingDetail.prereqs.map((p) => (
                <li key={p.id} className="py-2.5 flex justify-between gap-3">
                  <span className="text-[var(--ink-primary)]">{p.title}</span>
                  <span className="text-[var(--warn-ink)]">{STATUS_ZH[p.status] ?? p.status}</span>
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setBlockingDetail(null)}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] text-white type-sm font-medium cursor-pointer"
              >
                知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
