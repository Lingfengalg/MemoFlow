import { useEffect, useState } from 'react';
import {
  BookOpen,
  Code2,
  FileUp,
  FolderPlus,
  Layers,
  Lock,
  Plus,
  Unlock,
} from 'lucide-react';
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
  const [blockingDetail, setBlockingDetail] = useState<{ exerciseTitle: string; prereqs: Array<{ id: string; title: string; status: string }> } | null>(null);

  // Quick creation modals
  const [showNewTrack, setShowNewTrack] = useState(false);
  const [trackName, setTrackName] = useState('');
  const [trackColor, setTrackColor] = useState('#30a14e');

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
  const visibleNodes = activeChapterFilter
    ? nodes.filter((n) => n.chapter_id === activeChapterFilter)
    : nodes;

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
      onToast('请先创建一个学科再导入教材文档');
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
          ? '已创建习题（等待前置概念全部标记已懂后自动解锁）'
          : `已创建 ${newNodeType}「${res.result.title}」`,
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
    <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Left 4 cols: Tracks & Chapters */}
      <div className="lg:col-span-4 space-y-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-100">学科主线 (Tracks)</h2>
            <button
              type="button"
              onClick={() => setShowNewTrack(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-xs text-white cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> 新建学科
            </button>
          </div>
          {tracks.length === 0 ? (
            <p className="text-xs text-slate-500 py-3">
              还没有学科。点击“新建学科”创建如「C 语言核心」或「线性代数」。
            </p>
          ) : (
            <div className="space-y-1.5">
              {tracks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    onSelectTrack(t.id);
                    setActiveChapterFilter(null);
                  }}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border transition cursor-pointer ${
                    t.id === trackId
                      ? 'border-emerald-500/60 bg-emerald-950/35'
                      : 'border-slate-800 bg-slate-950/60 hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-slate-100 flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: t.color }} />
                      {t.name}
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">P{t.default_priority}</span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1 font-mono">
                    概念 {t.stats.topicsDone}/{t.stats.topicsTotal} · 习题 {t.stats.exercisesActive}活/{t.stats.exercisesLocked}锁 · 闪卡 {t.stats.itemsActive}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {trackId && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">章节路径 (Chapters)</h2>
              <button
                type="button"
                onClick={() => setShowNewChapter(true)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" /> 手工建章
              </button>
            </div>

            <button
              type="button"
              onClick={() => setActiveChapterFilter(null)}
              className={`w-full text-left px-3 py-2 rounded-lg text-xs cursor-pointer ${
                activeChapterFilter === null
                  ? 'bg-slate-800 text-emerald-300 font-medium'
                  : 'text-slate-400 hover:bg-slate-800/50'
              }`}
            >
              全部章节 ({nodes.length} 节点)
            </button>

            <div className="space-y-1.5">
              {chapters.map((ch) => {
                const isMain = currentChapterId === ch.id;
                const linkedDoc = documents.find((d) => d.id === ch.document_id);
                return (
                  <div
                    key={ch.id}
                    className={`rounded-lg border p-2.5 space-y-1.5 ${
                      activeChapterFilter === ch.id
                        ? 'border-emerald-500/60 bg-slate-950'
                        : 'border-slate-800 bg-slate-950/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveChapterFilter(ch.id)}
                        className="text-left text-xs font-medium text-slate-100 hover:text-emerald-300 truncate cursor-pointer"
                      >
                        {ch.title}
                      </button>
                      <button
                        type="button"
                        onClick={() => onSetCurrentChapter(isMain ? null : ch.id)}
                        className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 cursor-pointer ${
                          isMain
                            ? 'bg-emerald-600 text-white'
                            : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {isMain ? '当前主线' : '设为主线'}
                      </button>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono">
                      <span>
                        已懂 {ch.stats.topicsUnderstood}/{ch.stats.topicsTotal} · 题 {ch.stats.exercisesActive}/{ch.stats.exercisesLocked}锁
                      </span>
                      {linkedDoc && ch.page_start && (
                        <button
                          type="button"
                          onClick={() => onOpenDocument(linkedDoc, ch.page_start ?? 1)}
                          className="text-emerald-400 hover:underline cursor-pointer"
                        >
                          P.{ch.page_start}–{ch.page_end}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Right 8 cols: Documents & Three-Track Nodes */}
      <div className="lg:col-span-8 space-y-5">
        {!trackId ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-10 text-center text-sm text-slate-400">
            请先在左侧创建一个学科，然后导入教材 PDF / C 源码或新建概念切片与实践习题。
          </div>
        ) : (
          <>
            {/* Documents Strip */}
            <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-100">教材与代码文档 ({documents.length})</h2>
                <button
                  type="button"
                  onClick={() => void handleImportDoc()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                >
                  <FileUp className="w-3.5 h-3.5" /> 导入 PDF / Markdown / C 源码
                </button>
              </div>
              {documents.length === 0 ? (
                <p className="text-xs text-slate-500">
                  支持文字版/扫描版 PDF、Markdown、C/C++ 源码与 TXT，纯离线存储在本机 Blob 库中。
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {documents.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => onOpenDocument(d, d.last_page)}
                      className="text-left rounded-lg border border-slate-800 bg-slate-950/70 hover:border-emerald-500/50 p-3 flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-slate-100 truncate">{d.title}</div>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                          .{d.file_ext} · 读至第 {d.last_page}/{d.total_pages} 页
                        </div>
                      </div>
                      <span className="text-[11px] text-emerald-400 shrink-0">打开阅读 →</span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Nodes List */}
            <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-100">
                  三轨知识节点 ({visibleNodes.length})
                </h2>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewNodeType('topic')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-xs text-emerald-300 cursor-pointer"
                  >
                    <BookOpen className="w-3.5 h-3.5" /> + 概念切片
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewNodeType('exercise')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-xs text-violet-300 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5" /> + 实践习题
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewNodeType('item')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-xs text-sky-300 cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5" /> + 原子闪卡
                  </button>
                </div>
              </div>

              {visibleNodes.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">当前筛选下暂无节点</p>
              ) : (
                <div className="divide-y divide-slate-800/80">
                  {visibleNodes.map((n) => (
                    <div key={n.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`text-[10px] font-mono uppercase px-1.5 py-0.5 rounded ${
                              n.type === 'topic'
                                ? 'bg-emerald-950 text-emerald-300'
                                : n.type === 'exercise'
                                  ? 'bg-violet-950 text-violet-300'
                                  : 'bg-sky-950 text-sky-300'
                            }`}
                          >
                            {n.type}
                          </span>
                          {n.source_code_ref && (
                            <span className="text-[11px] font-mono text-amber-300">{n.source_code_ref}</span>
                          )}
                          <span className="text-sm text-slate-100 font-medium truncate">{n.title}</span>
                          {n.priority_boost > 0 && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-950 text-rose-300 border border-rose-700/50">
                              错题提权 +{n.priority_boost}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500">
                          P{n.priority} · 状态：{n.status} · 复习 {n.reps} 次
                          {n.is_leech === 1 ? ' · [顽固卡 Leech]' : ''}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 text-xs">
                        {n.status === 'locked' && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleInspectLocked(n)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 cursor-pointer"
                            >
                              <Lock className="w-3 h-3" /> 查看缺少前置
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleManualUnlock(n.id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-800/70 hover:bg-emerald-700 text-emerald-100 cursor-pointer"
                            >
                              <Unlock className="w-3 h-3" /> 手动解锁
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {/* Modal: New Track */}
      {showNewTrack && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={() => setShowNewTrack(false)}>
          <div className="w-full max-w-sm rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-slate-100">新建学科主线</h3>
            <input
              autoFocus
              value={trackName}
              onChange={(e) => setTrackName(e.target.value)}
              placeholder="如：C 语言核心 / 线性代数"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100"
            />
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span>主题色</span>
              {['#30a14e', '#38bdf8', '#a78bfa', '#f59e0b', '#fb7185'].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setTrackColor(c)}
                  className={`w-6 h-6 rounded-full border-2 cursor-pointer ${trackColor === c ? 'border-white' : 'border-transparent'}`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowNewTrack(false)} className="px-3 py-1.5 rounded bg-slate-800 text-xs text-slate-300 cursor-pointer">
                取消
              </button>
              <button type="button" onClick={() => void handleCreateTrack()} className="px-4 py-1.5 rounded bg-emerald-600 text-xs text-white font-medium cursor-pointer">
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: New Chapter */}
      {showNewChapter && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={() => setShowNewChapter(false)}>
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-slate-100">手工新建章节</h3>
            <input
              autoFocus
              value={chTitle}
              onChange={(e) => setChTitle(e.target.value)}
              placeholder="章节标题，如：第 5 章 指针与数组"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100"
            />
            <select
              value={chDocId}
              onChange={(e) => setChDocId(e.target.value)}
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-2 text-slate-100"
            >
              <option value="">不绑定教材文档</option>
              {documents.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.title} ({d.total_pages} 页)
                </option>
              ))}
            </select>
            {chDocId && (
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-slate-400">起始物理页</span>
                  <input type="number" min={1} value={chStart} onChange={(e) => setChStart(e.target.value)} className="w-full rounded bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">结束物理页</span>
                  <input type="number" min={1} value={chEnd} onChange={(e) => setChEnd(e.target.value)} className="w-full rounded bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100" />
                </label>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowNewChapter(false)} className="px-3 py-1.5 rounded bg-slate-800 text-slate-300 cursor-pointer">
                取消
              </button>
              <button type="button" onClick={() => void handleCreateChapter()} className="px-4 py-1.5 rounded bg-emerald-600 text-white font-medium cursor-pointer">
                保存章节
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: New Topic / Exercise / Item */}
      {newNodeType && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={() => setNewNodeType(null)}>
          <div className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-slate-100">
              新建 {newNodeType === 'topic' ? '概念切片 (Topic)' : newNodeType === 'exercise' ? '实践习题 (Exercise)' : '原子闪卡 (Item)'}
            </h3>
            <input
              autoFocus
              value={nodeTitle}
              onChange={(e) => setNodeTitle(e.target.value)}
              placeholder="节点标题"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100"
            />
            <textarea
              rows={4}
              value={nodeContent}
              onChange={(e) => setNodeContent(e.target.value)}
              placeholder={
                newNodeType === 'item'
                  ? '卡片正面问题（支持 $LaTeX$、代码块、{{c1::挖空}}）'
                  : newNodeType === 'exercise'
                    ? '题面要点 / 证明目标 / C 语言实现要求'
                    : '概念推导笔记（Markdown + $LaTeX$）'
              }
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
            />
            {newNodeType !== 'topic' && (
              <textarea
                rows={3}
                value={nodeAnswer}
                onChange={(e) => setNodeAnswer(e.target.value)}
                placeholder={newNodeType === 'exercise' ? '参考思路 / 关键代码 / 边界条件' : '标准答案'}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
              />
            )}
            {newNodeType === 'exercise' && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={nodeSourceRef}
                    onChange={(e) => setNodeSourceRef(e.target.value)}
                    placeholder="题号（如 P3372 / 3.2-5）"
                    className="rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100 font-mono"
                  />
                  <input
                    value={nodeSourceUrl}
                    onChange={(e) => setNodeSourceUrl(e.target.value)}
                    placeholder="OJ 链接（可选）"
                    className="rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-slate-100"
                  />
                </div>
                {trackTopics.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-slate-400">绑定前置概念（全部标记已懂后自动解锁此题）：</span>
                    <div className="max-h-28 overflow-y-auto space-y-1 p-2 rounded bg-slate-950 border border-slate-800">
                      {trackTopics.map((tp) => (
                        <label key={tp.id} className="flex items-center gap-2 text-slate-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={selectedPrereqIds.includes(tp.id)}
                            onChange={(e) =>
                              setSelectedPrereqIds((prev) =>
                                e.target.checked ? [...prev, tp.id] : prev.filter((x) => x !== tp.id),
                              )
                            }
                          />
                          <span className="truncate">{tp.title}</span>
                          <span className="text-[10px] font-mono text-slate-500">({tp.status})</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-slate-400">
                优先级 (0-100)
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={nodePriority}
                  onChange={(e) => setNodePriority(Number(e.target.value) || 75)}
                  className="w-16 rounded bg-slate-950 border border-slate-700 px-2 py-1 text-slate-100 font-mono"
                />
              </label>
              <div className="flex gap-2">
                <button type="button" onClick={() => setNewNodeType(null)} className="px-3 py-1.5 rounded bg-slate-800 text-slate-300 cursor-pointer">
                  取消
                </button>
                <button type="button" onClick={() => void handleCreateNode()} className="px-4 py-1.5 rounded bg-emerald-600 text-white font-medium cursor-pointer">
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Inspect Locked Exercise Prerequisites */}
      {blockingDetail && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={() => setBlockingDetail(null)}>
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-amber-300">「{blockingDetail.exerciseTitle}」尚未解锁原因</h3>
            <p className="text-slate-400">以下前置概念尚未标记为“已懂 (understood)”：</p>
            <ul className="space-y-1.5">
              {blockingDetail.prereqs.map((p) => (
                <li key={p.id} className="p-2 rounded bg-slate-950 border border-slate-800 flex justify-between">
                  <span className="text-slate-100">{p.title}</span>
                  <span className="font-mono text-amber-400">{p.status}</span>
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <button type="button" onClick={() => setBlockingDetail(null)} className="px-3 py-1.5 rounded bg-slate-800 text-slate-200 cursor-pointer">
                知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
