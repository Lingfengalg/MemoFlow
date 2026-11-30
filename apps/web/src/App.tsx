import { useCallback, useEffect, useState } from 'react';
import { Moon, Search, Sun } from 'lucide-react';
import { isMobileRuntime, isTauriRuntime, memoApi } from './lib/api';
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
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    return window.localStorage.getItem('memoflow-theme') === 'dark' ? 'dark' : 'light';
  });
  const [scrolled, setScrolled] = useState(false);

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

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    try {
      window.localStorage.setItem('memoflow-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(id);
  }, [toast]);

  const refreshCore = useCallback(async () => {
    if (!isTauriRuntime() && !isMobileRuntime() && !import.meta.env.DEV) {
      setBootError('请在 MemoFlow 原生桌面或 Android 应用中打开。');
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

  useEffect(() => {
    const onFocus = () => void refreshCore();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshCore]);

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

  // Android hardware back button handling in Capacitor WebView
  useEffect(() => {
    if (!isMobileRuntime()) return;
    const capApp = (
      window as unknown as {
        Capacitor?: {
          Plugins?: {
            App?: {
              addListener?: (
                event: string,
                cb: () => void,
              ) => Promise<{ remove: () => void }> | { remove: () => void };
              minimizeApp?: () => void;
            };
          };
        };
      }
    ).Capacitor?.Plugins?.App;
    if (!capApp?.addListener) return;
    let handle: { remove: () => void } | null = null;
    const reg = capApp.addListener('backButton', () => {
      if (searchOpen) {
        setSearchOpen(false);
      } else if (tab !== 'dashboard') {
        setTab('dashboard');
      } else {
        capApp.minimizeApp?.();
      }
    });
    if (reg && 'then' in reg) {
      void reg.then((h) => {
        handle = h;
      });
    } else if (reg) {
      handle = reg;
    }
    return () => {
      handle?.remove();
    };
  }, [searchOpen, tab]);

  function handleSelectSearchHit(hit: SearchHit) {
    setSelectedTrackId(hit.track_id);
    setTab('tracks');
    showToast(`已定位到「${hit.title}」`);
  }

  const navItems: Array<{ id: NavTab; label: string; mobileLabel: string }> = [
    { id: 'dashboard', label: '今日', mobileLabel: '今日' },
    { id: 'tracks', label: '学科', mobileLabel: '学科' },
    { id: 'reader', label: '阅读', mobileLabel: '阅读' },
    { id: 'study', label: '复习', mobileLabel: '复习' },
    {
      id: 'settings',
      label: queue?.draftsCount ? `待审与设置 (${queue.draftsCount})` : '待审与设置',
      mobileLabel: queue?.draftsCount ? `待审 (${queue.draftsCount})` : '设置',
    },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex flex-col">
      {/* Compact architectural header; clean separation on scroll, zero nav scrollbars */}
      <header
        className={`sticky top-0 z-30 mf-safe-top transition-colors duration-200 ${
          scrolled
            ? 'bg-[var(--bg-header-scrolled)] backdrop-blur-sm border-b border-[var(--line-hairline)]'
            : 'bg-[var(--bg-header)] border-b border-transparent'
        }`}
      >
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-12 sm:h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6 min-w-0">
            <button
              type="button"
              onClick={() => setTab('dashboard')}
              className="text-[1.125rem] font-bold tracking-[-0.035em] text-[var(--ink-primary)] shrink-0 cursor-pointer"
            >
              MemoFlow
            </button>

            <nav aria-label="主工作区" className="hidden sm:flex items-center gap-2 h-14">
              {navItems.map((item) => {
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setTab(item.id)}
                    className={`mf-btn relative h-14 inline-flex items-center px-2.5 type-sm whitespace-nowrap cursor-pointer ${
                      active
                        ? 'font-semibold text-[var(--ink-primary)]'
                        : 'font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {item.label}
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute left-2.5 right-2.5 bottom-0 h-[2px] bg-[var(--accent)]"
                      />
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <div className="hidden sm:block">
              <FocusTimer activeTrackId={selectedTrackId} onChunkRecorded={() => void refreshCore()} />
            </div>

            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="全局搜索 (Ctrl+K)"
              className="mf-btn inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md hover:bg-[var(--bg-subtle)] type-sm text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <Search className="w-4 h-4" />
              <span className="hidden md:inline">搜索</span>
            </button>

            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
              aria-label={theme === 'light' ? '切换深墨主题' : '切换纸白主题'}
              title={theme === 'light' ? '切换深墨主题' : '切换纸白主题'}
              className="mf-btn p-2 rounded-md hover:bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Mobile secondary navigation bar: all 5 tabs fit cleanly on 390px with zero clipping or scrollbars */}
        <nav
          aria-label="移动端主工作区"
          className="sm:hidden grid grid-cols-5 border-t border-[var(--line-hairline)] px-2 h-10"
        >
          {navItems.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setTab(item.id)}
                className={`mf-btn relative h-10 inline-flex items-center justify-center type-sm whitespace-nowrap cursor-pointer ${
                  active
                    ? 'font-semibold text-[var(--ink-primary)]'
                    : 'font-medium text-[var(--ink-secondary)]'
                }`}
              >
                {item.mobileLabel}
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute left-3 right-3 bottom-0 h-[2px] bg-[var(--accent)]"
                  />
                )}
              </button>
            );
          })}
        </nav>
      </header>

      {/* Main Content Area */}
      <main className={tab === 'reader' ? 'flex-1 flex flex-col mf-safe-bottom' : 'flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 mf-safe-bottom'}>
        {bootError ? (
          <div className="max-w-xl mx-auto mt-12 py-6 border-t border-b border-[var(--warn-line)] space-y-3">
            <h1 className="type-heading text-[var(--warn-ink)]">本机引擎连接异常</h1>
            <p className="type-body text-[var(--ink-secondary)]">
              当前未建立有效鉴权连接，界面不会提交虚假状态。你可以检查引擎后点击重试。
            </p>
            <p className="type-sm font-code text-[var(--ink-tertiary)] break-all">{bootError}</p>
            <button
              type="button"
              onClick={() => void refreshCore()}
              className="mf-btn px-4 py-2 rounded-md bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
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
            <div className="max-w-lg mx-auto px-4 mt-16 space-y-4">
              <h1 className="type-page-title">打开一本教材开始研习</h1>
              <p className="type-body text-[var(--ink-secondary)]">
                前往学科页导入 PDF、Markdown 或 C 源码文档，即可在纸墨双模阅读器中划词摘录与框选公式。
              </p>
              <button
                type="button"
                onClick={() => setTab('tracks')}
                className="mf-btn px-5 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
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

      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelectNode={handleSelectSearchHit}
      />

      {toast && (
        <div
          role="status"
          className="mf-reveal fixed bottom-5 right-5 z-50 max-w-md rounded-lg border border-[var(--line-strong)] bg-[var(--bg-surface)] px-4 py-3 type-sm text-[var(--ink-primary)] shadow-lg"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
