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
