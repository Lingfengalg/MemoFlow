export const MEMOFLOW_SYNC_PROTOCOL_VERSION = 'sync-v1' as const;

export const SYNC_LIMITS = Object.freeze({
  MAX_PUSH_BATCH: 50,
  MAX_MUTATIONS_PER_ENVELOPE: 128,
  MAX_ENVELOPE_BYTES: 512 * 1024,
  MAX_PUSH_BODY_BYTES: 4 * 1024 * 1024,
  DEFAULT_PULL_LIMIT: 100,
  MAX_PULL_LIMIT: 200,
  MAX_BLOB_BYTES: 300 * 1024 * 1024,
} as const);

export type EditableEntityKind =
  | 'track'
  | 'chapter'
  | 'document'
  | 'reading_anchor'
  | 'node'
  | 'node_link'
  | 'app_setting';

export type AppendOnlyEntityKind =
  | 'blob_meta'
  | 'algorithm_config'
  | 'review_log'
  | 'activity_event';

export type SyncEntityKind = EditableEntityKind | AppendOnlyEntityKind;

export const EDITABLE_ENTITY_KINDS: ReadonlySet<string> = new Set<EditableEntityKind>([
  'track',
  'chapter',
  'document',
  'reading_anchor',
  'node',
  'node_link',
  'app_setting',
]);

export const APPEND_ONLY_ENTITY_KINDS: ReadonlySet<string> = new Set<AppendOnlyEntityKind>([
  'blob_meta',
  'algorithm_config',
  'review_log',
  'activity_event',
]);

export interface EditableSyncMutation {
  kind: EditableEntityKind;
  op: 'upsert' | 'delete' | 'restore';
  id: string;
  base_op_id: string | null;
  data: Record<string, unknown>;
}

export interface AppendOnlySyncMutation {
  kind: AppendOnlyEntityKind;
  op: 'append';
  id: string;
  data: Record<string, unknown>;
}

export type SyncMutation = EditableSyncMutation | AppendOnlySyncMutation;

export interface SyncEnvelope {
  protocol_version: typeof MEMOFLOW_SYNC_PROTOCOL_VERSION;
  op_id: string;
  device_id: string;
  created_at: number;
  mutations: SyncMutation[];
}

export interface SyncHandshakeResponse {
  vaultId: string;
  vaultEpoch: number;
  protocolVersion: string;
  syncProtocolVersion: typeof MEMOFLOW_SYNC_PROTOCOL_VERSION;
  schemaVersion: number;
  headSeq: number;
  minCursor: number;
  serverTimeMs: number;
  maxPushBatch: number;
  maxPullLimit: number;
  maxBlobBytes: number;
  deviceId: string;
}

export type SyncPushConflictCode =
  | 'VERSION_CONFLICT'
  | 'ENTITY_DELETED'
  | 'SLUG_CONFLICT'
  | 'PAYLOAD_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export type SyncPushItemResult =
  | {
      opId: string;
      status: 'applied';
      serverSeq: number;
      replayed: boolean;
    }
  | {
      opId: string;
      status: 'conflict';
      code: SyncPushConflictCode;
      entityType: SyncEntityKind;
      entityId: string;
      reason: string;
      currentHeadOpId: string | null;
      currentSnapshot: Record<string, unknown> | null;
      proposedSnapshot: Record<string, unknown> | null;
      conflictBackupId: string | null;
    }
  | {
      opId: string;
      status: 'rejected';
      code: string;
      reason: string;
    };

export interface SyncPushRequest {
  envelopes: SyncEnvelope[];
  expectedEpoch?: number;
}

export interface SyncPushResponse {
  vaultId: string;
  vaultEpoch: number;
  results: SyncPushItemResult[];
}

export interface SyncPullEntry {
  serverSeq: number;
  opId: string;
  envelope: SyncEnvelope;
  appliedAt: number;
}

export interface SyncPullResponse {
  vaultId: string;
  vaultEpoch: number;
  entries: SyncPullEntry[];
  nextCursor: number;
  untilSeq: number;
  hasMore: boolean;
}

export interface SyncConflictBackupRecord {
  id: string;
  entity_type: string;
  entity_id: string;
  op_id: string;
  proposed_json: string;
  current_json: string;
  reason: string;
  created_at: number;
  resolved: number;
}

export interface SyncStatusSnapshot {
  enabled: boolean;
  remoteUrl: string | null;
  deviceId: string;
  vaultId: string | null;
  vaultEpoch: number | null;
  pullCursor: number;
  remoteHeadSeq: number | null;
  pendingOutboxCount: number;
  blockedConflictCount: number;
  unresolvedConflictsCount: number;
  pendingUploadBlobsCount: number;
  missingLocalBlobsCount: number;
  lastSuccessAt: number | null;
  lastError: string | null;
  lastErrorCode: string | null;
  authInvalid: boolean;
  epochMismatch: boolean;
  vaultMismatch: boolean;
  syncing: boolean;
}

/**
 * Explicitly synced fields per editable entity kind.
 * Strictly excludes local-only fields (nodes.rid, FSRS projections, local_reader, local_blob_cache, tokens, host paths).
 */
export const ALLOWED_SYNC_FIELDS: Readonly<Record<EditableEntityKind, ReadonlySet<string>>> = {
  track: new Set([
    'id',
    'name',
    'slug',
    'color',
    'description',
    'default_priority',
    'fsrs_retention',
    'sort_order',
    'deleted_at',
  ]),
  chapter: new Set([
    'id',
    'track_id',
    'title',
    'parent_chapter_id',
    'sort_order',
    'document_id',
    'page_start',
    'page_end',
    'deleted_at',
  ]),
  document: new Set([
    'id',
    'track_id',
    'title',
    'file_ext',
    'blob_sha256',
    'total_pages',
    'outline_json',
    'deleted_at',
  ]),
  reading_anchor: new Set([
    'id',
    'document_id',
    'page_number',
    'rect_json',
    'selected_text',
    'surrounding_text',
    'crop_blob_sha256',
    'user_question',
    'created_at',
    'deleted_at',
  ]),
  node: new Set([
    'id',
    'type',
    'track_id',
    'chapter_id',
    'parent_id',
    'document_id',
    'origin_anchor_id',
    'title',
    'content_md',
    'answer_md',
    'card_subtype',
    'source_url',
    'source_code_ref',
    'tags_json',
    'priority',
    'priority_boost',
    'boost_expires_at',
    'status',
    'a_factor',
    'postpone_until',
    'ai_audit_note',
    'created_at',
    'deleted_at',
  ]),
  node_link: new Set(['id', 'from_node_id', 'to_node_id', 'relation', 'note', 'deleted_at']),
  app_setting: new Set(['key', 'value_json']),
};

export const SYNCABLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  'study_tz',
  'cutoff_hour',
  'daily_budget',
  'daily_streak_target',
  'activity_weights',
]);

export function validateSyncEnvelope(envelope: SyncEnvelope): { ok: true } | { ok: false; reason: string } {
  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, reason: 'Envelope must be an object' };
  }
  if (envelope.protocol_version !== MEMOFLOW_SYNC_PROTOCOL_VERSION) {
    return { ok: false, reason: `Unsupported sync protocol_version '${String(envelope.protocol_version)}'` };
  }
  if (!envelope.op_id || typeof envelope.op_id !== 'string' || envelope.op_id.length > 160) {
    return { ok: false, reason: 'Invalid op_id' };
  }
  if (!envelope.device_id || typeof envelope.device_id !== 'string' || envelope.device_id.length > 128) {
    return { ok: false, reason: 'Invalid device_id' };
  }
  if (!Number.isFinite(envelope.created_at) || envelope.created_at <= 0) {
    return { ok: false, reason: 'Invalid created_at timestamp' };
  }
  if (!Array.isArray(envelope.mutations) || envelope.mutations.length === 0) {
    return { ok: false, reason: 'Envelope must contain at least one mutation' };
  }
  if (envelope.mutations.length > SYNC_LIMITS.MAX_MUTATIONS_PER_ENVELOPE) {
    return {
      ok: false,
      reason: `Envelope exceeds MAX_MUTATIONS_PER_ENVELOPE (${SYNC_LIMITS.MAX_MUTATIONS_PER_ENVELOPE})`,
    };
  }
  const byteLen = new TextEncoder().encode(JSON.stringify(envelope)).byteLength;
  if (byteLen > SYNC_LIMITS.MAX_ENVELOPE_BYTES) {
    return {
      ok: false,
      reason: `Envelope size ${byteLen} bytes exceeds limit ${SYNC_LIMITS.MAX_ENVELOPE_BYTES}`,
    };
  }

  for (const m of envelope.mutations) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || m.id.length === 0) {
      return { ok: false, reason: 'Mutation missing valid id' };
    }
    if (!m.data || typeof m.data !== 'object' || Array.isArray(m.data)) {
      return { ok: false, reason: `Mutation for '${m.id}' missing data object` };
    }
    if (EDITABLE_ENTITY_KINDS.has(m.kind)) {
      if (m.op !== 'upsert' && m.op !== 'delete' && m.op !== 'restore') {
        return { ok: false, reason: `Invalid op '${String(m.op)}' for editable kind '${m.kind}'` };
      }
      if (m.base_op_id !== null && typeof m.base_op_id !== 'string') {
        return { ok: false, reason: `Invalid base_op_id for '${m.kind}:${m.id}'` };
      }
      const allowed = ALLOWED_SYNC_FIELDS[m.kind as EditableEntityKind];
      for (const field of Object.keys(m.data)) {
        if (!allowed.has(field)) {
          return { ok: false, reason: `Forbidden/non-syncable field '${field}' on '${m.kind}'` };
        }
      }
      if (m.kind === 'app_setting' && !SYNCABLE_SETTING_KEYS.has(m.id)) {
        return { ok: false, reason: `Setting key '${m.id}' is not syncable` };
      }
    } else if (APPEND_ONLY_ENTITY_KINDS.has(m.kind)) {
      if (m.op !== 'append') {
        return { ok: false, reason: `Append-only kind '${m.kind}' must use op='append'` };
      }
    } else {
      return { ok: false, reason: `Unknown mutation kind '${String((m as { kind?: unknown }).kind)}'` };
    }
  }

  return { ok: true };
}
