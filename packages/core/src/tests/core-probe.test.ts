import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySearchQuery,
  computeRetrievability,
  computeStudyDayKey,
  ConflictingReviewEventError,
  createInitialFsrsCard,
  DEFAULT_EXERCISE_FSRS_CONFIG,
  DEFAULT_ITEM_FSRS_CONFIG,
  getInstalledFsrsRuntimeVersion,
  IncompatibleAlgorithmError,
  LOCKED_FSRS_LIBRARY_VERSION,
  rateFsrsCard,
  replayFsrsCard,
  type AlgorithmConfigSnapshot,
  type FsrsReviewEvent,
} from '../index.js';

const CREATED_AT = Date.UTC(2026, 10, 1, 8, 0, 0); // 2026-11-01T08:00:00Z

test('FSRS runtime version matches locked version constant', () => {
  assert.equal(getInstalledFsrsRuntimeVersion(), LOCKED_FSRS_LIBRARY_VERSION);
});

test('Empty card creation, rating 1..4, and null retrievability for New card', () => {
  const empty = createInitialFsrsCard(CREATED_AT);
  assert.equal(empty.state, 0);
  assert.equal(empty.reps, 0);
  assert.equal(empty.lapses, 0);
  assert.equal(computeRetrievability(empty, CREATED_AT, DEFAULT_ITEM_FSRS_CONFIG), null);

  for (const rating of [1, 2, 3, 4] as const) {
    const res = rateFsrsCard(empty, CREATED_AT + 60_000, rating, DEFAULT_ITEM_FSRS_CONFIG);
    assert.equal(res.card.reps, 1);
    assert.ok(res.card.due_ms > CREATED_AT + 60_000);
    const r = computeRetrievability(res.card, CREATED_AT + 86_400_000, DEFAULT_ITEM_FSRS_CONFIG);
    assert.ok(r !== null && r > 0 && r <= 1);
  }
});

test('Deterministic replay: same-millisecond dual-device events converge identically regardless of arrival order', () => {
  const configs = new Map<string, AlgorithmConfigSnapshot>([
    [DEFAULT_ITEM_FSRS_CONFIG.id, DEFAULT_ITEM_FSRS_CONFIG],
    [DEFAULT_EXERCISE_FSRS_CONFIG.id, DEFAULT_EXERCISE_FSRS_CONFIG],
  ]);

  const sameMs = CREATED_AT + 3_600_000;
  const evA: FsrsReviewEvent = {
    id: 'rev_001_a',
    node_id: 'nod_ptr_1',
    device_id: 'dev_alpha',
    reviewed_at: sameMs,
    rating: 3, // Good
    algorithm_config_id: DEFAULT_ITEM_FSRS_CONFIG.id,
  };
  const evB: FsrsReviewEvent = {
    id: 'rev_001_b',
    node_id: 'nod_ptr_1',
    device_id: 'dev_beta',
    reviewed_at: sameMs, // exact same millisecond
    rating: 1, // Again
    algorithm_config_id: DEFAULT_ITEM_FSRS_CONFIG.id,
  };
  const evC: FsrsReviewEvent = {
    id: 'rev_002_a',
    node_id: 'nod_ptr_1',
    device_id: 'dev_alpha',
    reviewed_at: sameMs + 600_000,
    rating: 3,
    algorithm_config_id: DEFAULT_ITEM_FSRS_CONFIG.id,
  };

  // Arrival order 1 (plus duplicate retry of evA)
  const res1 = replayFsrsCard(CREATED_AT, [evA, evB, evA, evC], configs);
  // Arrival order 2 (reversed)
  const res2 = replayFsrsCard(CREATED_AT, [evC, evB, evA], configs);

  assert.deepEqual(res1, res2);
  assert.equal(res1.reps, 3);
  assert.deepEqual(res1.applied_event_ids, ['rev_001_a', 'rev_001_b', 'rev_002_a']);
});

test('Replay rejects missing algorithm config and conflicting duplicate event IDs', () => {
  const configs = new Map<string, AlgorithmConfigSnapshot>([
    [DEFAULT_ITEM_FSRS_CONFIG.id, DEFAULT_ITEM_FSRS_CONFIG],
  ]);

  assert.throws(
    () =>
      replayFsrsCard(
        CREATED_AT,
        [
          {
            id: 'rev_unknown_cfg',
            node_id: 'n1',
            device_id: 'd1',
            reviewed_at: CREATED_AT + 1000,
            rating: 3,
            algorithm_config_id: 'fsrs-unknown-v99',
          },
        ],
        configs,
      ),
    IncompatibleAlgorithmError,
  );

  assert.throws(
    () =>
      replayFsrsCard(
        CREATED_AT,
        [
          {
            id: 'rev_dup',
            node_id: 'n1',
            device_id: 'd1',
            reviewed_at: CREATED_AT + 1000,
            rating: 3,
            algorithm_config_id: DEFAULT_ITEM_FSRS_CONFIG.id,
          },
          {
            id: 'rev_dup',
            node_id: 'n1',
            device_id: 'd1',
            reviewed_at: CREATED_AT + 1000,
            rating: 1, // conflicting rating!
            algorithm_config_id: DEFAULT_ITEM_FSRS_CONFIG.id,
          },
        ],
        configs,
      ),
    ConflictingReviewEventError,
  );
});

test('Study day cutoff at 04:00 Asia/Shanghai', () => {
  // 2026-11-30 03:59:59+08:00 == 2026-11-29T19:59:59Z
  const beforeCutoff = Date.UTC(2026, 10, 29, 19, 59, 59);
  // 2026-11-30 04:00:00+08:00 == 2026-11-29T20:00:00Z
  const atCutoff = Date.UTC(2026, 10, 29, 20, 0, 0);

  assert.equal(computeStudyDayKey(beforeCutoff, 'Asia/Shanghai'), '2026-11-29');
  assert.equal(computeStudyDayKey(atCutoff, 'Asia/Shanghai'), '2026-11-30');
});

test('Search query router handles empty, short Chinese (<3), and >=3 trigram literal phrases', () => {
  assert.equal(classifySearchQuery('   ', true).mode, 'empty');
  assert.equal(classifySearchQuery('栈', true).mode, 'instr_fallback');
  assert.equal(classifySearchQuery('矩阵', true).mode, 'instr_fallback');

  const trigramHit = classifySearchQuery('矩阵可逆', true);
  assert.equal(trigramHit.mode, 'fts_trigram');
  if (trigramHit.mode === 'fts_trigram') {
    assert.equal(trigramHit.ftsPhrase, '"矩阵可逆"');
  }

  const quotedHit = classifySearchQuery('a"b"c', true);
  assert.equal(quotedHit.mode, 'fts_trigram');
  if (quotedHit.mode === 'fts_trigram') {
    assert.equal(quotedHit.ftsPhrase, '"a""b""c"');
  }

  assert.equal(classifySearchQuery('矩阵可逆', false).mode, 'instr_fallback');
});
