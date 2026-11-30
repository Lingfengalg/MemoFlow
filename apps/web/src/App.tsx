import { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  FileText,
  GraduationCap,
  Home,
  Search,
  Settings,
} from 'lucide-react';
import { isTauriRuntime, memoApi } from './lib/api';
import type {
  ChapterItem,
  DocumentItem,
  EngineStatus,
  HeatmapSummary,
  QueueMode,
  SearchHit,
  TodayQueuePayload,
  TrackItem,
} from './lib/types';
import { FocusTimer } from './components/FocusTimer';
import { SearchModal } from './components/SearchModal';
import { PdfDualReader } from './components/PdfDualReader';
import { DashboardPage } from './pages/DashboardPage';
import { TracksPage } from './pages/TracksPage';
import { StudyQueuePage } from './pages/StudyQueuePage';
import { DraftsAndSettingsPage } from './pages/DraftsAndSettingsPage';

type NavTab = 'dashboard' | 'tracks' | 'reader' | 'study' | 'settings';

export function App() {
  const [tab, setTab] = useState<NavTab>('dashboard');
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [tracks, setTracks] = useState<TrackItem[]>([]);
  const [allChapters, setAllChapters] = useState<ChapterItem[]>([]);
  const [queue, setQueue] = useState<TodayQueuePayload | null>(null);
  const [heatmap, setHeatmap] = useState<HeatmapSummary | null>(null);

  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [currentChapterId, setCurrentChapterId] = useState<string | null>(null);
  const [heatmapTrackId, setHeatmapTrackId] = useState<string | null>(null);
  const [studyMode, setStudyMode] = useState<QueueMode>('mixed');

  const [activeDoc, setActiveDoc] = useState<DocumentItem | null>(null);
  const [activeDocPage, setActiveDocPage] = useState<number | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(id);
  }, [toast]);

  const refreshCore = useCallback(async () => {
    if (!isTauriRuntime()) {
      setBootError('请在 MemoFlow 原生桌面应用中打开（受限 IPC 仅通过 Tauri Rust 桥提供）。');
      return;
    }
    try {
      const [st, trkRes, qRes, hmRes] = await Promise.all([
        memoApi.getStatus(),
        memoApi.listTracks(),
        memoApi.getTodayQueue(studyMode, undefined, currentChapterId),
        memoApi.getHeatmap(heatmapTrackId, 365),
      ]);
      setStatus(st);
      setTracks(trkRes.tracks);
      setQueue(qRes);
      setHeatmap(hmRes);
      setBootError(null);

      // Load chapters across tracks for Reader modal selector
      const chLists = await Promise.all(
        trkRes.tracks.map((t) => memoApi.listChapters(t.id).then((r) => r.chapters)),
      );
      setAllChapters(chLists.flat());
    } catch (err) {
      setBootError(err instanceof Error ? err.message : String(err));
    }
  }, [studyMode, currentChapterId, heatmapTrackId]);

  useEffect(() => {
    void refreshCore();
  }, [refreshCore]);

  // Refresh when desktop window regains focus (Section 8.2)
  useEffect(() => {
    const onFocus = () => void refreshCore();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshCore]);

  // Global Ctrl+K (search) & Esc (close modals)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setSearchOpen(true);
      } else if (e.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  function handleSelectSearchHit(hit: SearchHit) {
    setSelectedTrackId(hit.track_id);
    setTab('tracks');
    showToast(`已定位到 ${hit.type}「${hit.title}」`);
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Navigation Shell */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/90 backdrop-blur px-4 h-14 flex items-center justify-between gap-3">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 font-semibold tracking-tight text-emerald-400">
            <span className="w-2.5 h-2.5 rounded-xs bg-emerald-400 inline-block" />
            MemoFlow
          </div>
          <nav className="flex items-center gap-1 text-xs">
            {(
              [
                { id: 'dashboard', label: '今日看板', icon: Home },
                { id: 'tracks', label: '学科与章节', icon: BookOpen },
                { id: 'reader', label: '双模阅读器', icon: FileText },
                { id: 'study', label: '复习刷题', icon: GraduationCap },
                { id: 'settings', label: `待审与设置${queue?.draftsCount ? ` (${queue.draftsCount})` : ''}`, icon: Settings },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition cursor-pointer ${
                  tab === id
                    ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-500/40 font-medium'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-900'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-2.5">
          <FocusTimer activeTrackId={selectedTrackId} onChunkRecorded={() => void refreshCore()} />
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs text-slate-400 cursor-pointer"
          >
            <Search className="w-3.5 h-3.5" />
            <span>搜索</span>
            <kbd className="font-mono text-[10px] px-1 rounded bg-slate-800 text-slate-300">Ctrl+K</kbd>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 p-5">
        {bootError ? (
          <div className="max-w-xl mx-auto mt-16 rounded-xl border border-amber-700/60 bg-amber-950/30 p-6 space-y-2 text-sm text-amber-200">
            <div className="font-semibold">本机引擎连接异常（未提交任何假状态）</div>
            <div className="text-xs font-mono break-all">{bootError}</div>
            <button
              type="button"
              onClick={() => void refreshCore()}
              className="mt-2 px-3 py-1.5 rounded bg-amber-600 text-xs text-white cursor-pointer"
            >
              重试连接
            </button>
          </div>
        ) : tab === 'dashboard' ? (
          <DashboardPage
            queue={queue}
            heatmap={heatmap}
            tracks={tracks}
            heatmapTrackId={heatmapTrackId}
            onSelectHeatmapTrack={setHeatmapTrackId}
            onStartStudy={(m) => {
              setStudyMode(m);
              setTab('study');
            }}
            onGoTracks={() => setTab('tracks')}
            onGoDrafts={() => setTab('settings')}
            onRefresh={() => void refreshCore()}
            onToast={showToast}
          />
        ) : tab === 'tracks' ? (
          <TracksPage
            tracks={tracks}
            selectedTrackId={selectedTrackId}
            currentChapterId={currentChapterId}
            onSelectTrack={setSelectedTrackId}
            onSetCurrentChapter={setCurrentChapterId}
            onOpenDocument={(doc, page) => {
              setActiveDoc(doc);
              setActiveDocPage(page);
              setTab('reader');
            }}
            onRefreshAll={() => void refreshCore()}
            onToast={showToast}
          />
        ) : tab === 'reader' ? (
          activeDoc ? (
            <PdfDualReader
              document={activeDoc}
              tracks={tracks}
              chapters={allChapters}
              initialPage={activeDocPage}
              onDataChanged={() => void refreshCore()}
              onToast={showToast}
            />
          ) : (
            <div className="max-w-xl mx-auto mt-16 rounded-xl border border-slate-800 bg-slate-900/70 p-8 text-center space-y-3">
              <FileText className="w-8 h-8 text-slate-500 mx-auto" />
              <div className="text-sm text-slate-200">尚未打开文档</div>
              <p className="text-xs text-slate-400">
                请先在「学科与章节」中导入或点击任意 PDF / Markdown / C 源码文档进入双模阅读器。
              </p>
              <button
                type="button"
                onClick={() => setTab('tracks')}
                className="px-4 py-2 rounded-lg bg-emerald-600 text-xs font-medium text-white cursor-pointer"
              >
                前往学科导入文档
              </button>
            </div>
          )
        ) : tab === 'study' ? (
          <StudyQueuePage
            queue={queue}
            mode={studyMode}
            onChangeMode={setStudyMode}
            onBackDashboard={() => setTab('dashboard')}
            onRefresh={() => void refreshCore()}
            onToast={showToast}
          />
        ) : (
          <DraftsAndSettingsPage
            engineStatus={status}
            onDataChanged={() => void refreshCore()}
            onToast={showToast}
          />
        )}
      </main>

      {/* Global Search Command Palette */}
      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelectNode={handleSelectSearchHit}
      />

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-md rounded-lg border border-emerald-600/60 bg-slate-900/95 px-4 py-2.5 text-xs text-emerald-200 shadow-2xl">
          {toast}
        </div>
      )}
    </div>
  );
}
