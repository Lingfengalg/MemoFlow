import { useMemo, useState } from 'react';
import { Flame, Trophy } from 'lucide-react';
import type { HeatmapSummary, TrackItem } from '../lib/types';

interface LuoguHeatmapProps {
  heatmap: HeatmapSummary | null;
  tracks: TrackItem[];
  selectedTrackId: string | null;
  onSelectTrack: (trackId: string | null) => void;
}

const LEVEL_COLORS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'bg-slate-800/80 border-slate-700/40',
  1: 'bg-[#9be9a8]/80 border-[#9be9a8]/40',
  2: 'bg-[#40c463] border-[#40c463]/60',
  3: 'bg-[#30a14e] border-[#30a14e]/70',
  4: 'bg-[#216e39] border-emerald-400/50',
};

const LEVEL_LABELS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: '0',
  1: '1–9',
  2: '10–24',
  3: '25–49',
  4: '50+',
};

export function LuoguHeatmap({ heatmap, tracks, selectedTrackId, onSelectTrack }: LuoguHeatmapProps) {
  const [activeDay, setActiveDay] = useState<HeatmapSummary['days'][number] | null>(null);

  const weeks = useMemo(() => {
    if (!heatmap || heatmap.days.length === 0) return [];
    const cols: Array<Array<HeatmapSummary['days'][number] | null>> = [];
    const firstDate = new Date(`${heatmap.days[0]!.studyDayKey}T00:00:00Z`);
    // Monday=0 .. Sunday=6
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

  if (!heatmap) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 text-xs text-slate-400">
        正在加载洛谷风格学习热度图...
      </div>
    );
  }

  const shownDay = activeDay ?? heatmap.days[heatmap.days.length - 1] ?? null;

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <Flame className="w-4 h-4 text-emerald-400" />
            <span className="text-sm font-semibold text-slate-100">
              全库连续打卡 <span className="text-emerald-400 font-mono text-base">{heatmap.currentStreakGlobal}</span> 天
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-xs text-slate-400">
            <Trophy className="w-3.5 h-3.5 text-amber-400" />
            最长 <span className="font-mono text-slate-200">{heatmap.longestStreakGlobal}</span> 天
          </div>
          <div className="text-xs px-2.5 py-0.5 rounded-full border border-slate-700 bg-slate-950 text-slate-300">
            今日学习日（{heatmap.todayKey}）：
            <span className="font-mono text-emerald-400 font-semibold ml-1">{heatmap.todayScoreGlobal}</span> / {heatmap.dailyTarget} 分
            {heatmap.todayCompletedGlobal ? (
              <span className="ml-1.5 text-emerald-400">✓ 已达标</span>
            ) : (
              <span className="ml-1.5 text-amber-300">今日待完成（还差 {heatmap.todayRemainingGlobal} 分）</span>
            )}
          </div>
        </div>

        {/* Track filter pills */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => onSelectTrack(null)}
            className={`px-2.5 py-1 rounded-md text-xs transition cursor-pointer ${
              selectedTrackId === null
                ? 'bg-emerald-600 text-white font-medium'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            全部学科
          </button>
          {tracks.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onSelectTrack(t.id)}
              className={`px-2.5 py-1 rounded-md text-xs transition cursor-pointer flex items-center gap-1.5 ${
                selectedTrackId === t.id
                  ? 'bg-emerald-600 text-white font-medium'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: t.color }} />
              {t.name}
            </button>
          ))}
        </div>
      </div>

      {/* 52-week Luogu dot matrix */}
      <div className="overflow-x-auto pb-1">
        <div className="inline-flex gap-[3px] min-w-max">
          <div className="flex flex-col justify-between pr-1.5 text-[10px] text-slate-500 font-mono py-[2px]">
            <span>一</span>
            <span>三</span>
            <span>五</span>
            <span>日</span>
          </div>
          {weeks.map((week, wi) => (
            <div key={wi} className="flex flex-col gap-[3px]">
              {week.map((day, di) =>
                day ? (
                  <button
                    key={day.studyDayKey}
                    type="button"
                    tabIndex={0}
                    onMouseEnter={() => setActiveDay(day)}
                    onFocus={() => setActiveDay(day)}
                    aria-label={`${day.studyDayKey}：${day.score} 分，闪卡 ${day.itemsCount}，阅读 ${day.topicsCount}，习题 ${day.exercisesCount}，专注 ${day.focusMinutes} 分钟`}
                    className={`w-[12px] h-[12px] rounded-[3px] border transition-transform hover:scale-125 focus:outline-none focus:ring-2 focus:ring-emerald-400 cursor-pointer ${LEVEL_COLORS[day.level]}`}
                  />
                ) : (
                  <span key={`empty-${wi}-${di}`} className="w-[12px] h-[12px]" />
                ),
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Detail readout bar + Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 border-t border-slate-800/80 pt-3">
        {shownDay ? (
          <div className="flex flex-wrap items-center gap-3 font-mono">
            <span className="text-slate-200 font-semibold">{shownDay.studyDayKey}</span>
            <span className="text-emerald-400 font-semibold">{shownDay.score} 分</span>
            <span>闪卡 {shownDay.itemsCount}</span>
            <span>阅读 {shownDay.topicsCount}</span>
            <span>习题 {shownDay.exercisesCount}</span>
            <span>摘录 {shownDay.extractsCount}</span>
            <span>专注 {shownDay.focusMinutes}m</span>
          </div>
        ) : (
          <span>悬停或键盘聚焦任意绿点查看当日明细</span>
        )}
        <div className="flex items-center gap-1.5">
          <span className="text-slate-500 mr-1">04:00 切分 · 色阶</span>
          {([0, 1, 2, 3, 4] as const).map((lv) => (
            <span key={lv} className="inline-flex items-center gap-1" title={`${LEVEL_LABELS[lv]} 分`}>
              <span className={`w-3 h-3 rounded-[3px] border inline-block ${LEVEL_COLORS[lv]}`} />
              <span className="text-[10px] font-mono text-slate-500">{LEVEL_LABELS[lv]}</span>
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}
