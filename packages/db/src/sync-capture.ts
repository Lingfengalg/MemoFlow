import type { DatabaseSync } from 'node:sqlite';
import {
  ALLOWED_SYNC_FIELDS,
  MEMOFLOW_SYNC_PROTOCOL_VERSION,
  validateSyncEnvelope,
  type EditableEntityKind,
  type SyncEnvelope,
  type SyncMutation,
} from '@memoflow/core';

export function pickAllowedSyncFields(
  kind: EditableEntityKind,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const allowed = ALLOWED_SYNC_FIELDS[kind];
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in row) {
      out[key] = row[key];
    }
  }
  return out;
}

export function readLocalStateJson<T>(db: DatabaseSync, key: string): T | null {
  const row = db
    .prepare(`SELECT value_json FROM local_state WHERE key = ?`)
    .get(key) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as T) : null;
}

export function writeLocalStateJson(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO local_state(key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(key, JSON.stringify(value));
}

export function isOutboxCaptureEnabled(db: DatabaseSync): boolean {
  return readLocalStateJson<boolean>(db, 'sync_outbox_capture_enabled') === true;
}

/**
 * Resolves the exact base_op_id for a local editable entity mutation:
 * 1. Latest pending outbox op touching (kind, id) so consecutive offline edits chain cleanly.
 * 2. Confirmed remote baseline in `entity_heads(kind, id)`.
 * 3. `null` for brand-new entities.
 */
export function getLocalBaseOpId(
  db: DatabaseSync,
  kind: EditableEntityKind,
  id: string,
): string | null {
  const pendingRows = db
    .prepare(
      `SELECT op_id, payload_json FROM sync_outbox
       WHERE status IN ('pending', 'acked')
       ORDER BY local_order DESC`,
    )
    .all() as Array<{ op_id: string; payload_json: string }>;

  for (const row of pendingRows) {
    const env = JSON.parse(row.payload_json) as SyncEnvelope;
    for (let i = env.mutations.length - 1; i >= 0; i--) {
      const m = env.mutations[i]!;
      if (m.kind === kind && m.id === id) {
        return row.op_id;
      }
    }
  }

  const head = db
    .prepare(`SELECT head_op_id FROM entity_heads WHERE kind = ? AND id = ?`)
    .get(kind, id) as { head_op_id: string } | undefined;
  return head?.head_op_id ?? null;
}

/**
 * Atomically appends an immutable SyncEnvelope to `sync_outbox` inside the caller's active transaction
 * whenever sync outbox capture is enabled.
 */
export function enqueueOutboxEnvelopeInTx(
  db: DatabaseSync,
  deviceId: string,
  opId: string,
  mutations: SyncMutation[],
  nowMs: number = Date.now(),
): void {
  if (!isOutboxCaptureEnabled(db)) return;
  if (mutations.length === 0) return;

  const envelope: SyncEnvelope = {
    protocol_version: MEMOFLOW_SYNC_PROTOCOL_VERSION,
    op_id: opId,
    device_id: deviceId,
    created_at: nowMs,
    mutations,
  };
  const check = validateSyncEnvelope(envelope);
  if (!check.ok) {
    throw new Error(`Refusing to enqueue invalid sync envelope '${opId}': ${check.reason}`);
  }

  db.prepare(
    `INSERT OR IGNORE INTO sync_outbox(op_id, payload_json, status, created_at)
     VALUES (?, ?, 'pending', ?)`,
  ).run(opId, JSON.stringify(envelope), nowMs);
}
