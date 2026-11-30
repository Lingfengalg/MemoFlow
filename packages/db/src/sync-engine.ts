import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ulid } from 'ulid';
import {
  createInitialFsrsCard,
  DEFAULT_STUDY_CUTOFF_HOUR,
  evaluateExerciseUnlock,
  MEMOFLOW_SYNC_PROTOCOL_VERSION,
  replayFsrsCard,
  replayTopicReviews,
  SYNC_LIMITS,
  SYNCABLE_SETTING_KEYS,
  validateSyncEnvelope,
  type AlgorithmConfigSnapshot,
  type EditableEntityKind,
  type EditableSyncMutation,
  type FsrsRatingValue,
  type FsrsReviewEvent,
  type NodeStatus,
  type NodeType,
  type SyncConflictBackupRecord,
  type SyncEnvelope,
  type SyncMutation,
  type SyncPullEntry,
  type SyncPushItemResult,
  type TopicReviewAction,
  type TopicReviewReplayEvent,
  type TopicStatus,
} from '@memoflow/core';
import { hashCanonicalRequest } from './receipts.js';
import {
  pickAllowedSyncFields,
  readLocalStateJson,
  writeLocalStateJson,
} from './sync-capture.js';

function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sort);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = sort(val);
    }
    return out;
  };
  return JSON.stringify(sort(value));
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function getCutoffHourInTx(db: DatabaseSync): number {
  const row = db
    .prepare(`SELECT value_json FROM app_settings WHERE key = 'cutoff_hour'`)
    .get() as { value_json: string } | undefined;
  if (!row) return DEFAULT_STUDY_CUTOFF_HOUR;
  const parsed = Number(JSON.parse(row.value_json));
  return Number.isInteger(parsed) ? parsed : DEFAULT_STUDY_CUTOFF_HOUR;
}

function reevaluateLockedExerciseSyncInTx(db: DatabaseSync, exerciseId: string, nowMs: number): void {
  const ex = db
    .prepare('SELECT id, type, status, created_at, fsrs_json, deleted_at FROM nodes WHERE id = ?')
    .get(exerciseId) as
    | {
        id: string;
        type: NodeType;
        status: NodeStatus;
        created_at: number;
        fsrs_json: string | null;
        deleted_at: number | null;
      }
    | undefined;
  if (!ex || ex.deleted_at !== null || ex.type !== 'exercise' || ex.status !== 'locked') {
    return;
  }

  const prereqRows = db
    .prepare(
      `SELECT l.from_node_id AS topic_id, n.status AS status, n.deleted_at AS deleted_at
       FROM node_links l
       JOIN nodes n ON n.id = l.from_node_id
       WHERE l.to_node_id = ? AND l.relation = 'prerequisite' AND l.deleted_at IS NULL`,
    )
    .all(exerciseId) as Array<{ topic_id: string; status: TopicStatus; deleted_at: number | null }>;

  const evalRes = evaluateExerciseUnlock(
    'locked',
    prereqRows.map((p) => ({
      topicId: p.topic_id,
      status: p.status,
      deleted: p.deleted_at !== null,
    })),
  );
  if (!evalRes.unlocked) return;

  const fsrsJson = ex.fsrs_json ?? JSON.stringify(createInitialFsrsCard(ex.created_at));
  db.prepare(`UPDATE nodes SET status = 'active', fsrs_json = ?, due_at = COALESCE(due_at, ?) WHERE id = ?`).run(
    fsrsJson,
    nowMs,
    exerciseId,
  );
}

/**
 * Deterministically recomputes derived scheduling projections for a single node from its
 * immutable creation timestamp and append-only `review_logs`. Never generates new `activity_events`.
 * Deleted nodes preserve history without ever being revived into the queue.
 */
export function replayNodeProjectionInTx(db: DatabaseSync, nodeId: string, nowMs: number = Date.now()): void {
  const node = db
    .prepare(
      `SELECT id, type, status, created_at, deleted_at, priority, priority_boost, boost_expires_at,
              a_factor, interval_days, due_at, postpone_until, fsrs_json
       FROM nodes WHERE id = ?`,
    )
    .get(nodeId) as
    | {
        id: string;
        type: NodeType;
        status: NodeStatus;
        created_at: number;
        deleted_at: number | null;
        priority: number;
        priority_boost: number;
        boost_expires_at: number | null;
        a_factor: number;
        interval_days: number;
        due_at: number | null;
        postpone_until: number | null;
        fsrs_json: string | null;
      }
    | undefined;
  if (!node) return;

  if (node.type === 'item' || node.type === 'exercise') {
    if (node.type === 'exercise' && node.status === 'locked' && node.deleted_at === null) {
      reevaluateLockedExerciseSyncInTx(db, node.id, nowMs);
    }

    const logRows = db
      .prepare(
        `SELECT id, node_id, device_id, reviewed_at, rating, algorithm_config_id
         FROM review_logs
         WHERE node_id = ? AND action = 'fsrs_rate'
         ORDER BY reviewed_at ASC, device_id ASC, id ASC`,
      )
      .all(nodeId) as Array<{
      id: string;
      node_id: string;
      device_id: string;
      reviewed_at: number;
      rating: FsrsRatingValue;
      algorithm_config_id: string;
    }>;

    if (logRows.length === 0) {
      if (node.status === 'active' && !node.fsrs_json) {
        const initCard = createInitialFsrsCard(node.created_at);
        db.prepare(
          `UPDATE nodes SET fsrs_json = ?, due_at = COALESCE(due_at, ?), reps = 0, lapses = 0, is_leech = 0 WHERE id = ?`,
        ).run(JSON.stringify(initCard), node.created_at, node.id);
      }
      return;
    }

    const configIds = Array.from(new Set(logRows.map((r) => r.algorithm_config_id)));
    const configMap = new Map<string, AlgorithmConfigSnapshot>();
    const cfgStmt = db.prepare('SELECT id, library_version, params_json FROM algorithm_configs WHERE id = ?');
    for (const cid of configIds) {
      const cRow = cfgStmt.get(cid) as { id: string; library_version: string; params_json: string } | undefined;
      if (cRow) {
        configMap.set(cid, {
          id: cRow.id,
          library_version: cRow.library_version,
          params: JSON.parse(cRow.params_json),
        });
      }
    }

    const events: FsrsReviewEvent[] = logRows.map((r) => ({
      id: r.id,
      node_id: r.node_id,
      device_id: r.device_id,
      reviewed_at: r.reviewed_at,
      rating: r.rating,
      algorithm_config_id: r.algorithm_config_id,
    }));

    const replayed = replayFsrsCard(node.created_at, events, configMap);
    db.prepare(
      `UPDATE nodes
       SET fsrs_json = ?, due_at = ?, reps = ?, lapses = ?, is_leech = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify(replayed.card),
      replayed.due_at,
      replayed.reps,
      replayed.lapses,
      replayed.is_leech ? 1 : 0,
      node.id,
    );
    return;
  }

  // Topic deterministic replay
  const topicLogs = db
    .prepare(
      `SELECT id, device_id, reviewed_at, study_tz, action
       FROM review_logs
       WHERE node_id = ? AND action IN ('topic_snooze', 'topic_advance', 'topic_understood', 'topic_digest')
       ORDER BY reviewed_at ASC, device_id ASC, id ASC`,
    )
    .all(nodeId) as Array<{
    id: string;
    device_id: string;
    reviewed_at: number;
    study_tz: string;
    action: TopicReviewAction;
  }>;

  if (topicLogs.length > 0) {
    const cutoffHour = getCutoffHourInTx(db);
    const replayEvents: TopicReviewReplayEvent[] = topicLogs.map((r) => ({
      id: r.id,
      device_id: r.device_id,
      reviewed_at: r.reviewed_at,
      study_tz: r.study_tz,
      action: r.action,
    }));

    const replayed = replayTopicReviews(
      {
        created_at: node.created_at,
        priority: node.priority,
        priority_boost: node.priority_boost,
        boost_expires_at: node.boost_expires_at,
        a_factor: node.a_factor,
        suspended: node.status === 'suspended',
        cutoffHour,
      },
      replayEvents,
    );

    // Respect active backtrack boost if boost was applied after the latest topic review
    const latestReviewAt = topicLogs[topicLogs.length - 1]!.reviewed_at;
    const boostStartedAt =
      node.priority_boost > 0 && node.boost_expires_at !== null
        ? node.boost_expires_at - 7 * 86_400_000
        : null;
    const keepBacktrackedActive =
      boostStartedAt !== null && boostStartedAt > latestReviewAt && node.status === 'active';

    const finalStatus = keepBacktrackedActive ? 'active' : replayed.status;
    const finalDue = keepBacktrackedActive ? boostStartedAt : replayed.due_at;

    db.prepare(
      `UPDATE nodes SET status = ?, interval_days = ?, due_at = ?, reps = ? WHERE id = ?`,
    ).run(finalStatus, replayed.interval_days, finalDue, replayed.reps, node.id);

    if (finalStatus === 'understood' || finalStatus === 'digested' || node.deleted_at !== null) {
      const downstream = db
        .prepare(
          `SELECT to_node_id FROM node_links WHERE from_node_id = ? AND relation = 'prerequisite' AND deleted_at IS NULL`,
        )
        .all(node.id) as Array<{ to_node_id: string }>;
      for (const d of downstream) {
        reevaluateLockedExerciseSyncInTx(db, d.to_node_id, nowMs);
      }
    }
  } else if (node.deleted_at !== null) {
    const downstream = db
      .prepare(
        `SELECT to_node_id FROM node_links WHERE from_node_id = ? AND relation = 'prerequisite' AND deleted_at IS NULL`,
      )
      .all(node.id) as Array<{ to_node_id: string }>;
    for (const d of downstream) {
      reevaluateLockedExerciseSyncInTx(db, d.to_node_id, nowMs);
    }
  }
}

function readEditableEntityRow(
  db: DatabaseSync,
  kind: EditableEntityKind,
  id: string,
): Record<string, unknown> | null {
  let row: Record<string, unknown> | undefined;
  switch (kind) {
    case 'track':
      row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      break;
    case 'chapter':
      row = db.prepare('SELECT * FROM chapters WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      break;
    case 'document':
      row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      break;
    case 'reading_anchor':
      row = db.prepare('SELECT * FROM reading_anchors WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      break;
    case 'node':
      row = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      break;
    case 'node_link':
      row = db.prepare('SELECT * FROM node_links WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      break;
    case 'app_setting':
      row = db.prepare('SELECT key, value_json FROM app_settings WHERE key = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      break;
  }
  return row ? pickAllowedSyncFields(kind, row) : null;
}

function applyEditableMutationToTableInTx(
  db: DatabaseSync,
  m: EditableSyncMutation,
  nowMs: number,
  affectedNodeIds: Set<string>,
): Record<string, unknown> {
  const d = m.data;
  const deletedAt = m.op === 'delete' ? Number(d.deleted_at ?? nowMs) : m.op === 'restore' ? null : ((d.deleted_at as number | null | undefined) ?? null);

  switch (m.kind) {
    case 'track': {
      const existing = db.prepare('SELECT * FROM tracks WHERE id = ?').get(m.id) as Record<string, unknown> | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO tracks(id, name, slug, color, description, default_priority, fsrs_retention, sort_order, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id,
          String(d.name ?? ''),
          String(d.slug ?? m.id),
          String(d.color ?? '#1b7a43'),
          String(d.description ?? ''),
          Number(d.default_priority ?? 75),
          d.fsrs_retention !== undefined && d.fsrs_retention !== null ? Number(d.fsrs_retention) : null,
          Number(d.sort_order ?? 0),
          deletedAt,
        );
      } else {
        db.prepare(
          `UPDATE tracks
           SET name = ?, slug = ?, color = ?, description = ?, default_priority = ?, fsrs_retention = ?, sort_order = ?, deleted_at = ?
           WHERE id = ?`,
        ).run(
          d.name !== undefined ? String(d.name) : String(existing.name),
          d.slug !== undefined ? String(d.slug) : String(existing.slug),
          d.color !== undefined ? String(d.color) : String(existing.color),
          d.description !== undefined ? String(d.description) : String(existing.description),
          d.default_priority !== undefined ? Number(d.default_priority) : Number(existing.default_priority),
          d.fsrs_retention !== undefined ? (d.fsrs_retention === null ? null : Number(d.fsrs_retention)) : (existing.fsrs_retention as number | null),
          d.sort_order !== undefined ? Number(d.sort_order) : Number(existing.sort_order),
          deletedAt,
          m.id,
        );
      }
      return readEditableEntityRow(db, 'track', m.id)!;
    }

    case 'chapter': {
      const existing = db.prepare('SELECT * FROM chapters WHERE id = ?').get(m.id) as Record<string, unknown> | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO chapters(id, track_id, title, parent_chapter_id, sort_order, document_id, page_start, page_end, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id,
          String(d.track_id),
          String(d.title ?? ''),
          (d.parent_chapter_id as string | null | undefined) ?? null,
          Number(d.sort_order ?? 0),
          (d.document_id as string | null | undefined) ?? null,
          d.page_start !== undefined && d.page_start !== null ? Number(d.page_start) : null,
          d.page_end !== undefined && d.page_end !== null ? Number(d.page_end) : null,
          deletedAt,
        );
      } else {
        db.prepare(
          `UPDATE chapters
           SET track_id = ?, title = ?, parent_chapter_id = ?, sort_order = ?, document_id = ?, page_start = ?, page_end = ?, deleted_at = ?
           WHERE id = ?`,
        ).run(
          d.track_id !== undefined ? String(d.track_id) : String(existing.track_id),
          d.title !== undefined ? String(d.title) : String(existing.title),
          d.parent_chapter_id !== undefined ? (d.parent_chapter_id as string | null) : (existing.parent_chapter_id as string | null),
          d.sort_order !== undefined ? Number(d.sort_order) : Number(existing.sort_order),
          d.document_id !== undefined ? (d.document_id as string | null) : (existing.document_id as string | null),
          d.page_start !== undefined ? (d.page_start === null ? null : Number(d.page_start)) : (existing.page_start as number | null),
          d.page_end !== undefined ? (d.page_end === null ? null : Number(d.page_end)) : (existing.page_end as number | null),
          deletedAt,
          m.id,
        );
      }
      return readEditableEntityRow(db, 'chapter', m.id)!;
    }

    case 'document': {
      const existing = db.prepare('SELECT * FROM documents WHERE id = ?').get(m.id) as Record<string, unknown> | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO documents(id, track_id, title, file_ext, blob_sha256, total_pages, outline_json, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id,
          (d.track_id as string | null | undefined) ?? null,
          String(d.title ?? ''),
          String(d.file_ext),
          String(d.blob_sha256),
          Math.max(1, Number(d.total_pages ?? 1)),
          (d.outline_json as string | null | undefined) ?? null,
          deletedAt,
        );
      } else {
        db.prepare(
          `UPDATE documents
           SET track_id = ?, title = ?, total_pages = ?, outline_json = ?, deleted_at = ?
           WHERE id = ?`,
        ).run(
          d.track_id !== undefined ? (d.track_id as string | null) : (existing.track_id as string | null),
          d.title !== undefined ? String(d.title) : String(existing.title),
          d.total_pages !== undefined ? Math.max(1, Number(d.total_pages)) : Number(existing.total_pages),
          d.outline_json !== undefined ? (d.outline_json as string | null) : (existing.outline_json as string | null),
          deletedAt,
          m.id,
        );
      }
      return readEditableEntityRow(db, 'document', m.id)!;
    }

    case 'reading_anchor': {
      const existing = db.prepare('SELECT * FROM reading_anchors WHERE id = ?').get(m.id) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO reading_anchors(
             id, document_id, page_number, rect_json, selected_text, surrounding_text,
             crop_blob_sha256, user_question, created_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id,
          String(d.document_id),
          d.page_number !== undefined && d.page_number !== null ? Number(d.page_number) : null,
          (d.rect_json as string | null | undefined) ?? null,
          String(d.selected_text ?? ''),
          String(d.surrounding_text ?? ''),
          (d.crop_blob_sha256 as string | null | undefined) ?? null,
          String(d.user_question ?? ''),
          Number(d.created_at ?? nowMs),
          deletedAt,
        );
      } else {
        db.prepare(
          `UPDATE reading_anchors
           SET page_number = ?, rect_json = ?, selected_text = ?, surrounding_text = ?,
               crop_blob_sha256 = ?, user_question = ?, deleted_at = ?
           WHERE id = ?`,
        ).run(
          d.page_number !== undefined ? (d.page_number === null ? null : Number(d.page_number)) : (existing.page_number as number | null),
          d.rect_json !== undefined ? (d.rect_json as string | null) : (existing.rect_json as string | null),
          d.selected_text !== undefined ? String(d.selected_text) : String(existing.selected_text),
          d.surrounding_text !== undefined ? String(d.surrounding_text) : String(existing.surrounding_text),
          d.crop_blob_sha256 !== undefined ? (d.crop_blob_sha256 as string | null) : (existing.crop_blob_sha256 as string | null),
          d.user_question !== undefined ? String(d.user_question) : String(existing.user_question),
          deletedAt,
          m.id,
        );
      }
      return readEditableEntityRow(db, 'reading_anchor', m.id)!;
    }

    case 'node': {
      const existing = db.prepare('SELECT * FROM nodes WHERE id = ?').get(m.id) as Record<string, unknown> | undefined;
      if (!existing) {
        const type = String(d.type) as NodeType;
        const createdAt = Number(d.created_at ?? nowMs);
        const status = String(d.status ?? (type === 'item' ? 'active' : type === 'exercise' ? 'locked' : 'active'));
        let initFsrs: string | null = null;
        let initDue: number | null = null;
        if ((type === 'item' || type === 'exercise') && status === 'active') {
          initFsrs = JSON.stringify(createInitialFsrsCard(createdAt));
          initDue = createdAt;
        } else if (type === 'topic' && status === 'active') {
          initDue = createdAt;
        }

        db.prepare(
          `INSERT INTO nodes(
             id, type, track_id, chapter_id, parent_id, document_id, origin_anchor_id,
             title, content_md, answer_md, card_subtype, source_url, source_code_ref,
             tags_json, priority, priority_boost, boost_expires_at, status, a_factor,
             due_at, postpone_until, fsrs_json, ai_audit_note, created_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id,
          type,
          String(d.track_id),
          (d.chapter_id as string | null | undefined) ?? null,
          (d.parent_id as string | null | undefined) ?? null,
          (d.document_id as string | null | undefined) ?? null,
          (d.origin_anchor_id as string | null | undefined) ?? null,
          String(d.title ?? ''),
          String(d.content_md ?? ''),
          String(d.answer_md ?? ''),
          (d.card_subtype as string | null | undefined) ?? null,
          (d.source_url as string | null | undefined) ?? null,
          (d.source_code_ref as string | null | undefined) ?? null,
          String(d.tags_json ?? '[]'),
          Number(d.priority ?? 75),
          Number(d.priority_boost ?? 0),
          d.boost_expires_at !== undefined && d.boost_expires_at !== null ? Number(d.boost_expires_at) : null,
          status,
          Number(d.a_factor ?? 1.6),
          initDue,
          d.postpone_until !== undefined && d.postpone_until !== null ? Number(d.postpone_until) : null,
          initFsrs,
          String(d.ai_audit_note ?? ''),
          createdAt,
          deletedAt,
        );
      } else {
        // Strictly update ONLY editable fields — never overwrite immutable id/type/created_at or derived FSRS projection
        db.prepare(
          `UPDATE nodes
           SET track_id = ?, chapter_id = ?, parent_id = ?, document_id = ?, origin_anchor_id = ?,
               title = ?, content_md = ?, answer_md = ?, card_subtype = ?, source_url = ?, source_code_ref = ?,
               tags_json = ?, priority = ?, priority_boost = ?, boost_expires_at = ?,
               status = ?, a_factor = ?, postpone_until = ?, ai_audit_note = ?, deleted_at = ?
           WHERE id = ?`,
        ).run(
          d.track_id !== undefined ? String(d.track_id) : String(existing.track_id),
          d.chapter_id !== undefined ? (d.chapter_id as string | null) : (existing.chapter_id as string | null),
          d.parent_id !== undefined ? (d.parent_id as string | null) : (existing.parent_id as string | null),
          d.document_id !== undefined ? (d.document_id as string | null) : (existing.document_id as string | null),
          d.origin_anchor_id !== undefined ? (d.origin_anchor_id as string | null) : (existing.origin_anchor_id as string | null),
          d.title !== undefined ? String(d.title) : String(existing.title),
          d.content_md !== undefined ? String(d.content_md) : String(existing.content_md),
          d.answer_md !== undefined ? String(d.answer_md) : String(existing.answer_md),
          d.card_subtype !== undefined ? (d.card_subtype as string | null) : (existing.card_subtype as string | null),
          d.source_url !== undefined ? (d.source_url as string | null) : (existing.source_url as string | null),
          d.source_code_ref !== undefined ? (d.source_code_ref as string | null) : (existing.source_code_ref as string | null),
          d.tags_json !== undefined ? String(d.tags_json) : String(existing.tags_json),
          d.priority !== undefined ? Number(d.priority) : Number(existing.priority),
          d.priority_boost !== undefined ? Number(d.priority_boost) : Number(existing.priority_boost),
          d.boost_expires_at !== undefined
            ? (d.boost_expires_at === null ? null : Number(d.boost_expires_at))
            : (existing.boost_expires_at as number | null),
          d.status !== undefined ? String(d.status) : String(existing.status),
          d.a_factor !== undefined ? Number(d.a_factor) : Number(existing.a_factor),
          d.postpone_until !== undefined
            ? (d.postpone_until === null ? null : Number(d.postpone_until))
            : (existing.postpone_until as number | null),
          d.ai_audit_note !== undefined ? String(d.ai_audit_note) : String(existing.ai_audit_note),
          deletedAt,
          m.id,
        );
      }
      affectedNodeIds.add(m.id);
      return readEditableEntityRow(db, 'node', m.id)!;
    }

    case 'node_link': {
      const existing = db.prepare('SELECT * FROM node_links WHERE id = ?').get(m.id) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO node_links(id, from_node_id, to_node_id, relation, note, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id,
          String(d.from_node_id),
          String(d.to_node_id),
          String(d.relation),
          String(d.note ?? ''),
          deletedAt,
        );
      } else {
        db.prepare(
          `UPDATE node_links SET note = ?, deleted_at = ? WHERE id = ?`,
        ).run(
          d.note !== undefined ? String(d.note) : String(existing.note),
          deletedAt,
          m.id,
        );
      }
      if (String(d.relation ?? existing?.relation) === 'prerequisite') {
        affectedNodeIds.add(String(d.to_node_id ?? existing?.to_node_id));
      }
      return readEditableEntityRow(db, 'node_link', m.id)!;
    }

    case 'app_setting': {
      const key = String(d.key ?? m.id);
      const valJson = String(d.value_json);
      db.prepare(
        `INSERT INTO app_settings(key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      ).run(key, valJson);
      return readEditableEntityRow(db, 'app_setting', key)!;
    }
  }
}

function applyAppendOnlyMutationInTx(
  db: DatabaseSync,
  m: Extract<SyncMutation, { op: 'append' }>,
  affectedNodeIds: Set<string>,
  isClientPull: boolean,
): { ok: true } | { ok: false; currentSnapshot: Record<string, unknown>; reason: string } {
  const d = m.data;
  switch (m.kind) {
    case 'blob_meta': {
      const sha = String(d.sha256 ?? m.id);
      const existing = db.prepare('SELECT sha256, size_bytes, mime_type FROM blobs WHERE sha256 = ?').get(sha) as
        | Record<string, unknown>
        | undefined;
      const incoming = { sha256: sha, size_bytes: Number(d.size_bytes), mime_type: String(d.mime_type) };
      if (existing) {
        if (Number(existing.size_bytes) !== incoming.size_bytes || String(existing.mime_type) !== incoming.mime_type) {
          return { ok: false, currentSnapshot: existing, reason: `Conflicting blob_meta for '${sha}'` };
        }
      } else {
        db.prepare('INSERT INTO blobs(sha256, size_bytes, mime_type) VALUES (?, ?, ?)').run(
          incoming.sha256,
          incoming.size_bytes,
          incoming.mime_type,
        );
      }
      if (isClientPull) {
        db.prepare(
          `INSERT OR IGNORE INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at)
           VALUES (?, 0, NULL, NULL)`,
        ).run(sha);
      }
      return { ok: true };
    }

    case 'algorithm_config': {
      const id = String(d.id ?? m.id);
      const existing = db
        .prepare('SELECT id, library_version, params_json FROM algorithm_configs WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined;
      const incoming = {
        id,
        library_version: String(d.library_version),
        params_json: String(d.params_json),
      };
      if (existing) {
        if (
          String(existing.library_version) !== incoming.library_version ||
          hashValue(JSON.parse(String(existing.params_json))) !== hashValue(JSON.parse(incoming.params_json))
        ) {
          return { ok: false, currentSnapshot: existing, reason: `Conflicting algorithm_config '${id}'` };
        }
        return { ok: true };
      }
      db.prepare('INSERT INTO algorithm_configs(id, library_version, params_json) VALUES (?, ?, ?)').run(
        incoming.id,
        incoming.library_version,
        incoming.params_json,
      );
      return { ok: true };
    }

    case 'review_log': {
      const id = String(d.id ?? m.id);
      const existing = db.prepare('SELECT * FROM review_logs WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      const incoming = {
        id,
        node_id: String(d.node_id),
        device_id: String(d.device_id),
        reviewed_at: Number(d.reviewed_at),
        study_day_key: String(d.study_day_key),
        study_tz: String(d.study_tz),
        action: String(d.action),
        rating: d.rating !== undefined && d.rating !== null ? Number(d.rating) : null,
        elapsed_ms: Number(d.elapsed_ms ?? 0),
        algorithm_config_id: (d.algorithm_config_id as string | null | undefined) ?? null,
        inputs_json: String(d.inputs_json ?? '{}'),
      };
      if (existing) {
        if (hashValue(existing) !== hashValue(incoming)) {
          return { ok: false, currentSnapshot: existing, reason: `Conflicting review_log payload for '${id}'` };
        }
        affectedNodeIds.add(incoming.node_id);
        return { ok: true };
      }
      db.prepare(
        `INSERT INTO review_logs(
           id, node_id, device_id, reviewed_at, study_day_key, study_tz,
           action, rating, elapsed_ms, algorithm_config_id, inputs_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        incoming.id,
        incoming.node_id,
        incoming.device_id,
        incoming.reviewed_at,
        incoming.study_day_key,
        incoming.study_tz,
        incoming.action,
        incoming.rating,
        incoming.elapsed_ms,
        incoming.algorithm_config_id,
        incoming.inputs_json,
      );
      affectedNodeIds.add(incoming.node_id);
      return { ok: true };
    }

    case 'activity_event': {
      const id = String(d.id ?? m.id);
      const incoming = {
        id,
        source_command_id: String(d.source_command_id),
        event_type: String(d.event_type),
        node_id: (d.node_id as string | null | undefined) ?? null,
        track_id: (d.track_id as string | null | undefined) ?? null,
        device_id: String(d.device_id),
        created_at: Number(d.created_at),
        study_day_key: String(d.study_day_key),
        study_tz: String(d.study_tz),
        score: Number(d.score),
        duration_sec: Number(d.duration_sec ?? 0),
      };
      const existingById = db.prepare('SELECT * FROM activity_events WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (existingById) {
        if (hashValue(existingById) !== hashValue(incoming)) {
          return { ok: false, currentSnapshot: existingById, reason: `Conflicting activity_event payload for '${id}'` };
        }
        return { ok: true };
      }
      const existingByCmd = db
        .prepare('SELECT * FROM activity_events WHERE source_command_id = ? AND event_type = ?')
        .get(incoming.source_command_id, incoming.event_type) as Record<string, unknown> | undefined;
      if (existingByCmd) {
        // Same source command & event type already recorded (idempotent deduplication)
        return { ok: true };
      }
      db.prepare(
        `INSERT INTO activity_events(
           id, source_command_id, event_type, node_id, track_id, device_id,
           created_at, study_day_key, study_tz, score, duration_sec
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        incoming.id,
        incoming.source_command_id,
        incoming.event_type,
        incoming.node_id,
        incoming.track_id,
        incoming.device_id,
        incoming.created_at,
        incoming.study_day_key,
        incoming.study_tz,
        incoming.score,
        incoming.duration_sec,
      );
      return { ok: true };
    }
  }
}

/**
 * VPS Server-side single-envelope atomic commit engine.
 * Each SyncEnvelope is an independent all-or-nothing transaction unit.
 */
export function applyServerSyncEnvelope(
  db: DatabaseSync,
  envelope: SyncEnvelope,
  nowMs: number = Date.now(),
): SyncPushItemResult {
  const valid = validateSyncEnvelope(envelope);
  if (!valid.ok) {
    return {
      opId: envelope?.op_id ?? '',
      status: 'rejected',
      code: 'VALIDATION_ERROR',
      reason: valid.reason,
    };
  }

  const reqHash = hashCanonicalRequest('sync.push.envelope', envelope);

  db.exec('BEGIN IMMEDIATE;');
  try {
    // 1. Idempotency receipt check
    const existingReceipt = db
      .prepare('SELECT request_hash, result_json FROM command_receipts WHERE op_id = ?')
      .get(envelope.op_id) as { request_hash: string; result_json: string } | undefined;

    if (existingReceipt) {
      db.exec('COMMIT;');
      if (existingReceipt.request_hash !== reqHash) {
        return {
          opId: envelope.op_id,
          status: 'conflict',
          code: 'IDEMPOTENCY_CONFLICT',
          entityType: envelope.mutations[0]!.kind,
          entityId: envelope.mutations[0]!.id,
          reason: `op_id '${envelope.op_id}' was already committed with a different payload`,
          currentHeadOpId: null,
          currentSnapshot: null,
          proposedSnapshot: null,
          conflictBackupId: null,
        };
      }
      const parsed = JSON.parse(existingReceipt.result_json) as SyncPushItemResult;
      if (parsed.status === 'applied') {
        return { ...parsed, replayed: true };
      }
      return parsed;
    }

    // 2. Pre-validate all editable CAS guards, tombstones, immutability, and slug uniqueness BEFORE writing
    const localHeads = new Map<string, { headOpId: string; snapshot: Record<string, unknown> }>();
    const getHead = (kind: EditableEntityKind, id: string) => {
      const k = `${kind}:${id}`;
      if (localHeads.has(k)) return localHeads.get(k)!;
      const row = db
        .prepare('SELECT head_op_id, snapshot_json FROM entity_heads WHERE kind = ? AND id = ?')
        .get(kind, id) as { head_op_id: string; snapshot_json: string } | undefined;
      if (!row) return null;
      return { headOpId: row.head_op_id, snapshot: JSON.parse(row.snapshot_json) as Record<string, unknown> };
    };

    for (const m of envelope.mutations) {
      if (m.op === 'append') continue;

      const cur = getHead(m.kind, m.id);
      if (!cur) {
        if (m.base_op_id !== null) {
          const conflictId = `cfb_${ulid()}`;
          const conflictRes: SyncPushItemResult = {
            opId: envelope.op_id,
            status: 'conflict',
            code: 'VERSION_CONFLICT',
            entityType: m.kind,
            entityId: m.id,
            reason: `Entity '${m.kind}:${m.id}' does not exist yet on server, but mutation supplied base_op_id='${m.base_op_id}'`,
            currentHeadOpId: null,
            currentSnapshot: null,
            proposedSnapshot: m.data,
            conflictBackupId: conflictId,
          };
          db.prepare(
            `INSERT INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          ).run(conflictId, m.kind, m.id, envelope.op_id, JSON.stringify(m.data), JSON.stringify(null), conflictRes.reason, nowMs);
          db.prepare('INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)').run(
            envelope.op_id,
            reqHash,
            JSON.stringify(conflictRes),
          );
          db.exec('COMMIT;');
          return conflictRes;
        }
      } else {
        // Check immutable fields
        if (m.kind === 'node') {
          if (m.data.type !== undefined && m.data.type !== cur.snapshot.type) {
            db.exec('ROLLBACK;');
            return {
              opId: envelope.op_id,
              status: 'rejected',
              code: 'IMMUTABLE_FIELD',
              reason: `Cannot mutate immutable node.type on '${m.id}'`,
            };
          }
          if (m.data.created_at !== undefined && Number(m.data.created_at) !== Number(cur.snapshot.created_at)) {
            db.exec('ROLLBACK;');
            return {
              opId: envelope.op_id,
              status: 'rejected',
              code: 'IMMUTABLE_FIELD',
              reason: `Cannot mutate immutable node.created_at on '${m.id}'`,
            };
          }
        }
        if (m.kind === 'document' && m.data.blob_sha256 !== undefined && m.data.blob_sha256 !== cur.snapshot.blob_sha256) {
          db.exec('ROLLBACK;');
          return {
            opId: envelope.op_id,
            status: 'rejected',
            code: 'IMMUTABLE_FIELD',
            reason: `Cannot replace immutable document.blob_sha256 on '${m.id}'`,
          };
        }

        // Tombstone anti-resurrection check: normal upsert cannot resurrect deleted entity
        if (cur.snapshot.deleted_at !== null && m.op === 'upsert') {
          const conflictId = `cfb_${ulid()}`;
          const conflictRes: SyncPushItemResult = {
            opId: envelope.op_id,
            status: 'conflict',
            code: 'ENTITY_DELETED',
            entityType: m.kind,
            entityId: m.id,
            reason: `Entity '${m.kind}:${m.id}' was deleted (tombstone head '${cur.headOpId}'); explicit restore is required`,
            currentHeadOpId: cur.headOpId,
            currentSnapshot: cur.snapshot,
            proposedSnapshot: m.data,
            conflictBackupId: conflictId,
          };
          db.prepare(
            `INSERT INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          ).run(
            conflictId,
            m.kind,
            m.id,
            envelope.op_id,
            JSON.stringify(m.data),
            JSON.stringify(cur.snapshot),
            conflictRes.reason,
            nowMs,
          );
          db.prepare('INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)').run(
            envelope.op_id,
            reqHash,
            JSON.stringify(conflictRes),
          );
          db.exec('COMMIT;');
          return conflictRes;
        }

        // Strict CAS head_op_id check (no device-clock LWW!)
        if (m.base_op_id !== cur.headOpId) {
          const conflictId = `cfb_${ulid()}`;
          const conflictRes: SyncPushItemResult = {
            opId: envelope.op_id,
            status: 'conflict',
            code: 'VERSION_CONFLICT',
            entityType: m.kind,
            entityId: m.id,
            reason: `Version conflict on '${m.kind}:${m.id}': expected base_op_id='${cur.headOpId}', got '${String(m.base_op_id)}'`,
            currentHeadOpId: cur.headOpId,
            currentSnapshot: cur.snapshot,
            proposedSnapshot: m.data,
            conflictBackupId: conflictId,
          };
          db.prepare(
            `INSERT INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          ).run(
            conflictId,
            m.kind,
            m.id,
            envelope.op_id,
            JSON.stringify(m.data),
            JSON.stringify(cur.snapshot),
            conflictRes.reason,
            nowMs,
          );
          db.prepare('INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)').run(
            envelope.op_id,
            reqHash,
            JSON.stringify(conflictRes),
          );
          db.exec('COMMIT;');
          return conflictRes;
        }
      }

      // Live track slug uniqueness check
      if (m.kind === 'track' && m.op !== 'delete' && m.data.slug) {
        const slugOwner = db
          .prepare('SELECT id FROM tracks WHERE slug = ? AND deleted_at IS NULL AND id <> ?')
          .get(String(m.data.slug), m.id) as { id: string } | undefined;
        if (slugOwner) {
          const ownerSnap = readEditableEntityRow(db, 'track', slugOwner.id);
          const ownerHead = getHead('track', slugOwner.id);
          const conflictId = `cfb_${ulid()}`;
          const conflictRes: SyncPushItemResult = {
            opId: envelope.op_id,
            status: 'conflict',
            code: 'SLUG_CONFLICT',
            entityType: 'track',
            entityId: m.id,
            reason: `Track slug '${String(m.data.slug)}' already belongs to track '${slugOwner.id}'`,
            currentHeadOpId: ownerHead?.headOpId ?? null,
            currentSnapshot: ownerSnap,
            proposedSnapshot: m.data,
            conflictBackupId: conflictId,
          };
          db.prepare(
            `INSERT INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          ).run(
            conflictId,
            'track',
            m.id,
            envelope.op_id,
            JSON.stringify(m.data),
            JSON.stringify(ownerSnap),
            conflictRes.reason,
            nowMs,
          );
          db.prepare('INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)').run(
            envelope.op_id,
            reqHash,
            JSON.stringify(conflictRes),
          );
          db.exec('COMMIT;');
          return conflictRes;
        }
      }

      localHeads.set(`${m.kind}:${m.id}`, {
        headOpId: envelope.op_id,
        snapshot: { ...(cur?.snapshot ?? {}), ...m.data, deleted_at: m.op === 'delete' ? Number(m.data.deleted_at ?? nowMs) : m.op === 'restore' ? null : (m.data.deleted_at ?? null) },
      });
    }

    // 3. Apply all mutations atomically
    const affectedNodeIds = new Set<string>();
    const updatedHeads: Array<{ kind: EditableEntityKind; id: string; snapshot: Record<string, unknown> }> = [];

    for (const m of envelope.mutations) {
      if (m.op === 'append') {
        const res = applyAppendOnlyMutationInTx(db, m, affectedNodeIds, false);
        if (!res.ok) {
          // Roll back partial mutation and persist conflict backup cleanly
          db.exec('ROLLBACK;');
          db.exec('BEGIN IMMEDIATE;');
          const conflictId = `cfb_${ulid()}`;
          const conflictRes: SyncPushItemResult = {
            opId: envelope.op_id,
            status: 'conflict',
            code: 'PAYLOAD_CONFLICT',
            entityType: m.kind,
            entityId: m.id,
            reason: res.reason,
            currentHeadOpId: null,
            currentSnapshot: res.currentSnapshot,
            proposedSnapshot: m.data,
            conflictBackupId: conflictId,
          };
          db.prepare(
            `INSERT INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          ).run(
            conflictId,
            m.kind,
            m.id,
            envelope.op_id,
            JSON.stringify(m.data),
            JSON.stringify(res.currentSnapshot),
            res.reason,
            nowMs,
          );
          db.prepare('INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)').run(
            envelope.op_id,
            reqHash,
            JSON.stringify(conflictRes),
          );
          db.exec('COMMIT;');
          return conflictRes;
        }
      } else {
        const snapshot = applyEditableMutationToTableInTx(db, m, nowMs, affectedNodeIds);
        updatedHeads.push({ kind: m.kind, id: m.id, snapshot });
      }
    }

    for (const nodeId of affectedNodeIds) {
      replayNodeProjectionInTx(db, nodeId, nowMs);
    }

    const headUpsert = db.prepare(
      `INSERT INTO entity_heads(kind, id, head_op_id, snapshot_json) VALUES (?, ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET head_op_id = excluded.head_op_id, snapshot_json = excluded.snapshot_json`,
    );
    for (const h of updatedHeads) {
      headUpsert.run(h.kind, h.id, envelope.op_id, JSON.stringify(h.snapshot));
    }

    const clRes = db
      .prepare('INSERT INTO change_log(op_id, envelope_json, applied_at) VALUES (?, ?, ?)')
      .run(envelope.op_id, JSON.stringify(envelope), nowMs);
    const serverSeq = Number(clRes.lastInsertRowid);

    const outcome: SyncPushItemResult = {
      opId: envelope.op_id,
      status: 'applied',
      serverSeq,
      replayed: false,
    };
    db.prepare('INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)').run(
      envelope.op_id,
      reqHash,
      JSON.stringify(outcome),
    );
    db.exec('COMMIT;');
    return outcome;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    return {
      opId: envelope.op_id,
      status: 'rejected',
      code: 'APPLY_FAILED',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Client-side atomic recording of Push results.
 * Strictly ONLY updates matching outbox rows — NEVER touches `sync_pull_cursor`.
 */
export function recordClientPushResults(
  db: DatabaseSync,
  results: ReadonlyArray<SyncPushItemResult>,
  nowMs: number = Date.now(),
): { ackedOpIds: string[]; conflictedOpIds: string[]; cascadedBlockedOpIds: string[] } {
  const ackedOpIds: string[] = [];
  const conflictedOpIds: string[] = [];
  const cascadedBlockedOpIds: string[] = [];

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const res of results) {
      if (res.status === 'applied') {
        const upd = db
          .prepare(`UPDATE sync_outbox SET status = 'acked' WHERE op_id = ? AND status = 'pending'`)
          .run(res.opId);
        if (Number(upd.changes) > 0) {
          ackedOpIds.push(res.opId);
        }
        continue;
      }

      if (res.status === 'conflict') {
        const outRow = db
          .prepare(`SELECT local_order, payload_json FROM sync_outbox WHERE op_id = ?`)
          .get(res.opId) as { local_order: number; payload_json: string } | undefined;

        const conflictId = res.conflictBackupId ?? `cfb_${ulid()}`;
        const existingConflict = db
          .prepare('SELECT id FROM conflict_backups WHERE op_id = ? AND entity_id = ? AND resolved = 0')
          .get(res.opId, res.entityId);
        if (!existingConflict) {
          db.prepare(
            `INSERT OR IGNORE INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          ).run(
            conflictId,
            res.entityType,
            res.entityId,
            res.opId,
            JSON.stringify(res.proposedSnapshot ?? null),
            JSON.stringify(res.currentSnapshot ?? null),
            res.reason,
            nowMs,
          );
        }

        // Update confirmed baseline head if server provided currentHeadOpId & snapshot
        if (res.currentHeadOpId && res.currentSnapshot && res.entityType !== 'review_log' && res.entityType !== 'activity_event' && res.entityType !== 'blob_meta' && res.entityType !== 'algorithm_config') {
          db.prepare(
            `INSERT INTO entity_heads(kind, id, head_op_id, snapshot_json) VALUES (?, ?, ?, ?)
             ON CONFLICT(kind, id) DO UPDATE SET head_op_id = excluded.head_op_id, snapshot_json = excluded.snapshot_json`,
          ).run(res.entityType, res.entityId, res.currentHeadOpId, JSON.stringify(res.currentSnapshot));
        }

        db.prepare(
          `UPDATE sync_outbox SET status = 'blocked_conflict', blocked_by_op_id = ? WHERE op_id = ?`,
        ).run(res.opId, res.opId);
        conflictedOpIds.push(res.opId);

        // Cascade blocked_conflict to any subsequent pending local commands depending on this failed op_id
        if (outRow) {
          const blockedChain = new Set<string>([res.opId]);
          const laterPending = db
            .prepare(
              `SELECT op_id, payload_json FROM sync_outbox
               WHERE status = 'pending' AND local_order > ?
               ORDER BY local_order ASC`,
            )
            .all(outRow.local_order) as Array<{ op_id: string; payload_json: string }>;
          for (const later of laterPending) {
            const env = JSON.parse(later.payload_json) as SyncEnvelope;
            const dependsOnBlocked = env.mutations.some(
              (m) => m.op !== 'append' && m.base_op_id !== null && blockedChain.has(m.base_op_id),
            );
            if (dependsOnBlocked) {
              db.prepare(
                `UPDATE sync_outbox SET status = 'blocked_conflict', blocked_by_op_id = ? WHERE op_id = ?`,
              ).run(res.opId, later.op_id);
              blockedChain.add(later.op_id);
              cascadedBlockedOpIds.push(later.op_id);
            }
          }
        }
        continue;
      }

      // Rejected (422 / non-retryable)
      db.prepare(
        `UPDATE sync_outbox SET status = 'blocked_conflict', blocked_by_op_id = ? WHERE op_id = ? AND status = 'pending'`,
      ).run(res.opId, res.opId);
      const conflictId = `cfb_${ulid()}`;
      db.prepare(
        `INSERT OR IGNORE INTO conflict_backups(id, entity_type, entity_id, op_id, proposed_json, current_json, reason, created_at, resolved)
         VALUES (?, 'envelope', ?, ?, '{}', '{}', ?, ?, 0)`,
      ).run(conflictId, res.opId, res.opId, `${res.code}: ${res.reason}`, nowMs);
      conflictedOpIds.push(res.opId);
    }

    db.exec('COMMIT;');
    return { ackedOpIds, conflictedOpIds, cascadedBlockedOpIds };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Client-side atomic Pull page application.
 * Validates the entire page, updates `entity_heads`, merges non-conflicting remote changes while
 * preserving unpushed local drafts, replays FSRS/Topic projections without regenerating activity_events,
 * cleans up acked outbox entries that have returned via Pull, and advances `sync_pull_cursor`.
 */
export function applyClientPullPage(
  db: DatabaseSync,
  entries: ReadonlyArray<SyncPullEntry>,
  nextCursor: number,
  nowMs: number = Date.now(),
): { appliedEntries: number; affectedNodes: number } {
  for (const entry of entries) {
    const check = validateSyncEnvelope(entry.envelope);
    if (!check.ok) {
      throw new Error(`Invalid pull entry seq=${entry.serverSeq} op='${entry.opId}': ${check.reason}`);
    }
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Identify entities with unpushed pending local edits so Pull never silently wipes user drafts
    const pendingOutboxRows = db
      .prepare(`SELECT op_id, payload_json FROM sync_outbox WHERE status = 'pending'`)
      .all() as Array<{ op_id: string; payload_json: string }>;
    const localPendingEntityKeys = new Set<string>();
    for (const row of pendingOutboxRows) {
      const env = JSON.parse(row.payload_json) as SyncEnvelope;
      for (const m of env.mutations) {
        if (m.op !== 'append') {
          localPendingEntityKeys.add(`${m.kind}:${m.id}`);
        }
      }
    }

    const headUpsert = db.prepare(
      `INSERT INTO entity_heads(kind, id, head_op_id, snapshot_json) VALUES (?, ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET head_op_id = excluded.head_op_id, snapshot_json = excluded.snapshot_json`,
    );
    const affectedNodeIds = new Set<string>();

    for (const entry of entries) {
      const env = entry.envelope;
      const alreadyCommittedLocally = Boolean(
        db.prepare('SELECT op_id FROM command_receipts WHERE op_id = ?').get(env.op_id) ||
          db.prepare(`SELECT op_id FROM sync_outbox WHERE op_id = ? AND status = 'acked'`).get(env.op_id),
      );

      for (const m of env.mutations) {
        if (m.op === 'append') {
          const res = applyAppendOnlyMutationInTx(db, m, affectedNodeIds, true);
          if (!res.ok) {
            throw new Error(`Pull append conflict on seq=${entry.serverSeq}: ${res.reason}`);
          }
          continue;
        }

        const entityKey = `${m.kind}:${m.id}`;
        const hasPendingLocalDraft = !alreadyCommittedLocally && localPendingEntityKeys.has(entityKey);

        if (alreadyCommittedLocally || hasPendingLocalDraft) {
          // Update confirmed baseline head strictly from the remote entry's payload without disturbing unpushed local working edits
          const prevHead = db
            .prepare('SELECT snapshot_json FROM entity_heads WHERE kind = ? AND id = ?')
            .get(m.kind, m.id) as { snapshot_json: string } | undefined;
          const mergedBaseline = {
            ...(prevHead ? (JSON.parse(prevHead.snapshot_json) as Record<string, unknown>) : {}),
            ...m.data,
            deleted_at:
              m.op === 'delete'
                ? Number(m.data.deleted_at ?? entry.appliedAt)
                : m.op === 'restore'
                  ? null
                  : (m.data.deleted_at ?? null),
          };
          headUpsert.run(m.kind, m.id, env.op_id, JSON.stringify(mergedBaseline));
        } else {
          const snapshot = applyEditableMutationToTableInTx(db, m, entry.appliedAt || nowMs, affectedNodeIds);
          headUpsert.run(m.kind, m.id, env.op_id, JSON.stringify(snapshot));
        }
      }

      // Clean up acked outbox entry now that entity_heads has absorbed it
      db.prepare(`DELETE FROM sync_outbox WHERE op_id = ? AND status = 'acked'`).run(env.op_id);

      // Record receipt so re-pulling the same op_id never double-applies
      if (!alreadyCommittedLocally) {
        const reqHash = hashCanonicalRequest('sync.pull.entry', env);
        db.prepare(
          `INSERT OR IGNORE INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)`,
        ).run(env.op_id, reqHash, JSON.stringify({ syncedFromServerSeq: entry.serverSeq }));
      }
    }

    for (const nodeId of affectedNodeIds) {
      replayNodeProjectionInTx(db, nodeId, nowMs);
    }

    writeLocalStateJson(db, 'sync_pull_cursor', nextCursor);
    db.exec('COMMIT;');
    return { appliedEntries: entries.length, affectedNodes: affectedNodeIds.size };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }
}

export function listUnresolvedConflicts(db: DatabaseSync): SyncConflictBackupRecord[] {
  return db
    .prepare(`SELECT * FROM conflict_backups WHERE resolved = 0 ORDER BY created_at DESC`)
    .all() as unknown as SyncConflictBackupRecord[];
}

/**
 * Resolves an unresolved conflict on the local client:
 * - `keep_remote`: aligns local working table with latest remote baseline, marks conflict resolved, removes blocked outbox chain.
 * - `keep_mine` / `merged`: commits a brand-new idempotent command anchored to the latest authoritative `head_op_id`
 *   (using explicit `restore` if remote was deleted), preventing a second-round conflict on the next sync.
 */
export function resolveClientConflict(
  db: DatabaseSync,
  deviceId: string,
  conflictId: string,
  choice: 'keep_remote' | 'keep_mine' | 'merged',
  mergedData?: Record<string, unknown>,
  nowMs: number = Date.now(),
): { conflictId: string; resolved: true; newOpId: string | null } {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const conflict = db
      .prepare('SELECT * FROM conflict_backups WHERE id = ? AND resolved = 0')
      .get(conflictId) as unknown as SyncConflictBackupRecord | undefined;
    if (!conflict) {
      throw new Error(`Unresolved conflict '${conflictId}' not found`);
    }

    const kind = conflict.entity_type as EditableEntityKind;
    const entityId = conflict.entity_id;
    const proposed = JSON.parse(conflict.proposed_json) as Record<string, unknown> | null;
    const currentFromBackup = JSON.parse(conflict.current_json) as Record<string, unknown> | null;

    // Fetch latest known confirmed baseline head
    const latestHeadRow = db
      .prepare('SELECT head_op_id, snapshot_json FROM entity_heads WHERE kind = ? AND id = ?')
      .get(kind, entityId) as { head_op_id: string; snapshot_json: string } | undefined;
    const latestHeadOpId = latestHeadRow?.head_op_id ?? null;
    const latestBaseline = latestHeadRow
      ? (JSON.parse(latestHeadRow.snapshot_json) as Record<string, unknown>)
      : currentFromBackup;

    // Clear blocked outbox entries belonging to this conflict chain
    db.prepare(`DELETE FROM sync_outbox WHERE op_id = ? OR blocked_by_op_id = ?`).run(
      conflict.op_id,
      conflict.op_id,
    );

    const affectedNodeIds = new Set<string>();
    let newOpId: string | null = null;

    if (choice === 'keep_remote') {
      if (latestBaseline && ['track', 'chapter', 'document', 'reading_anchor', 'node', 'node_link', 'app_setting'].includes(kind)) {
        const isDeleted = latestBaseline.deleted_at !== null && latestBaseline.deleted_at !== undefined;
        applyEditableMutationToTableInTx(
          db,
          {
            kind,
            op: isDeleted ? 'delete' : 'upsert',
            id: entityId,
            base_op_id: latestHeadOpId,
            data: pickAllowedSyncFields(kind, latestBaseline),
          },
          nowMs,
          affectedNodeIds,
        );
      }
    } else {
      const targetFields = pickAllowedSyncFields(kind, {
        ...(latestBaseline ?? {}),
        ...(proposed ?? {}),
        ...(mergedData ?? {}),
        deleted_at: null,
      });
      const wasDeletedOnRemote =
        latestBaseline !== null && latestBaseline.deleted_at !== null && latestBaseline.deleted_at !== undefined;
      newOpId = `res_${ulid()}`;
      const mutation: EditableSyncMutation = {
        kind,
        op: wasDeletedOnRemote ? 'restore' : 'upsert',
        id: entityId,
        base_op_id: latestHeadOpId,
        data: targetFields,
      };
      const snapshot = applyEditableMutationToTableInTx(db, mutation, nowMs, affectedNodeIds);
      const envelope: SyncEnvelope = {
        protocol_version: MEMOFLOW_SYNC_PROTOCOL_VERSION,
        op_id: newOpId,
        device_id: deviceId,
        created_at: nowMs,
        mutations: [{ ...mutation, data: snapshot }],
      };
      const check = validateSyncEnvelope(envelope);
      if (!check.ok) {
        throw new Error(`Invalid conflict resolution envelope: ${check.reason}`);
      }
      db.prepare(
        `INSERT INTO sync_outbox(op_id, payload_json, status, created_at) VALUES (?, ?, 'pending', ?)`,
      ).run(newOpId, JSON.stringify(envelope), nowMs);
      db.prepare(
        `INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)`,
      ).run(
        newOpId,
        hashCanonicalRequest('conflict.resolve', { conflictId, choice, mergedData }),
        JSON.stringify({ resolvedConflictId: conflictId, choice }),
      );
    }

    for (const nid of affectedNodeIds) {
      replayNodeProjectionInTx(db, nid, nowMs);
    }

    db.prepare('UPDATE conflict_backups SET resolved = 1 WHERE id = ?').run(conflictId);
    db.exec('COMMIT;');
    return { conflictId, resolved: true, newOpId };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }
}

function topologicalSortByParent<T extends { id: string }>(
  rows: T[],
  getParentId: (r: T) => string | null,
): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const visited = new Set<string>();
  const ordered: T[] = [];
  const visit = (row: T) => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    const pid = getParentId(row);
    if (pid && byId.has(pid)) {
      visit(byId.get(pid)!);
    }
    ordered.push(row);
  };
  for (const r of rows) visit(r);
  return ordered;
}

export interface BaselineState {
  code: string;
  completed: boolean;
  batchCount: number;
  entityOpMap: Record<string, string>;
}

/**
 * Section 4.2 Re-entrant Atomic Write-Barrier Baseline Enqueueing:
 * Inside ONE `BEGIN IMMEDIATE` write-barrier transaction, captures all pre-existing business data
 * in strict FK dependency order using deterministic op_ids, then switches `sync_outbox_capture_enabled = true`
 * so zero writes can slip between baseline and incremental outbox capture.
 */
export function prepareBaselineOutbox(
  db: DatabaseSync,
  deviceId: string,
  nowMs: number = Date.now(),
): BaselineState {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const existing = readLocalStateJson<BaselineState>(db, 'sync_baseline');
    if (existing?.completed) {
      writeLocalStateJson(db, 'sync_outbox_capture_enabled', true);
      db.exec('COMMIT;');
      return existing;
    }

    const baselineCode = existing?.code ?? `bsl_${ulid()}`;

    // Fresh/empty device joining or initializing a vault has zero user business data:
    // enable incremental outbox capture immediately without emitting competing default app_settings!
    if (!hasExistingBusinessData(db)) {
      const emptyState: BaselineState = {
        code: baselineCode,
        completed: true,
        batchCount: 0,
        entityOpMap: {},
      };
      writeLocalStateJson(db, 'sync_baseline', emptyState);
      writeLocalStateJson(db, 'sync_outbox_capture_enabled', true);
      db.exec('COMMIT;');
      return emptyState;
    }

    const mutations: SyncMutation[] = [];

    // 1. Syncable app_settings
    const settingRows = db
      .prepare('SELECT key, value_json FROM app_settings ORDER BY key ASC')
      .all() as Array<{ key: string; value_json: string }>;
    for (const s of settingRows) {
      if (!SYNCABLE_SETTING_KEYS.has(s.key)) continue;
      mutations.push({
        kind: 'app_setting',
        op: 'upsert',
        id: s.key,
        base_op_id: null,
        data: { key: s.key, value_json: s.value_json },
      });
    }

    // 2. Algorithm configs
    const algRows = db
      .prepare('SELECT id, library_version, params_json FROM algorithm_configs ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;
    for (const a of algRows) {
      mutations.push({ kind: 'algorithm_config', op: 'append', id: String(a.id), data: a });
    }

    // 3. Blobs metadata
    const blobRows = db
      .prepare('SELECT sha256, size_bytes, mime_type FROM blobs ORDER BY sha256 ASC')
      .all() as Array<Record<string, unknown>>;
    for (const b of blobRows) {
      mutations.push({ kind: 'blob_meta', op: 'append', id: String(b.sha256), data: b });
    }

    // 4. Tracks
    const trackRows = db.prepare('SELECT * FROM tracks ORDER BY sort_order ASC, id ASC').all() as Array<
      Record<string, unknown>
    >;
    for (const t of trackRows) {
      mutations.push({
        kind: 'track',
        op: t.deleted_at !== null ? 'delete' : 'upsert',
        id: String(t.id),
        base_op_id: null,
        data: pickAllowedSyncFields('track', t),
      });
    }

    // 5. Documents
    const docRows = db.prepare('SELECT * FROM documents ORDER BY id ASC').all() as Array<Record<string, unknown>>;
    for (const d of docRows) {
      mutations.push({
        kind: 'document',
        op: d.deleted_at !== null ? 'delete' : 'upsert',
        id: String(d.id),
        base_op_id: null,
        data: pickAllowedSyncFields('document', d),
      });
    }

    // 6. Chapters (parent before child)
    const chRows = topologicalSortByParent(
      db.prepare('SELECT * FROM chapters ORDER BY sort_order ASC, id ASC').all() as Array<
        Record<string, unknown> & { id: string }
      >,
      (r) => (r.parent_chapter_id as string | null) ?? null,
    );
    for (const ch of chRows) {
      mutations.push({
        kind: 'chapter',
        op: ch.deleted_at !== null ? 'delete' : 'upsert',
        id: ch.id,
        base_op_id: null,
        data: pickAllowedSyncFields('chapter', ch),
      });
    }

    // 7. Reading anchors
    const ancRows = db.prepare('SELECT * FROM reading_anchors ORDER BY created_at ASC, id ASC').all() as Array<
      Record<string, unknown>
    >;
    for (const a of ancRows) {
      mutations.push({
        kind: 'reading_anchor',
        op: a.deleted_at !== null ? 'delete' : 'upsert',
        id: String(a.id),
        base_op_id: null,
        data: pickAllowedSyncFields('reading_anchor', a),
      });
    }

    // 8. Nodes (parent before child)
    const nodeRows = topologicalSortByParent(
      db.prepare('SELECT * FROM nodes ORDER BY created_at ASC, id ASC').all() as Array<
        Record<string, unknown> & { id: string }
      >,
      (r) => (r.parent_id as string | null) ?? null,
    );
    for (const n of nodeRows) {
      mutations.push({
        kind: 'node',
        op: n.deleted_at !== null ? 'delete' : 'upsert',
        id: n.id,
        base_op_id: null,
        data: pickAllowedSyncFields('node', n),
      });
    }

    // 9. Node links
    const linkRows = db.prepare('SELECT * FROM node_links ORDER BY id ASC').all() as Array<Record<string, unknown>>;
    for (const l of linkRows) {
      mutations.push({
        kind: 'node_link',
        op: l.deleted_at !== null ? 'delete' : 'upsert',
        id: String(l.id),
        base_op_id: null,
        data: pickAllowedSyncFields('node_link', l),
      });
    }

    // 10. Review logs
    const revRows = db
      .prepare('SELECT * FROM review_logs ORDER BY reviewed_at ASC, device_id ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    for (const r of revRows) {
      mutations.push({ kind: 'review_log', op: 'append', id: String(r.id), data: r });
    }

    // 11. Activity events
    const actRows = db.prepare('SELECT * FROM activity_events ORDER BY created_at ASC, id ASC').all() as Array<
      Record<string, unknown>
    >;
    for (const ev of actRows) {
      mutations.push({ kind: 'activity_event', op: 'append', id: String(ev.id), data: ev });
    }

    // Pack into size-bounded envelopes with deterministic op_ids
    const entityOpMap: Record<string, string> = {};
    const maxPerBatch = Math.min(64, SYNC_LIMITS.MAX_MUTATIONS_PER_ENVELOPE);
    const maxBytes = Math.floor(SYNC_LIMITS.MAX_ENVELOPE_BYTES * 0.75);
    const batches: SyncMutation[][] = [];
    let currentBatch: SyncMutation[] = [];
    let currentBytes = 256;

    for (const m of mutations) {
      const mBytes = Buffer.byteLength(JSON.stringify(m), 'utf8') + 2;
      if (currentBatch.length > 0 && (currentBatch.length >= maxPerBatch || currentBytes + mBytes > maxBytes)) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 256;
      }
      currentBatch.push(m);
      currentBytes += mBytes;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    const insertOutbox = db.prepare(
      `INSERT OR IGNORE INTO sync_outbox(op_id, payload_json, status, created_at) VALUES (?, ?, 'pending', ?)`,
    );

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      const opId = `baseline::${baselineCode}::${String(i).padStart(4, '0')}`;
      const envelope: SyncEnvelope = {
        protocol_version: MEMOFLOW_SYNC_PROTOCOL_VERSION,
        op_id: opId,
        device_id: deviceId,
        created_at: nowMs,
        mutations: batch,
      };
      const check = validateSyncEnvelope(envelope);
      if (!check.ok) {
        throw new Error(`Invalid baseline envelope ${opId}: ${check.reason}`);
      }
      insertOutbox.run(opId, JSON.stringify(envelope), nowMs);
      for (const m of batch) {
        if (m.op !== 'append') {
          entityOpMap[`${m.kind}:${m.id}`] = opId;
        }
      }
    }

    const state: BaselineState = {
      code: baselineCode,
      completed: true,
      batchCount: batches.length,
      entityOpMap,
    };
    writeLocalStateJson(db, 'sync_baseline', state);
    writeLocalStateJson(db, 'sync_outbox_capture_enabled', true);
    db.exec('COMMIT;');
    return state;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Helper to check if local database already contains user business data (tracks, documents, nodes, reviews).
 * Used on first-time sync handshake to avoid silently overwriting a second pre-used independent library.
 */
export function hasExistingBusinessData(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      `SELECT
        (SELECT count(*) FROM tracks) +
        (SELECT count(*) FROM documents) +
        (SELECT count(*) FROM nodes) +
        (SELECT count(*) FROM review_logs) AS total`,
    )
    .get() as { total: number };
  return Number(row.total) > 0;
}
