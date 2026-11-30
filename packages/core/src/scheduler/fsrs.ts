import {
  createEmptyCard,
  fsrs,
  FSRSVersion,
  generatorParameters,
  Rating,
  State,
  type Card,
  type Grade,
  type Steps,
} from 'ts-fsrs';
import type {
  AlgorithmConfigSnapshot,
  FsrsCardSnapshot,
  FsrsRatingValue,
  FsrsReplayResult,
  FsrsReviewEvent,
  FsrsStateValue,
} from '../types/domain.js';

export const LOCKED_FSRS_LIBRARY_VERSION = 'ts-fsrs@6.0.1';

/**
 * Locked FSRS-6 default weights from ts-fsrs@6.0.1 so replays never drift across upgrades.
 */
export const LOCKED_FSRS6_WEIGHTS = Object.freeze([
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796,
  1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
] as const);

export const DEFAULT_ITEM_FSRS_CONFIG: AlgorithmConfigSnapshot = Object.freeze({
  id: 'fsrs6-item-r90-v1',
  library_version: LOCKED_FSRS_LIBRARY_VERSION,
  params: Object.freeze({
    request_retention: 0.9,
    maximum_interval: 36500,
    w: LOCKED_FSRS6_WEIGHTS,
    enable_fuzz: false as const,
    enable_short_term: true,
    learning_steps: Object.freeze(['1m', '10m'] as const),
    relearning_steps: Object.freeze(['10m'] as const),
  }),
});

export const DEFAULT_EXERCISE_FSRS_CONFIG: AlgorithmConfigSnapshot = Object.freeze({
  id: 'fsrs6-exercise-r85-v1',
  library_version: LOCKED_FSRS_LIBRARY_VERSION,
  params: Object.freeze({
    request_retention: 0.85,
    maximum_interval: 36500,
    w: LOCKED_FSRS6_WEIGHTS,
    enable_fuzz: false as const,
    enable_short_term: true,
    learning_steps: Object.freeze(['10m'] as const),
    relearning_steps: Object.freeze(['10m'] as const),
  }),
});

export class IncompatibleAlgorithmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncompatibleAlgorithmError';
  }
}

export class ConflictingReviewEventError extends Error {
  constructor(eventId: string) {
    super(`Conflicting review event payload for id '${eventId}'`);
    this.name = 'ConflictingReviewEventError';
  }
}

function assertSupportedConfig(config: AlgorithmConfigSnapshot): void {
  if (config.library_version !== LOCKED_FSRS_LIBRARY_VERSION) {
    throw new IncompatibleAlgorithmError(
      `Unsupported FSRS library_version '${config.library_version}' (installed runtime supports '${LOCKED_FSRS_LIBRARY_VERSION}')`,
    );
  }
  if (config.params.enable_fuzz !== false) {
    throw new IncompatibleAlgorithmError(
      `Algorithm config '${config.id}' enables fuzz, which is disallowed in MemoFlow v1 for deterministic replay`,
    );
  }
}

function toTsFsrsRating(rating: FsrsRatingValue): Grade {
  switch (rating) {
    case 1:
      return Rating.Again;
    case 2:
      return Rating.Hard;
    case 3:
      return Rating.Good;
    case 4:
      return Rating.Easy;
  }
}

function toSnapshot(card: Card): FsrsCardSnapshot {
  const stateNum = Number(card.state);
  if (stateNum !== 0 && stateNum !== 1 && stateNum !== 2 && stateNum !== 3) {
    throw new Error(`Unexpected FSRS state: ${String(card.state)}`);
  }
  return {
    due_ms: card.due.getTime(),
    stability: card.stability,
    difficulty: card.difficulty,
    scheduled_days: card.scheduled_days,
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: stateNum as FsrsStateValue,
    last_review_ms: card.last_review ? card.last_review.getTime() : null,
  };
}

function fromSnapshot(snapshot: FsrsCardSnapshot): Card {
  const card: Card = {
    due: new Date(snapshot.due_ms),
    stability: snapshot.stability,
    difficulty: snapshot.difficulty,
    scheduled_days: snapshot.scheduled_days,
    learning_steps: snapshot.learning_steps,
    reps: snapshot.reps,
    lapses: snapshot.lapses,
    state: snapshot.state as State,
  };
  if (snapshot.last_review_ms !== null) {
    card.last_review = new Date(snapshot.last_review_ms);
  }
  return card;
}

function buildScheduler(config: AlgorithmConfigSnapshot) {
  assertSupportedConfig(config);
  const params = generatorParameters({
    request_retention: config.params.request_retention,
    maximum_interval: config.params.maximum_interval,
    w: [...config.params.w],
    enable_fuzz: false,
    enable_short_term: config.params.enable_short_term,
    learning_steps: [...config.params.learning_steps] as Steps,
    relearning_steps: [...config.params.relearning_steps] as Steps,
  });
  return fsrs(params);
}

export function getInstalledFsrsRuntimeVersion(): string {
  return `ts-fsrs@${FSRSVersion.replace(/^v/, '')}`;
}

export function createInitialFsrsCard(createdAtMs: number): FsrsCardSnapshot {
  return toSnapshot(createEmptyCard(new Date(createdAtMs)));
}

export function isCardLeech(card: FsrsCardSnapshot): boolean {
  // FSRS-6 difficulty lies in [1, 10]
  return card.lapses >= 4 || (card.reps >= 5 && card.difficulty >= 8.5);
}

export function rateFsrsCard(
  current: FsrsCardSnapshot,
  reviewedAtMs: number,
  rating: FsrsRatingValue,
  config: AlgorithmConfigSnapshot,
): { card: FsrsCardSnapshot; reviewLogJson: string } {
  const scheduler = buildScheduler(config);
  const next = scheduler.next(fromSnapshot(current), new Date(reviewedAtMs), toTsFsrsRating(rating));
  return {
    card: toSnapshot(next.card),
    reviewLogJson: JSON.stringify(next.log),
  };
}

/**
 * Computes retrievability R(now) for reviewed cards.
 * Returns null for New/unreviewed cards (never calls retrievability on history-less cards).
 */
export function computeRetrievability(
  card: FsrsCardSnapshot,
  nowMs: number,
  config: AlgorithmConfigSnapshot,
): number | null {
  if (card.reps === 0 || card.last_review_ms === null || card.state === 0) {
    return null;
  }
  const scheduler = buildScheduler(config);
  return scheduler.retrievability(fromSnapshot(card), new Date(nowMs));
}

export function compareFsrsReviewEvents(a: FsrsReviewEvent, b: FsrsReviewEvent): number {
  if (a.reviewed_at !== b.reviewed_at) {
    return a.reviewed_at - b.reviewed_at;
  }
  if (a.device_id !== b.device_id) {
    return a.device_id < b.device_id ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

/**
 * Deterministically replays a node's FSRS state from its immutable creation timestamp
 * and ordered append-only review events, using each event's pinned algorithm_config_id.
 */
export function replayFsrsCard(
  createdAtMs: number,
  events: ReadonlyArray<FsrsReviewEvent>,
  configs: ReadonlyMap<string, AlgorithmConfigSnapshot>,
): FsrsReplayResult {
  // Deduplicate by event ID while rejecting conflicting payloads for the same ID
  const byId = new Map<string, FsrsReviewEvent>();
  for (const ev of events) {
    const existing = byId.get(ev.id);
    if (existing) {
      const identical =
        existing.node_id === ev.node_id &&
        existing.device_id === ev.device_id &&
        existing.reviewed_at === ev.reviewed_at &&
        existing.rating === ev.rating &&
        existing.algorithm_config_id === ev.algorithm_config_id;
      if (!identical) {
        throw new ConflictingReviewEventError(ev.id);
      }
      continue;
    }
    byId.set(ev.id, ev);
  }

  const ordered = Array.from(byId.values()).sort(compareFsrsReviewEvents);
  let card = createInitialFsrsCard(createdAtMs);
  const appliedIds: string[] = [];

  for (const ev of ordered) {
    const cfg = configs.get(ev.algorithm_config_id);
    if (!cfg) {
      throw new IncompatibleAlgorithmError(
        `Missing immutable algorithm_config '${ev.algorithm_config_id}' required to replay event '${ev.id}'`,
      );
    }
    const stepped = rateFsrsCard(card, ev.reviewed_at, ev.rating, cfg);
    card = stepped.card;
    appliedIds.push(ev.id);
  }

  return {
    card,
    due_at: card.due_ms,
    reps: card.reps,
    lapses: card.lapses,
    is_leech: isCardLeech(card),
    applied_event_ids: appliedIds,
  };
}
