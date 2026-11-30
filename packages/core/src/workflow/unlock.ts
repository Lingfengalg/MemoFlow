import type { ExerciseStatus, TopicStatus } from '../types/domain.js';

export interface PrerequisiteCheckItem {
  topicId: string;
  status: TopicStatus;
  deleted: boolean;
}

export interface UnlockEvaluation {
  nextStatus: ExerciseStatus;
  unlocked: boolean;
  blockingTopicIds: string[];
}

/**
 * Section 3.1 Soft Prerequisite Unlock Rule:
 * - Only live (non-deleted) prerequisite Topics count.
 * - `suspended` takes precedence over auto-unlock.
 * - Already `active` exercises are NEVER re-locked if a prerequisite Topic returns to `active` for review.
 * - A `locked` exercise transitions to `active` once every live prerequisite is `understood` or `digested`
 *   (or if all prerequisites were removed).
 */
export function evaluateExerciseUnlock(
  currentStatus: ExerciseStatus,
  prerequisites: ReadonlyArray<PrerequisiteCheckItem>,
): UnlockEvaluation {
  const livePrereqs = prerequisites.filter((p) => !p.deleted);
  const blocking = livePrereqs
    .filter((p) => p.status !== 'understood' && p.status !== 'digested')
    .map((p) => p.topicId);

  if (currentStatus === 'suspended') {
    return { nextStatus: 'suspended', unlocked: false, blockingTopicIds: blocking };
  }
  if (currentStatus === 'active') {
    return { nextStatus: 'active', unlocked: false, blockingTopicIds: blocking };
  }
  if (blocking.length === 0) {
    return { nextStatus: 'active', unlocked: true, blockingTopicIds: [] };
  }
  return { nextStatus: 'locked', unlocked: false, blockingTopicIds: blocking };
}
