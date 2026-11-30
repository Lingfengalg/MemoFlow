import { addCalendarDays } from '../calendar/study-day.js';

export type ActivityEventType =
  | 'review_item_pass'
  | 'review_item_recover'
  | 'advance_topic'
  | 'extract_or_anchor'
  | 'solve_exercise_solo'
  | 'solve_exercise_guided'
  | 'focus_chunk';

export const DEFAULT_ACTIVITY_WEIGHTS: Record<ActivityEventType, number> = Object.freeze({
  review_item_pass: 1,
  review_item_recover: 1.5,
  advance_topic: 3,
  extract_or_anchor: 1,
  solve_exercise_solo: 5,
  solve_exercise_guided: 3,
  focus_chunk: 2,
});

export const DEFAULT_DAILY_STREAK_TARGET = 10;

export interface RawActivityEvent {
  id: string;
  source_command_id: string;
  event_type: string;
  node_id: string | null;
  track_id: string | null;
  created_at: number;
  study_day_key: string;
  score: number;
  duration_sec: number;
}

export interface HeatmapDayCell {
  studyDayKey: string;
  score: number;
  level: 0 | 1 | 2 | 3 | 4;
  itemsCount: number;
  topicsCount: number;
  exercisesCount: number;
  extractsCount: number;
  focusMinutes: number;
}

export interface HeatmapSummary {
  todayKey: string;
  dailyTarget: number;
  todayScoreGlobal: number;
  todayCompletedGlobal: boolean;
  todayRemainingGlobal: number;
  currentStreakGlobal: number;
  longestStreakGlobal: number;
  filterTrackId: string | null;
  days: HeatmapDayCell[];
}

export function mapScoreToLuoguLevel(score: number): 0 | 1 | 2 | 3 | 4 {
  if (score <= 0) return 0;
  if (score < 10) return 1;
  if (score < 25) return 2;
  if (score < 50) return 3;
  return 4;
}

/**
 * Deduplicates by (source_command_id, event_type) and enforces Section 3.3 per-node daily cap
 * for `advance_topic` (at most 2 earliest events per (node_id, study_day_key) by (created_at, id)).
 */
function filterAndCapEvents(events: ReadonlyArray<RawActivityEvent>): RawActivityEvent[] {
  const deduped = new Map<string, RawActivityEvent>();
  for (const ev of events) {
    const key = `${ev.source_command_id}::${ev.event_type}`;
    if (!deduped.has(key)) {
      deduped.set(key, ev);
    }
  }

  const ordered = Array.from(deduped.values()).sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const topicDayCounts = new Map<string, number>();
  const kept: RawActivityEvent[] = [];

  for (const ev of ordered) {
    if (ev.event_type === 'advance_topic' && ev.node_id) {
      const capKey = `${ev.study_day_key}::${ev.node_id}`;
      const count = topicDayCounts.get(capKey) ?? 0;
      if (count >= 2) {
        continue;
      }
      topicDayCounts.set(capKey, count + 1);
    }
    kept.push(ev);
  }
  return kept;
}

function aggregateByDay(events: ReadonlyArray<RawActivityEvent>): Map<string, HeatmapDayCell> {
  const map = new Map<string, HeatmapDayCell>();
  for (const ev of events) {
    let cell = map.get(ev.study_day_key);
    if (!cell) {
      cell = {
        studyDayKey: ev.study_day_key,
        score: 0,
        level: 0,
        itemsCount: 0,
        topicsCount: 0,
        exercisesCount: 0,
        extractsCount: 0,
        focusMinutes: 0,
      };
      map.set(ev.study_day_key, cell);
    }
    cell.score = Math.round((cell.score + ev.score) * 100) / 100;
    if (ev.event_type === 'review_item_pass' || ev.event_type === 'review_item_recover') {
      cell.itemsCount += 1;
    } else if (ev.event_type === 'advance_topic') {
      cell.topicsCount += 1;
    } else if (ev.event_type === 'extract_or_anchor') {
      cell.extractsCount += 1;
    } else if (ev.event_type === 'solve_exercise_solo' || ev.event_type === 'solve_exercise_guided') {
      cell.exercisesCount += 1;
    } else if (ev.event_type === 'focus_chunk') {
      cell.focusMinutes += Math.round(ev.duration_sec / 60);
    }
    cell.level = mapScoreToLuoguLevel(cell.score);
  }
  return map;
}

/**
 * Computes Luogu-style heatmap cells (filtered by optional trackId) while ALWAYS computing
 * Streaks on full-library scope per Section 3.3.
 */
export function buildHeatmapSummary(params: {
  allEvents: ReadonlyArray<RawActivityEvent>;
  todayKey: string;
  numDays?: number;
  filterTrackId?: string | null;
  dailyTarget?: number;
}): HeatmapSummary {
  const numDays = Math.max(7, Math.min(params.numDays ?? 365, 730));
  const dailyTarget = params.dailyTarget ?? DEFAULT_DAILY_STREAK_TARGET;
  const filterTrackId = params.filterTrackId ?? null;

  const globalCapped = filterAndCapEvents(params.allEvents);
  const globalByDay = aggregateByDay(globalCapped);

  // Compute global streaks (full library scope)
  const qualifiedDays = Array.from(globalByDay.values())
    .filter((d) => d.score >= dailyTarget)
    .map((d) => d.studyDayKey)
    .sort();

  let longestStreak = 0;
  let running = 0;
  let prevDay: string | null = null;
  for (const day of qualifiedDays) {
    if (prevDay !== null && addCalendarDays(prevDay, 1) === day) {
      running += 1;
    } else {
      running = 1;
    }
    if (running > longestStreak) longestStreak = running;
    prevDay = day;
  }

  const todayGlobalScore = globalByDay.get(params.todayKey)?.score ?? 0;
  const todayCompleted = todayGlobalScore >= dailyTarget;

  // If today is not yet completed, show streak through yesterday (do NOT prematurely break streak!)
  let currentStreak = 0;
  let cursor = todayCompleted ? params.todayKey : addCalendarDays(params.todayKey, -1);
  while ((globalByDay.get(cursor)?.score ?? 0) >= dailyTarget) {
    currentStreak += 1;
    cursor = addCalendarDays(cursor, -1);
  }

  // Filtered chart cells
  const filteredEvents = filterTrackId
    ? globalCapped.filter((e) => e.track_id === filterTrackId)
    : globalCapped;
  const chartByDay = filterTrackId ? aggregateByDay(filteredEvents) : globalByDay;

  const days: HeatmapDayCell[] = [];
  const startDay = addCalendarDays(params.todayKey, -(numDays - 1));
  for (let i = 0; i < numDays; i++) {
    const key = addCalendarDays(startDay, i);
    const existing = chartByDay.get(key);
    days.push(
      existing ?? {
        studyDayKey: key,
        score: 0,
        level: 0,
        itemsCount: 0,
        topicsCount: 0,
        exercisesCount: 0,
        extractsCount: 0,
        focusMinutes: 0,
      },
    );
  }

  return {
    todayKey: params.todayKey,
    dailyTarget,
    todayScoreGlobal: todayGlobalScore,
    todayCompletedGlobal: todayCompleted,
    todayRemainingGlobal: Math.max(0, Math.round((dailyTarget - todayGlobalScore) * 100) / 100),
    currentStreakGlobal: currentStreak,
    longestStreakGlobal: longestStreak,
    filterTrackId,
    days,
  };
}
