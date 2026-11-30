import {
  computeStudyDayKey,
  diffCalendarDays,
  studyDayEndUtcMs,
} from '../calendar/study-day.js';
import { computeRetrievability } from './fsrs.js';
import { getEffectivePriority } from './topic.js';
import type {
  AlgorithmConfigSnapshot,
  FsrsCardSnapshot,
  NodeStatus,
  NodeType,
} from '../types/domain.js';

export type QueueMode = 'mixed' | 'item' | 'topic' | 'exercise';

export interface DailyBudgetConfig {
  item: number;
  topic: number;
  exercise: number;
}

export const DEFAULT_DAILY_BUDGET: DailyBudgetConfig = Object.freeze({
  item: 30,
  topic: 5,
  exercise: 3,
});

export interface QueueNodeCandidate {
  id: string;
  type: NodeType;
  track_id: string;
  chapter_id: string | null;
  title: string;
  priority: number;
  priority_boost: number;
  boost_expires_at: number | null;
  status: NodeStatus;
  due_at: number | null;
  postpone_until: number | null;
  fsrs: FsrsCardSnapshot | null;
  deleted_at: number | null;
}

export interface ComposeQueueInput {
  nodes: ReadonlyArray<QueueNodeCandidate>;
  nowMs: number;
  timeZone: string;
  cutoffHour?: number;
  mode?: QueueMode;
  budget?: DailyBudgetConfig;
  extraBudget?: Partial<DailyBudgetConfig>;
  processedNodeIdsToday: ReadonlySet<string>;
  processedCountByTypeToday: { item: number; topic: number; exercise: number };
  currentChapterId?: string | null;
  nextChapterId?: string | null;
  fsrsConfigByNodeType: {
    item: AlgorithmConfigSnapshot;
    exercise: AlgorithmConfigSnapshot;
  };
}

export interface ScheduledQueueItem {
  nodeId: string;
  type: NodeType;
  score: number;
  effectiveDueAt: number;
  isShortTermStep: boolean;
  alreadyCountedToday: boolean;
}

export interface WaitingShortTermStep {
  nodeId: string;
  type: NodeType;
  dueAt: number;
  waitMs: number;
}

export interface TrackQueueStats {
  budgetTotal: number;
  processedToday: number;
  remainingBudget: number;
  dueNowUnprocessed: number;
  dueLaterToday: number;
  shortTermDueNow: number;
  shortTermWaiting: number;
}

export interface ComposedDailyQueue {
  studyDayKey: string;
  mode: QueueMode;
  queue: ScheduledQueueItem[];
  waitingShortTerm: WaitingShortTermStep[];
  stats: Record<NodeType, TrackQueueStats>;
}

export function isNodeEligibleForQueue(node: QueueNodeCandidate): boolean {
  if (node.deleted_at !== null) return false;
  if (node.type === 'topic') {
    return node.status === 'active' || node.status === 'understood';
  }
  if (node.type === 'exercise') {
    return node.status === 'active';
  }
  return node.status === 'active';
}

export function getEffectiveDueAt(node: Pick<QueueNodeCandidate, 'due_at' | 'postpone_until'>): number | null {
  if (node.due_at === null) return null;
  if (node.postpone_until === null) return node.due_at;
  return Math.max(node.due_at, node.postpone_until);
}

export function isShortTermFsrsNode(node: QueueNodeCandidate): boolean {
  if (node.type === 'topic' || !node.fsrs) return false;
  return node.fsrs.state === 1 || node.fsrs.state === 3; // Learning or Relearning
}

function computeContinuity(
  chapterId: string | null,
  currentChapterId?: string | null,
  nextChapterId?: string | null,
): number {
  if (!currentChapterId || !chapterId) return 0.2;
  if (chapterId === currentChapterId) return 1.0;
  if (nextChapterId && chapterId === nextChapterId) return 0.6;
  return 0.2;
}

function computeUrgency(
  node: QueueNodeCandidate,
  nowMs: number,
  todayKey: string,
  timeZone: string,
  cutoffHour: number,
  fsrsConfigByNodeType: ComposeQueueInput['fsrsConfigByNodeType'],
): number {
  if (node.type === 'topic') {
    if (node.due_at === null) return 0;
    const dueDay = computeStudyDayKey(node.due_at, timeZone, cutoffHour);
    const overdueDays = Math.max(0, diffCalendarDays(dueDay, todayKey));
    return Math.min(1, overdueDays / 7);
  }
  if (!node.fsrs || node.fsrs.reps === 0 || node.fsrs.state === 0) {
    return 0; // Section 3.2: New card urgency is 0, never calls retrievability on history-less card
  }
  const cfg = node.type === 'item' ? fsrsConfigByNodeType.item : fsrsConfigByNodeType.exercise;
  const r = computeRetrievability(node.fsrs, nowMs, cfg);
  if (r === null) return 0;
  return Math.max(0, Math.min(1, 1 - r));
}

export function composeDailyQueue(input: ComposeQueueInput): ComposedDailyQueue {
  const cutoffHour = input.cutoffHour ?? 4;
  const mode: QueueMode = input.mode ?? 'mixed';
  const todayKey = computeStudyDayKey(input.nowMs, input.timeZone, cutoffHour);
  const endOfTodayMs = studyDayEndUtcMs(todayKey, input.timeZone, cutoffHour);
  const baseBudget = input.budget ?? DEFAULT_DAILY_BUDGET;

  const budgetTotal: Record<NodeType, number> = {
    item: Math.max(0, baseBudget.item + (input.extraBudget?.item ?? 0)),
    topic: Math.max(0, baseBudget.topic + (input.extraBudget?.topic ?? 0)),
    exercise: Math.max(0, baseBudget.exercise + (input.extraBudget?.exercise ?? 0)),
  };

  const remainingBudget: Record<NodeType, number> = {
    item: Math.max(0, budgetTotal.item - input.processedCountByTypeToday.item),
    topic: Math.max(0, budgetTotal.topic - input.processedCountByTypeToday.topic),
    exercise: Math.max(0, budgetTotal.exercise - input.processedCountByTypeToday.exercise),
  };

  const shortTermDueNow: ScheduledQueueItem[] = [];
  const waitingShortTerm: WaitingShortTermStep[] = [];
  const normalPools: Record<NodeType, ScheduledQueueItem[]> = {
    item: [],
    topic: [],
    exercise: [],
  };
  const dueLaterTodayCount: Record<NodeType, number> = { item: 0, topic: 0, exercise: 0 };
  const shortTermDueNowCount: Record<NodeType, number> = { item: 0, topic: 0, exercise: 0 };
  const shortTermWaitingCount: Record<NodeType, number> = { item: 0, topic: 0, exercise: 0 };

  for (const node of input.nodes) {
    if (!isNodeEligibleForQueue(node)) continue;
    const effDue = getEffectiveDueAt(node);
    if (effDue === null) continue;

    const shortTerm = isShortTermFsrsNode(node);
    const alreadyCounted = input.processedNodeIdsToday.has(node.id);

    if (effDue > input.nowMs) {
      if (effDue <= endOfTodayMs) {
        if (shortTerm) {
          shortTermWaitingCount[node.type] += 1;
          waitingShortTerm.push({
            nodeId: node.id,
            type: node.type,
            dueAt: effDue,
            waitMs: effDue - input.nowMs,
          });
        } else {
          dueLaterTodayCount[node.type] += 1;
        }
      }
      continue;
    }

    // Due NOW (effDue <= nowMs)
    const pEff = getEffectivePriority(node.priority, node.priority_boost, node.boost_expires_at, input.nowMs);
    const c = computeContinuity(node.chapter_id, input.currentChapterId, input.nextChapterId);
    const u = computeUrgency(
      node,
      input.nowMs,
      todayKey,
      input.timeZone,
      cutoffHour,
      input.fsrsConfigByNodeType,
    );
    const score = pEff + 20 * c + 15 * u;

    if (shortTerm) {
      shortTermDueNowCount[node.type] += 1;
      shortTermDueNow.push({
        nodeId: node.id,
        type: node.type,
        score,
        effectiveDueAt: effDue,
        isShortTermStep: true,
        alreadyCountedToday: alreadyCounted,
      });
    } else if (!alreadyCounted) {
      normalPools[node.type].push({
        nodeId: node.id,
        type: node.type,
        score,
        effectiveDueAt: effDue,
        isShortTermStep: false,
        alreadyCountedToday: false,
      });
    }
  }

  // Sort waiting short-term steps by earliest due
  waitingShortTerm.sort((a, b) => a.dueAt - b.dueAt || (a.nodeId < b.nodeId ? -1 : 1));

  // Sort short-term due now by earliest due first
  shortTermDueNow.sort(
    (a, b) => a.effectiveDueAt - b.effectiveDueAt || (a.nodeId < b.nodeId ? -1 : 1),
  );

  // Sort normal pools: score DESC, base due ASC, id ASC
  const sortNormal = (a: ScheduledQueueItem, b: ScheduledQueueItem) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.effectiveDueAt !== b.effectiveDueAt) return a.effectiveDueAt - b.effectiveDueAt;
    return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
  };
  normalPools.item.sort(sortNormal);
  normalPools.topic.sort(sortNormal);
  normalPools.exercise.sort(sortNormal);

  const stats: Record<NodeType, TrackQueueStats> = {
    item: {
      budgetTotal: budgetTotal.item,
      processedToday: input.processedCountByTypeToday.item,
      remainingBudget: remainingBudget.item,
      dueNowUnprocessed: normalPools.item.length,
      dueLaterToday: dueLaterTodayCount.item,
      shortTermDueNow: shortTermDueNowCount.item,
      shortTermWaiting: shortTermWaitingCount.item,
    },
    topic: {
      budgetTotal: budgetTotal.topic,
      processedToday: input.processedCountByTypeToday.topic,
      remainingBudget: remainingBudget.topic,
      dueNowUnprocessed: normalPools.topic.length,
      dueLaterToday: dueLaterTodayCount.topic,
      shortTermDueNow: shortTermDueNowCount.topic,
      shortTermWaiting: shortTermWaitingCount.topic,
    },
    exercise: {
      budgetTotal: budgetTotal.exercise,
      processedToday: input.processedCountByTypeToday.exercise,
      remainingBudget: remainingBudget.exercise,
      dueNowUnprocessed: normalPools.exercise.length,
      dueLaterToday: dueLaterTodayCount.exercise,
      shortTermDueNow: shortTermDueNowCount.exercise,
      shortTermWaiting: shortTermWaitingCount.exercise,
    },
  };

  // Truncate normal pools to remaining daily budget
  const capped: Record<NodeType, ScheduledQueueItem[]> = {
    item: normalPools.item.slice(0, remainingBudget.item),
    topic: normalPools.topic.slice(0, remainingBudget.topic),
    exercise: normalPools.exercise.slice(0, remainingBudget.exercise),
  };

  const queue: ScheduledQueueItem[] = [];

  // Due short-term steps ALWAYS come first (respecting mode filter)
  for (const step of shortTermDueNow) {
    if (mode === 'mixed' || mode === step.type) {
      queue.push(step);
    }
  }

  if (mode !== 'mixed') {
    queue.push(...capped[mode]);
    return { studyDayKey: todayKey, mode, queue, waitingShortTerm, stats };
  }

  // Interleaved mixed mode: 6 Item -> 1 Topic -> 1 Exercise
  const idx = { item: 0, topic: 0, exercise: 0 };
  while (
    idx.item < capped.item.length ||
    idx.topic < capped.topic.length ||
    idx.exercise < capped.exercise.length
  ) {
    for (let k = 0; k < 6 && idx.item < capped.item.length; k++) {
      queue.push(capped.item[idx.item++]!);
    }
    if (idx.topic < capped.topic.length) {
      queue.push(capped.topic[idx.topic++]!);
    }
    if (idx.exercise < capped.exercise.length) {
      queue.push(capped.exercise[idx.exercise++]!);
    }
  }

  return { studyDayKey: todayKey, mode, queue, waitingShortTerm, stats };
}
