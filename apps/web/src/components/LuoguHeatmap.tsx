import { useEffect, useMemo, useRef, useState } from 'react';
import type { HeatmapSummary, TrackItem } from '../lib/types';

interface LuoguHeatmapProps {
  heatmap: HeatmapSummary | null;
  tracks: TrackItem[];
  selectedTrackId: string | null;
  onSelectTrack: (trackId: string | null) => void;
}

const LEVEL_VARS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'var(--hm-0)',
  1: 'var(--hm-1)',
  2: 'var(--hm-2)',
  3: 'var(--hm-3)',
  4: 'var(--hm-4)',
};

const LEVEL_RANGES: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: '0',
  1: '1~9',
  2: '10~24',
  3: '25~49',
  4: '50+',
};

export function LuoguHeatmap({ heatmap, tracks, selectedTrackId, onSelectTrack }: LuoguHeatmapProps) {
  const [activeDay, setActiveDay] = useState<HeatmapSummary['days'][number] | null>(null);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);

  const weeks = useMemo(() => {
    if (!heatmap || heatmap.days.length === 0) return [];
    const cols: Array<Array<HeatmapSummary['days'][number] | null>> = [];
    const firstDate = new Date(`${heatmap.days[0]!.studyDayKey}T00:00:00Z`);
    const firstDow = (firstDate.getUTCDay() + 6) % 7;
    let currentCol: Array<HeatmapSummary['days'][number] | null> = Array(firstDow).fill(null);

    for (const day of heatmap.days) {
      currentCol.push(day);
      if (currentCol.length === 7) {
        cols.push(currentCol);
        currentCol = [];
      }
    }
    if (currentCol.length > 0) {
      while (currentCol.length < 7) currentCol.push(null);
      cols.push(currentCol);
    }
    return cols;
  }, [heatmap]);

  useEffect(() => {
    const el = gridScrollRef.current;
    if (el) {
      el.scrollLeft = el.scrollWidth;
    }
  }, [weeks.length, selectedTrackId]);

  if (!heatmap) {
    return (
      <section className="py-6">
        <p className="type-sm text-[var(--ink-secondary)]">正在加载年度学习热力图...</p>
      </section>
    );
  }

  const shownDay = activeDay ?? heatmap.days[heatmap.days.length - 1] ?? null;

  return (
    <section className="py-7 space-y-5">
      {/* Header row: direct h2 + connected segmented track selector */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="type-heading">年度学习热力</h2>
          <p className="type-sm text-[var(--ink-secondary)] tabular">
            全库连续打卡{' '}
            <strong className="font-semibold text-[var(--accent-ink)]">{heatmap.currentStreakGlobal}</strong>{' '}
            天 · 最长{' '}
            <strong className="font-semibold text-[var(--ink-primary)]">{heatmap.longestStreakGlobal}</strong>{' '}
            天 · 今日（{heatmap.todayKey}）已得{' '}
            <strong className="font-semibold text-[var(--ink-primary)]">{heatmap.todayScoreGlobal}</strong> /{' '}
            {heatmap.dailyTarget} 分
            {heatmap.todayCompletedGlobal
              ? '，已达标'
              : `，距今日保底还差 ${heatmap.todayRemainingGlobal} 分`}
          </p>
        </div>

        {tracks.length > 0 && (
          <div className="mf-segmented max-w-full overflow-x-auto no-scrollbar" role="tablist" aria-label="按学科筛选热力图">
            <button
              type="button"
              role="tab"
              aria-selected={selectedTrackId === null}
              onClick={() => onSelectTrack(null)}
              className="mf-segmented-item whitespace-nowrap"
            >
              全部学科
            </button>
            {tracks.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={selectedTrackId === t.id}
                onClick={() => onSelectTrack(t.id)}
                className="mf-segmented-item whitespace-nowrap"
              >
                {t.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Clean full-width Luogu 52-week dot surface (tinted band, zero nested border box) */}
      <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--line-hairline)] p-5 space-y-4">
        <div ref={gridScrollRef} className="overflow-x-auto no-scrollbar pb-1">
          <div className="inline-flex gap-[4px] min-w-max items-stretch">
            <div className="flex flex-col justify-between pr-2 type-sm text-[var(--ink-tertiary)] select-none leading-none py-[2px]">
              <span>一</span>
              <span>三</span>
              <span>五</span>
              <span>日</span>
            </div>
            {weeks.map((week, wi) => (
              <div key={wi} className="flex flex-col gap-[4px]">
                {week.map((day, di) =>
                  day ? (
                    <button
                      key={day.studyDayKey}
                      type="button"
                      tabIndex={0}
                      onMouseEnter={() => setActiveDay(day)}
                      onFocus={() => setActiveDay(day)}
                      aria-label={`${day.studyDayKey}，${day.score} 分，闪卡 ${day.itemsCount}，阅读 ${day.topicsCount}，习题 ${day.exercisesCount}，专注 ${day.focusMinutes} 分钟`}
                      style={{ backgroundColor: LEVEL_VARS[day.level] }}
                      className="mf-hm-cell w-[14px] h-[14px] rounded-[3px] cursor-pointer"
                    />
                  ) : (
                    <span key={`pad-${wi}-${di}`} className="w-[14px] h-[14px]" />
                  ),
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Plain typographic detail strip & legend */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[var(--line-hairline)] type-sm text-[var(--ink-secondary)] tabular">
          {shownDay ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-semibold text-[var(--ink-primary)]">{shownDay.studyDayKey}</span>
              <span className="font-semibold text-[var(--accent-ink)]">{shownDay.score} 分</span>
              <span>闪卡 {shownDay.itemsCount}</span>
              <span>阅读 {shownDay.topicsCount}</span>
              <span>习题 {shownDay.exercisesCount}</span>
              <span>摘录 {shownDay.extractsCount}</span>
              <span>专注 {shownDay.focusMinutes} 分钟</span>
            </div>
          ) : (
            <span>悬停或键盘聚焦任意方格查看当日学习明细</span>
          )}

          <div className="flex items-center gap-2 text-[var(--ink-tertiary)]">
            <span>凌晨 04:00 切分</span>
            <span className="inline-flex items-center gap-1.5 ml-1">
              <span>少</span>
              {([0, 1, 2, 3, 4] as const).map((lv) => (
                <span
                  key={lv}
                  title={`${LEVEL_RANGES[lv]} 分`}
                  style={{ backgroundColor: LEVEL_VARS[lv] }}
                  className="w-[13px] h-[13px] rounded-[3px] inline-block"
                />
              ))}
              <span>多</span>
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
