import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyTopicAction,
  buildHeatmapSummary,
  buildPostponePreview,
  composeDailyQueue,
  computeStudyDayKey,
  createInitialFsrsCard,
  DEFAULT_EXERCISE_FSRS_CONFIG,
  DEFAULT_ITEM_FSRS_CONFIG,
  evaluateExerciseUnlock,
  rateFsrsCard,
  studyDayStartUtcMs,
  type QueueNodeCandidate,
  type RawActivityEvent,
} from '../index.js';

const TZ = 'Asia/Shanghai';

test('Section 3.4 Case 1: Soft prerequisite unlock (A & B -> Exercise; suspended stays suspended; never re-locks)', () => {
  // Only A understood, B still active -> remains locked
  const r1 = evaluateExerciseUnlock('locked', [
    { topicId: 'A', status: 'understood', deleted: false },
    { topicId: 'B', status: 'active', deleted: false },
  ]);
  assert.equal(r1.nextStatus, 'locked');
  assert.equal(r1.unlocked, false);
  assert.deepEqual(r1.blockingTopicIds, ['B']);

  // Both A understood and B digested -> unlocks once
  const r2 = evaluateExerciseUnlock('locked', [
    { topicId: 'A', status: 'understood', deleted: false },
    { topicId: 'B', status: 'digested', deleted: false },
  ]);
  assert.equal(r2.nextStatus, 'active');
  assert.equal(r2.unlocked, true);

  // Already active Exercise NEVER re-locks even if A returns to active for review
  const r3 = evaluateExerciseUnlock('active', [
    { topicId: 'A', status: 'active', deleted: false },
    { topicId: 'B', status: 'digested', deleted: false },
  ]);
  assert.equal(r3.nextStatus, 'active');
  assert.equal(r3.unlocked, false);

  // Suspended takes precedence over auto-unlock
  const r4 = evaluateExerciseUnlock('suspended', [
    { topicId: 'A', status: 'understood', deleted: false },
    { topicId: 'B', status: 'understood', deleted: false },
  ]);
  assert.equal(r4.nextStatus, 'suspended');
  assert.equal(r4.unlocked, false);
});

test('Section 3.4 Case 2: Short-term relearning step due at 12:00 waits at 11:59 and appears at 12:00 without double quota', () => {
  const t1159 = Date.UTC(2026, 10, 30, 3, 59, 0); // 11:59+08
  const t1200 = Date.UTC(2026, 10, 30, 4, 0, 0);  // 12:00+08

  // Rate empty card Again at 11:59 -> Learning state due at 12:00 (1m step)
  const rated = rateFsrsCard(createInitialFsrsCard(t1159), t1159, 1, DEFAULT_ITEM_FSRS_CONFIG);
  assert.equal(rated.card.state, 1);
  assert.equal(rated.card.due_ms, t1200);

  const node: QueueNodeCandidate = {
    id: 'nod_short_1',
    type: 'item',
    track_id: 'trk_1',
    chapter_id: 'ch_1',
    title: '指针退化',
    priority: 80,
    priority_boost: 0,
    boost_expires_at: null,
    status: 'active',
    due_at: rated.card.due_ms,
    postpone_until: null,
    fsrs: rated.card,
    deleted_at: null,
  };

  // At 11:59: NOT in queue yet, appears in waitingShortTerm with 60_000ms countdown
  const q1159 = composeDailyQueue({
    nodes: [node],
    nowMs: t1159,
    timeZone: TZ,
    processedNodeIdsToday: new Set(['nod_short_1']),
    processedCountByTypeToday: { item: 1, topic: 0, exercise: 0 },
    fsrsConfigByNodeType: { item: DEFAULT_ITEM_FSRS_CONFIG, exercise: DEFAULT_EXERCISE_FSRS_CONFIG },
  });
  assert.equal(q1159.queue.length, 0);
  assert.equal(q1159.waitingShortTerm.length, 1);
  assert.equal(q1159.waitingShortTerm[0]!.waitMs, 60_000);

  // At 12:00: appears in queue EVEN IF normal daily item quota is completely exhausted!
  const q1200 = composeDailyQueue({
    nodes: [node],
    nowMs: t1200,
    timeZone: TZ,
    budget: { item: 1, topic: 5, exercise: 3 },
    processedNodeIdsToday: new Set(['nod_short_1']),
    processedCountByTypeToday: { item: 1, topic: 0, exercise: 0 },
    fsrsConfigByNodeType: { item: DEFAULT_ITEM_FSRS_CONFIG, exercise: DEFAULT_EXERCISE_FSRS_CONFIG },
  });
  assert.equal(q1200.queue.length, 1);
  assert.equal(q1200.queue[0]!.nodeId, 'nod_short_1');
  assert.equal(q1200.queue[0]!.isShortTermStep, true);
  assert.equal(q1200.queue[0]!.alreadyCountedToday, true);
});

test('Section 3.4 Case 3: Gentle Postpone protects P0, Learning/Relearning, and boosted nodes without altering base due_at', () => {
  const nowMs = Date.UTC(2026, 10, 30, 5, 0, 0); // 13:00+08
  const nodes: QueueNodeCandidate[] = [];
  // Budget B = 4 -> trigger threshold > 1.5*4 = 6. Create 10 due items (2 protected P0, 1 boosted, 7 normal)
  for (let i = 0; i < 10; i++) {
    nodes.push({
      id: `item_${String(i).padStart(2, '0')}`,
      type: 'item',
      track_id: 'trk_1',
      chapter_id: null,
      title: `Card ${i}`,
      priority: i < 2 ? 95 : 50 + i, // 0,1 are P0 protected
      priority_boost: i === 2 ? 15 : 0, // 2 is boosted protected
      boost_expires_at: i === 2 ? nowMs + 86_400_000 : null,
      status: 'active',
      due_at: nowMs - (10 - i) * 3_600_000,
      postpone_until: null,
      fsrs: createInitialFsrsCard(nowMs - 86_400_000),
      deleted_at: null,
    });
  }

  const preview = buildPostponePreview({
    nodes,
    nowMs,
    timeZone: TZ,
    remainingBudgetByType: { item: 4, topic: 5, exercise: 3 },
    processedNodeIdsToday: new Set(),
  });

  // Overflow = 10 - 4 = 6 movable items; none of item_00, item_01, item_02 may be moved!
  assert.equal(preview.moves.length, 6);
  const movedIds = new Set(preview.moves.map((m) => m.nodeId));
  assert.equal(movedIds.has('item_00'), false);
  assert.equal(movedIds.has('item_01'), false);
  assert.equal(movedIds.has('item_02'), false);
  assert.equal(preview.byTrack.item.protectedCount, 3);
  for (const mv of preview.moves) {
    assert.ok(mv.newPostponeUntil > nowMs);
    assert.ok(mv.baseDueAt <= nowMs);
  }
});

test('Section 3.4 Case 5: 03:59:59 vs 04:00:00 study day split & max 2 advance_topic scores per node per day', () => {
  const t0359 = Date.UTC(2026, 10, 29, 19, 59, 59); // 2026-11-30 03:59:59+08 -> 2026-11-29
  const t0400 = Date.UTC(2026, 10, 29, 20, 0, 0);   // 2026-11-30 04:00:00+08 -> 2026-11-30
  assert.equal(computeStudyDayKey(t0359, TZ), '2026-11-29');
  assert.equal(computeStudyDayKey(t0400, TZ), '2026-11-30');

  const events: RawActivityEvent[] = [
    // Yesterday 03:59:59 -> 10 points -> qualifies streak day 2026-11-29
    {
      id: 'ev_y1',
      source_command_id: 'op_y1',
      event_type: 'solve_exercise_solo',
      node_id: 'ex_1',
      track_id: 'trk_c',
      created_at: t0359,
      study_day_key: '2026-11-29',
      score: 5,
      duration_sec: 0,
    },
    {
      id: 'ev_y2',
      source_command_id: 'op_y2',
      event_type: 'solve_exercise_solo',
      node_id: 'ex_2',
      track_id: 'trk_c',
      created_at: t0359,
      study_day_key: '2026-11-29',
      score: 5,
      duration_sec: 0,
    },
    // Today 04:00:00 -> 4 advance_topic events for the SAME topic across 2 devices -> capped at 2 * 3 = 6 pts
    ...[1, 2, 3, 4].map((i) => ({
      id: `ev_t${i}`,
      source_command_id: `op_t${i}`,
      event_type: 'advance_topic',
      node_id: 'top_same',
      track_id: 'trk_la',
      created_at: t0400 + i * 1000,
      study_day_key: '2026-11-30',
      score: 3,
      duration_sec: 0,
    })),
  ];

  const hm = buildHeatmapSummary({
    allEvents: events,
    todayKey: '2026-11-30',
    numDays: 7,
  });
  const yesterday = hm.days.find((d) => d.studyDayKey === '2026-11-29')!;
  const today = hm.days.find((d) => d.studyDayKey === '2026-11-30')!;
  assert.equal(yesterday.score, 10);
  assert.equal(yesterday.level, 2);
  assert.equal(today.score, 6); // 4 events capped to 2 -> 6 pts!
  assert.equal(today.level, 1);
  // Today not finished yet (<10), so global streak preserves yesterday's streak = 1 without breaking!
  assert.equal(hm.todayCompletedGlobal, false);
  assert.equal(hm.todayRemainingGlobal, 4);
  assert.equal(hm.currentStreakGlobal, 1);
});

test('Topic A-factor progressive scheduling uses study calendar days and understood extends once', () => {
  const nowMs = Date.UTC(2026, 10, 30, 5, 0, 0); // 2026-11-30 13:00+08
  const rAdv = applyTopicAction(
    {
      status: 'active',
      priority: 80,
      priority_boost: 0,
      boost_expires_at: null,
      a_factor: 1.6,
      interval_days: 5,
    },
    'topic_advance',
    nowMs,
    TZ,
  );
  // 5 * 1.6 * (0.85 + 0.30 * 0.20) = 8 * 0.91 = 7.28 -> round = 7
  assert.equal(rAdv.interval_days, 7);
  assert.equal(rAdv.due_at, studyDayStartUtcMs('2026-12-07', TZ));
  assert.equal(rAdv.earnsAdvanceScore, true);

  const rUnder1 = applyTopicAction(
    {
      status: 'active',
      priority: 80,
      priority_boost: 0,
      boost_expires_at: null,
      a_factor: 1.6,
      interval_days: 5,
    },
    'topic_understood',
    nowMs,
    TZ,
  );
  assert.equal(rUnder1.status, 'understood');
  assert.equal(rUnder1.interval_days, 9);
  assert.equal(rUnder1.shouldCheckDownstreamUnlock, true);

  // Repeated understood does NOT extend interval again
  const rUnder2 = applyTopicAction(
    {
      status: 'understood',
      priority: 80,
      priority_boost: 0,
      boost_expires_at: null,
      a_factor: 1.6,
      interval_days: 9,
    },
    'topic_understood',
    nowMs,
    TZ,
  );
  assert.equal(rUnder2.interval_days, 9);
  assert.equal(rUnder2.earnsAdvanceScore, false);
});
