import {
  addCalendarDays,
  computeStudyDayKey,
  studyDayStartUtcMs,
} from '../calendar/study-day.js';
import {
  getEffectiveDueAt,
  isNodeEligibleForQueue,
  isShortTermFsrsNode,
  type QueueNodeCandidate,
} from './queue.js';
import { getEffectivePriority } from './topic.js';
import type { NodeType } from '../types/domain.js';

export interface PostponeMove {
  nodeId: string;
  type: NodeType;
  title: string;
  priority: number;
  oldPostponeUntil: number | null;
  newPostponeUntil: number;
  targetStudyDay: string;
  baseDueAt: number;
}

export interface PostponeTrackSummary {
  type: NodeType;
  remainingBudget: number;
  dueUnprocessed: number;
  suggestedCount: number;
  protectedCount: number;
  remainingBacklogAfterPlan: number;
  note: string;
}

export interface PostponePlanPreview {
  studyDayKey: string;
  generatedAtMs: number;
  expiresAtMs: number;
  moves: PostponeMove[];
  byTrack: Record<NodeType, PostponeTrackSummary>;
}

export interface BuildPostponePreviewInput {
  nodes: ReadonlyArray<QueueNodeCandidate>;
  nowMs: number;
  timeZone: string;
  cutoffHour?: number;
  remainingBudgetByType: Record<NodeType, number>;
  processedNodeIdsToday: ReadonlySet<string>;
}

function isProtectedFromPostpone(node: QueueNodeCandidate, nowMs: number): boolean {
  const pEff = getEffectivePriority(node.priority, node.priority_boost, node.boost_expires_at, nowMs);
  if (pEff >= 90) return true; // P0 always protected
  if (isShortTermFsrsNode(node)) return true; // Learning/Relearning protected
  const activeBoost =
    node.priority_boost > 0 && (node.boost_expires_at === null || node.boost_expires_at > nowMs);
  if (activeBoost) return true; // Active wrong-cause backtrack boost protected
  return false;
}

/**
 * Builds a gentle postpone preview per Section 3.2:
 * - Only modifies display override `postpone_until`, NEVER FSRS state or base `due_at`.
 * - Triggered per track when B > 0 and N > 1.5 * B (postpones up to N - B non-protected items).
 * - When B === 0, produces an informational note only (no cross-day reshuffle).
 */
export function buildPostponePreview(input: BuildPostponePreviewInput): PostponePlanPreview {
  const cutoffHour = input.cutoffHour ?? 4;
  const todayKey = computeStudyDayKey(input.nowMs, input.timeZone, cutoffHour);
  const moves: PostponeMove[] = [];
  const byTrack = {} as Record<NodeType, PostponeTrackSummary>;

  const types: NodeType[] = ['item', 'topic', 'exercise'];
  for (const type of types) {
    const B = Math.max(0, input.remainingBudgetByType[type]);
    const trackNodes = input.nodes.filter((n) => n.type === type && isNodeEligibleForQueue(n));

    // Existing future load projection by day key
    const loadByDay = new Map<string, number>();
    const dueUnprocessed: QueueNodeCandidate[] = [];

    for (const n of trackNodes) {
      const effDue = getEffectiveDueAt(n);
      if (effDue === null) continue;
      if (effDue <= input.nowMs) {
        if (!input.processedNodeIdsToday.has(n.id) && !isShortTermFsrsNode(n)) {
          dueUnprocessed.push(n);
        }
      } else {
        const dayKey = computeStudyDayKey(effDue, input.timeZone, cutoffHour);
        loadByDay.set(dayKey, (loadByDay.get(dayKey) ?? 0) + 1);
      }
    }

    const N = dueUnprocessed.length;
    if (B === 0) {
      byTrack[type] = {
        type,
        remainingBudget: 0,
        dueUnprocessed: N,
        suggestedCount: 0,
        protectedCount: 0,
        remainingBacklogAfterPlan: N,
        note: N > 0 ? '今日该轨预算已用完或关闭，不自动跨天顺延' : '无积压',
      };
      continue;
    }

    if (N <= Math.floor(1.5 * B)) {
      byTrack[type] = {
        type,
        remainingBudget: B,
        dueUnprocessed: N,
        suggestedCount: 0,
        protectedCount: 0,
        remainingBacklogAfterPlan: Math.max(0, N - B),
        note: '当前到期量在可控范围内，无需顺延',
      };
      continue;
    }

    const overflow = N - B;
    const protectedNodes = dueUnprocessed.filter((n) => isProtectedFromPostpone(n, input.nowMs));
    const movableNodes = dueUnprocessed.filter((n) => !isProtectedFromPostpone(n, input.nowMs));

    // Lowest priority first; within same priority postpone later-due items first; tie-break by id ASC
    movableNodes.sort((a, b) => {
      const pA = getEffectivePriority(a.priority, a.priority_boost, a.boost_expires_at, input.nowMs);
      const pB = getEffectivePriority(b.priority, b.priority_boost, b.boost_expires_at, input.nowMs);
      if (pA !== pB) return pA - pB;
      const dueA = a.due_at ?? 0;
      const dueB = b.due_at ?? 0;
      if (dueA !== dueB) return dueB - dueA;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const chosen = movableNodes.slice(0, overflow);
    const windowDays = Math.max(3, Math.min(14, Math.ceil(overflow / (0.6 * B))));
    const candidateDays: string[] = [];
    for (let d = 1; d <= windowDays; d++) {
      candidateDays.push(addCalendarDays(todayKey, d));
    }

    for (const node of chosen) {
      let bestDay = candidateDays[0]!;
      let bestLoad = loadByDay.get(bestDay) ?? 0;
      for (const dayKey of candidateDays) {
        const l = loadByDay.get(dayKey) ?? 0;
        if (l < bestLoad) {
          bestLoad = l;
          bestDay = dayKey;
        }
      }
      loadByDay.set(bestDay, bestLoad + 1);
      const newPostponeUntil = studyDayStartUtcMs(bestDay, input.timeZone, cutoffHour);
      moves.push({
        nodeId: node.id,
        type,
        title: node.title,
        priority: node.priority,
        oldPostponeUntil: node.postpone_until,
        newPostponeUntil,
        targetStudyDay: bestDay,
        baseDueAt: node.due_at ?? input.nowMs,
      });
    }

    const remainingBacklog = Math.max(0, N - B - chosen.length);
    byTrack[type] = {
      type,
      remainingBudget: B,
      dueUnprocessed: N,
      suggestedCount: chosen.length,
      protectedCount: protectedNodes.length,
      remainingBacklogAfterPlan: remainingBacklog,
      note:
        remainingBacklog > 0
          ? `可温和顺延 ${chosen.length} 项；因保护 P0/提权项，仍保留 ${remainingBacklog} 项超额`
          : `建议将 ${chosen.length} 项低优任务平滑分摊至未来 ${windowDays} 个学习日`,
    };
  }

  return {
    studyDayKey: todayKey,
    generatedAtMs: input.nowMs,
    expiresAtMs: input.nowMs + 10 * 60_000, // 10 min preview validity
    moves,
    byTrack,
  };
}
