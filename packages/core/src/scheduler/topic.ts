import { addCalendarDays, computeStudyDayKey, studyDayStartUtcMs } from '../calendar/study-day.js';
import type { TopicStatus } from '../types/domain.js';

export type TopicReviewAction =
  | 'topic_snooze'
  | 'topic_advance'
  | 'topic_understood'
  | 'topic_digest';

export interface TopicScheduleInput {
  status: TopicStatus;
  priority: number;
  priority_boost: number;
  boost_expires_at: number | null;
  a_factor: number;
  interval_days: number;
}

export interface TopicScheduleResult {
  status: TopicStatus;
  interval_days: number;
  due_at: number | null;
  shouldCheckDownstreamUnlock: boolean;
  earnsAdvanceScore: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function getEffectivePriority(
  priority: number,
  priorityBoost: number,
  boostExpiresAt: number | null,
  nowMs: number,
): number {
  const activeBoost =
    priorityBoost > 0 && (boostExpiresAt === null || boostExpiresAt > nowMs) ? priorityBoost : 0;
  return clamp(priority + activeBoost, 0, 100);
}

/**
 * Applies MemoFlow Section 3.2 Topic progressive reading scheduling rules using study calendar days.
 */
export function applyTopicAction(
  topic: TopicScheduleInput,
  action: TopicReviewAction,
  nowMs: number,
  timeZone: string,
  cutoffHour: number = 4,
): TopicScheduleResult {
  const todayKey = computeStudyDayKey(nowMs, timeZone, cutoffHour);
  const currentInterval = Math.max(1, Math.round(topic.interval_days));

  if (action === 'topic_snooze') {
    const nextDayKey = addCalendarDays(todayKey, 1);
    return {
      status: topic.status,
      interval_days: currentInterval,
      due_at: studyDayStartUtcMs(nextDayKey, timeZone, cutoffHour),
      shouldCheckDownstreamUnlock: false,
      earnsAdvanceScore: false,
    };
  }

  if (action === 'topic_advance') {
    const effectiveP = getEffectivePriority(
      topic.priority,
      topic.priority_boost,
      topic.boost_expires_at,
      nowMs,
    );
    const aFactor = clamp(topic.a_factor, 1.15, 2.5);
    const nextInterval = clamp(
      Math.round(currentInterval * aFactor * (0.85 + (0.3 * (100 - effectiveP)) / 100)),
      1,
      180,
    );
    const nextDayKey = addCalendarDays(todayKey, nextInterval);
    return {
      status: topic.status === 'suspended' ? 'active' : topic.status,
      interval_days: nextInterval,
      due_at: studyDayStartUtcMs(nextDayKey, timeZone, cutoffHour),
      shouldCheckDownstreamUnlock: false,
      earnsAdvanceScore: true,
    };
  }

  if (action === 'topic_understood') {
    const isFirstUnderstood = topic.status !== 'understood';
    const nextInterval = isFirstUnderstood
      ? clamp(Math.round(currentInterval * 1.8), 1, 180)
      : currentInterval;
    const nextDayKey = addCalendarDays(todayKey, nextInterval);
    return {
      status: 'understood',
      interval_days: nextInterval,
      due_at: studyDayStartUtcMs(nextDayKey, timeZone, cutoffHour),
      shouldCheckDownstreamUnlock: true,
      earnsAdvanceScore: isFirstUnderstood,
    };
  }

  // topic_digest
  return {
    status: 'digested',
    interval_days: currentInterval,
    due_at: null,
    shouldCheckDownstreamUnlock: true,
    earnsAdvanceScore: topic.status !== 'digested',
  };
}

export interface TopicReviewReplayEvent {
  id: string;
  device_id: string;
  reviewed_at: number;
  study_tz: string;
  action: TopicReviewAction;
}

export interface TopicReplayResult {
  status: TopicStatus;
  interval_days: number;
  due_at: number | null;
  reps: number;
}

/**
 * Deterministically replays Topic progressive-reading review logs in canonical `(reviewed_at, device_id, id)` order.
 */
export function replayTopicReviews(
  base: {
    created_at: number;
    priority: number;
    priority_boost: number;
    boost_expires_at: number | null;
    a_factor: number;
    suspended: boolean;
    cutoffHour?: number;
  },
  events: ReadonlyArray<TopicReviewReplayEvent>,
): TopicReplayResult {
  const byId = new Map<string, TopicReviewReplayEvent>();
  for (const ev of events) {
    if (!byId.has(ev.id)) {
      byId.set(ev.id, ev);
    }
  }
  const ordered = Array.from(byId.values()).sort((a, b) => {
    if (a.reviewed_at !== b.reviewed_at) return a.reviewed_at - b.reviewed_at;
    if (a.device_id !== b.device_id) return a.device_id < b.device_id ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });

  let status: TopicStatus = 'active';
  let intervalDays = 1;
  let dueAt: number | null = base.created_at;
  let reps = 0;

  for (const ev of ordered) {
    const res = applyTopicAction(
      {
        status,
        priority: base.priority,
        priority_boost: base.priority_boost,
        boost_expires_at: base.boost_expires_at,
        a_factor: base.a_factor,
        interval_days: intervalDays,
      },
      ev.action,
      ev.reviewed_at,
      ev.study_tz,
      base.cutoffHour ?? 4,
    );
    status = res.status;
    intervalDays = res.interval_days;
    dueAt = res.due_at;
    reps += 1;
  }

  return {
    status: base.suspended ? 'suspended' : status,
    interval_days: intervalDays,
    due_at: dueAt,
    reps,
  };
}
