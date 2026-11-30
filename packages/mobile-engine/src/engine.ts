import { ulid } from 'ulid';
import {
  ALLOWED_SYNC_FIELDS,
  applyTopicAction,
  buildHeatmapSummary,
  buildPostponePreview,
  classifySearchQuery,
  composeDailyQueue,
  computeStudyDayKey,
  createInitialFsrsCard,
  DEFAULT_ACTIVITY_WEIGHTS,
  DEFAULT_DAILY_BUDGET,
  DEFAULT_DAILY_STREAK_TARGET,
  DEFAULT_EXERCISE_FSRS_CONFIG,
  DEFAULT_ITEM_FSRS_CONFIG,
  DEFAULT_STUDY_CUTOFF_HOUR,
  DEFAULT_STUDY_TZ,
  evaluateExerciseUnlock,
  isCardLeech,
  LOCKED_FSRS6_WEIGHTS,
  LOCKED_FSRS_LIBRARY_VERSION,
  MEMOFLOW_ENGINE_VERSION,
  MEMOFLOW_PROTOCOL_VERSION,
  MEMOFLOW_SCHEMA_VERSION,
  MEMOFLOW_SYNC_PROTOCOL_VERSION,
  rateFsrsCard,
  replayFsrsCard,
  replayTopicReviews,
  SYNC_LIMITS,
  validateSyncEnvelope,
  type ActivityEventType,
  type AlgorithmConfigSnapshot,
  type CardSubtype,
  type ComposedDailyQueue,
  type DailyBudgetConfig,
  type DocumentExt,
  type EditableEntityKind,
  type EditableSyncMutation,
  type ExerciseStatus,
  type FsrsCardSnapshot,
  type FsrsRatingValue,
  type FsrsReviewEvent,
  type HeatmapSummary,
  type LinkRelation,
  type NodeStatus,
  type NodeType,
  type QueueMode,
  type QueueNodeCandidate,
  type RawActivityEvent,
  type SyncConflictBackupRecord,
  type SyncEnvelope,
  type SyncHandshakeResponse,
  type SyncMutation,
  type SyncPullEntry,
  type SyncPullResponse,
  type SyncPushResponse,
  type SyncStatusSnapshot,
  type TopicReviewAction,
  type TopicReviewReplayEvent,
  type TopicStatus,
} from '@memoflow/core';
import type {
  MobileActivityEventRow,
  MobileAppSettings,
  MobileChapterRow,
  MobileDbState,
  MobileDocumentRow,
  MobileNodeLinkRow,
  MobileNodeRow,
  MobilePersistenceAdapter,
  MobileReadingAnchorRow,
  MobileReviewLogRow,
  MobileSyncConfig,
  MobileTrackRow,
} from './persistence.js';

export type MobileFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256HexString(text: string): Promise<string> {
  return sha256HexBytes(new TextEncoder().encode(text));
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function slugify(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `track-${ulid().slice(-6).toLowerCase()}`;
}

function pickAllowed(kind: EditableEntityKind, row: Record<string, unknown>): Record<string, unknown> {
  const allowed = ALLOWED_SYNC_FIELDS[kind];
  const out: Record<string, unknown> = {};
  for (const k of allowed) {
    if (k in row) out[k] = row[k];
  }
  return out;
}

function createEmptyState(): MobileDbState {
  const algs: MobileDbState['algorithmConfigs'] = {};
  for (const cfg of [DEFAULT_ITEM_FSRS_CONFIG, DEFAULT_EXERCISE_FSRS_CONFIG]) {
    algs[cfg.id] = {
      id: cfg.id,
      library_version: cfg.library_version,
      params_json: JSON.stringify(cfg.params),
    };
  }
  return {
    stateVersion: 1,
    deviceId: `dev_and_${ulid()}`,
    nextRid: 1,
    nextOutboxOrder: 1,
    settings: {
      studyTz: DEFAULT_STUDY_TZ,
      cutoffHour: DEFAULT_STUDY_CUTOFF_HOUR,
      dailyBudget: { ...DEFAULT_DAILY_BUDGET },
      dailyStreakTarget: DEFAULT_DAILY_STREAK_TARGET,
      activityWeights: { ...DEFAULT_ACTIVITY_WEIGHTS },
    },
    tracks: {},
    chapters: {},
    blobs: {},
    localBlobCache: {},
    documents: {},
    localReader: {},
    readingAnchors: {},
    activeAnchorId: null,
    nodes: {},
    nodeLinks: {},
    algorithmConfigs: algs,
    reviewLogs: {},
    activityEvents: {},
    commandReceipts: {},
    extraBudgetByDay: {},
    postponePreviewLatest: null,
    postponeBatches: {},
    vaultId: null,
    vaultEpoch: null,
    pullCursor: 0,
    outboxCaptureEnabled: false,
    baselineCode: null,
    baselineCompleted: false,
    syncConfig: null,
    syncRuntimeMeta: {
      lastSuccessAt: null,
      lastError: null,
      lastErrorCode: null,
      authInvalid: false,
      epochMismatch: false,
      vaultMismatch: false,
      remoteHeadSeq: null,
    },
    syncOutbox: [],
    entityHeads: {},
    conflictBackups: {},
  };
}

/**
 * Full offline-first MemoFlow engine + Phase 3 `sync-v1` client for Android (Capacitor) & mobile web.
 * Shares 100% of `@memoflow/core` (`ts-fsrs@6.0.1`, deterministic replay, Topic A-factor, Luogu heatmap,
 * 6-1-1 queue composer, and `sync-v1` protocol) so Windows, Linux, and Android converge bit-for-bit identically.
 */
export class MobileMemoFlowEngine {
  private state: MobileDbState = createEmptyState();
  private initialized = false;
  private syncing = false;
  private inFlightSync: Promise<ReturnType<MobileMemoFlowEngine['executeSyncRound']> extends Promise<infer R> ? R : never> | null = null;
  private readonly fetchFn: MobileFetchFn;

  constructor(
    private readonly persistence: MobilePersistenceAdapter,
    options?: { fetchFn?: MobileFetchFn },
  ) {
    this.fetchFn = options?.fetchFn ?? ((url, init) => globalThis.fetch(url, init));
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    const loaded = await this.persistence.loadState();
    if (loaded) {
      this.state = loaded;
    } else {
      this.state = createEmptyState();
      await this.persistence.saveState(this.state);
    }
    this.initialized = true;
  }

  public get deviceId(): string {
    return this.state.deviceId;
  }

  private async persist(): Promise<void> {
    await this.persistence.saveState(this.state);
  }

  private headKey(kind: EditableEntityKind, id: string): string {
    return `${kind}:${id}`;
  }

  private getLocalBaseOpId(kind: EditableEntityKind, id: string): string | null {
    for (let i = this.state.syncOutbox.length - 1; i >= 0; i--) {
      const entry = this.state.syncOutbox[i]!;
      if (entry.status !== 'pending' && entry.status !== 'acked') continue;
      for (let j = entry.envelope.mutations.length - 1; j >= 0; j--) {
        const m = entry.envelope.mutations[j]!;
        if (m.kind === kind && m.id === id) return entry.op_id;
      }
    }
    return this.state.entityHeads[this.headKey(kind, id)]?.head_op_id ?? null;
  }

  private enqueueOutbox(opId: string, mutations: SyncMutation[], nowMs: number = Date.now()): void {
    if (!this.state.outboxCaptureEnabled || mutations.length === 0) return;
    if (this.state.syncOutbox.some((e) => e.op_id === opId)) return;
    const envelope: SyncEnvelope = {
      protocol_version: MEMOFLOW_SYNC_PROTOCOL_VERSION,
      op_id: opId,
      device_id: this.state.deviceId,
      created_at: nowMs,
      mutations,
    };
    const valid = validateSyncEnvelope(envelope);
    if (!valid.ok) {
      throw new Error(`Invalid mobile sync envelope '${opId}': ${valid.reason}`);
    }
    this.state.syncOutbox.push({
      local_order: this.state.nextOutboxOrder++,
      op_id: opId,
      envelope,
      status: 'pending',
      blocked_by_op_id: null,
      created_at: nowMs,
    });
  }

  private async runIdempotent<T>(
    opId: string,
    actionName: string,
    payload: unknown,
    fn: () => Promise<T> | T,
  ): Promise<{ opId: string; replayed: boolean; result: T }> {
    await this.init();
    const reqHash = await sha256HexString(JSON.stringify({ action: actionName, payload: canonicalize(payload) }));
    const existing = this.state.commandReceipts[opId];
    if (existing) {
      if (existing.requestHash !== reqHash) {
        throw new Error(`HTTP 409: op_id '${opId}' was previously committed with a different payload`);
      }
      return { opId, replayed: true, result: JSON.parse(existing.resultJson) as T };
    }
    const result = await fn();
    const resultJson = JSON.stringify(result);
    this.state.commandReceipts[opId] = { requestHash: reqHash, resultJson };
    await this.persist();
    return { opId, replayed: false, result: JSON.parse(resultJson) as T };
  }

  // ==================== Status & Settings ====================

  public async getStatus() {
    await this.init();
    return {
      instanceId: `android_${this.state.deviceId.slice(-10)}`,
      protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
      schemaVersion: MEMOFLOW_SCHEMA_VERSION,
      engineVersion: MEMOFLOW_ENGINE_VERSION,
      searchBackend: 'scan',
      sqliteVersion: 'IndexedDB (Android Offline)',
      activeLeases: 1,
      mode: 'android-offline',
    };
  }

  public async getSettings(): Promise<MobileAppSettings> {
    await this.init();
    return JSON.parse(JSON.stringify(this.state.settings)) as MobileAppSettings;
  }

  public async updateSettings(opId: string, patch: Partial<MobileAppSettings>) {
    return this.runIdempotent(opId, 'settings.update', patch, () => {
      const updatedKeys: Array<{ key: string; value: unknown }> = [];
      if (patch.studyTz !== undefined) {
        new Intl.DateTimeFormat('en-CA', { timeZone: patch.studyTz }).format(new Date());
        this.state.settings.studyTz = patch.studyTz;
        updatedKeys.push({ key: 'study_tz', value: patch.studyTz });
      }
      if (patch.cutoffHour !== undefined) {
        this.state.settings.cutoffHour = patch.cutoffHour;
        updatedKeys.push({ key: 'cutoff_hour', value: patch.cutoffHour });
      }
      if (patch.dailyBudget !== undefined) {
        this.state.settings.dailyBudget = { ...patch.dailyBudget };
        updatedKeys.push({ key: 'daily_budget', value: this.state.settings.dailyBudget });
      }
      if (patch.dailyStreakTarget !== undefined) {
        this.state.settings.dailyStreakTarget = patch.dailyStreakTarget;
        updatedKeys.push({ key: 'daily_streak_target', value: patch.dailyStreakTarget });
      }
      if (patch.activityWeights !== undefined) {
        this.state.settings.activityWeights = { ...this.state.settings.activityWeights, ...patch.activityWeights };
        updatedKeys.push({ key: 'activity_weights', value: this.state.settings.activityWeights });
      }
      if (updatedKeys.length > 0) {
        this.enqueueOutbox(
          opId,
          updatedKeys.map((u) => ({
            kind: 'app_setting',
            op: 'upsert',
            id: u.key,
            base_op_id: this.getLocalBaseOpId('app_setting', u.key),
            data: { key: u.key, value_json: JSON.stringify(u.value) },
          })),
        );
      }
      return this.state.settings;
    });
  }

  // ==================== Tracks & Chapters ====================

  public async listTracks() {
    await this.init();
    const tracks = Object.values(this.state.tracks)
      .filter((t) => t.deleted_at === null)
      .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    const liveNodes = Object.values(this.state.nodes).filter((n) => n.deleted_at === null);
    const liveDocs = Object.values(this.state.documents).filter((d) => d.deleted_at === null);

    return tracks.map((t) => {
      const tn = liveNodes.filter((n) => n.track_id === t.id);
      return {
        ...t,
        stats: {
          topicsTotal: tn.filter((n) => n.type === 'topic').length,
          topicsDone: tn.filter((n) => n.type === 'topic' && (n.status === 'understood' || n.status === 'digested')).length,
          exercisesActive: tn.filter((n) => n.type === 'exercise' && n.status === 'active').length,
          exercisesLocked: tn.filter((n) => n.type === 'exercise' && n.status === 'locked').length,
          itemsActive: tn.filter((n) => n.type === 'item' && n.status === 'active').length,
          itemsDraft: tn.filter((n) => n.type === 'item' && n.status === 'draft').length,
          documentsCount: liveDocs.filter((d) => d.track_id === t.id).length,
        },
      };
    });
  }

  public async createTrack(
    opId: string,
    input: {
      id?: string;
      name: string;
      slug?: string;
      color?: string;
      description?: string;
      defaultPriority?: number;
      fsrsRetention?: number | null;
      sortOrder?: number;
    },
  ) {
    return this.runIdempotent(opId, 'track.create', input, () => {
      const name = input.name.trim();
      if (!name) throw new Error('Track name cannot be empty');
      const slug = input.slug?.trim() || slugify(name);
      if (Object.values(this.state.tracks).some((t) => t.deleted_at === null && t.slug === slug)) {
        throw new Error(`HTTP 409: Track slug '${slug}' already exists`);
      }
      const id = input.id ?? `trk_${ulid()}`;
      const row: MobileTrackRow = {
        id,
        name,
        slug,
        color: input.color ?? '#1b7a43',
        description: input.description ?? '',
        default_priority: input.defaultPriority ?? 75,
        fsrs_retention: input.fsrsRetention ?? null,
        sort_order: input.sortOrder ?? 0,
        deleted_at: null,
      };
      this.state.tracks[id] = row;
      this.enqueueOutbox(opId, [
        { kind: 'track', op: 'upsert', id, base_op_id: null, data: pickAllowed('track', row as unknown as Record<string, unknown>) },
      ]);
      return row;
    });
  }

  public async updateTrack(
    opId: string,
    id: string,
    patch: {
      name?: string;
      color?: string;
      description?: string;
      defaultPriority?: number;
      fsrsRetention?: number | null;
      sortOrder?: number;
    },
  ) {
    return this.runIdempotent(opId, 'track.update', { id, patch }, () => {
      const cur = this.state.tracks[id];
      if (!cur || cur.deleted_at !== null) throw new Error(`Track '${id}' not found`);
      const next: MobileTrackRow = {
        ...cur,
        name: patch.name?.trim() ?? cur.name,
        color: patch.color ?? cur.color,
        description: patch.description ?? cur.description,
        default_priority: patch.defaultPriority ?? cur.default_priority,
        fsrs_retention: patch.fsrsRetention !== undefined ? patch.fsrsRetention : cur.fsrs_retention,
        sort_order: patch.sortOrder ?? cur.sort_order,
      };
      this.state.tracks[id] = next;
      this.enqueueOutbox(opId, [
        {
          kind: 'track',
          op: 'upsert',
          id,
          base_op_id: this.getLocalBaseOpId('track', id),
          data: pickAllowed('track', next as unknown as Record<string, unknown>),
        },
      ]);
      return next;
    });
  }

  public async deleteTrack(opId: string, id: string, nowMs: number = Date.now()) {
    return this.runIdempotent(opId, 'track.delete', { id }, () => {
      const cur = this.state.tracks[id];
      if (!cur || cur.deleted_at !== null) throw new Error(`Track '${id}' not found`);
      const deleted: MobileTrackRow = { ...cur, deleted_at: nowMs };
      this.state.tracks[id] = deleted;
      this.enqueueOutbox(
        opId,
        [
          {
            kind: 'track',
            op: 'delete',
            id,
            base_op_id: this.getLocalBaseOpId('track', id),
            data: pickAllowed('track', deleted as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return { deleted: true as const, id };
    });
  }

  public async listChapters(trackId: string) {
    await this.init();
    const chapters = Object.values(this.state.chapters)
      .filter((c) => c.deleted_at === null && c.track_id === trackId)
      .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    const liveNodes = Object.values(this.state.nodes).filter((n) => n.deleted_at === null);
    return chapters.map((ch) => {
      const cn = liveNodes.filter((n) => n.chapter_id === ch.id);
      return {
        ...ch,
        stats: {
          topicsTotal: cn.filter((n) => n.type === 'topic').length,
          topicsUnderstood: cn.filter((n) => n.type === 'topic' && (n.status === 'understood' || n.status === 'digested')).length,
          exercisesActive: cn.filter((n) => n.type === 'exercise' && n.status === 'active').length,
          exercisesLocked: cn.filter((n) => n.type === 'exercise' && n.status === 'locked').length,
          itemsActive: cn.filter((n) => n.type === 'item' && n.status === 'active').length,
        },
      };
    });
  }

  public async createChapter(
    opId: string,
    input: {
      id?: string;
      trackId: string;
      title: string;
      parentChapterId?: string | null;
      sortOrder?: number;
      documentId?: string | null;
      pageStart?: number | null;
      pageEnd?: number | null;
    },
  ) {
    return this.runIdempotent(opId, 'chapter.create', input, () => {
      const id = input.id ?? `ch_${ulid()}`;
      const existing = Object.values(this.state.chapters).filter((c) => c.track_id === input.trackId && c.deleted_at === null);
      const maxOrder = existing.reduce((m, c) => Math.max(m, c.sort_order), -1);
      const row: MobileChapterRow = {
        id,
        track_id: input.trackId,
        title: input.title.trim(),
        parent_chapter_id: input.parentChapterId ?? null,
        sort_order: input.sortOrder ?? maxOrder + 1,
        document_id: input.documentId ?? null,
        page_start: input.pageStart ?? null,
        page_end: input.pageEnd ?? null,
        deleted_at: null,
      };
      this.state.chapters[id] = row;
      this.enqueueOutbox(opId, [
        { kind: 'chapter', op: 'upsert', id, base_op_id: null, data: pickAllowed('chapter', row as unknown as Record<string, unknown>) },
      ]);
      return row;
    });
  }

  public async importChaptersFromToc(
    opId: string,
    input: { trackId: string; documentId: string; entries: Array<{ title: string; pageStart: number; pageEnd: number }> },
  ) {
    return this.runIdempotent(opId, 'chapter.import_toc', input, () => {
      const doc = this.state.documents[input.documentId];
      if (!doc || doc.deleted_at !== null) throw new Error(`Document '${input.documentId}' not found`);
      const existing = Object.values(this.state.chapters).filter((c) => c.track_id === input.trackId && c.deleted_at === null);
      let order = existing.reduce((m, c) => Math.max(m, c.sort_order), -1) + 1;
      const created: MobileChapterRow[] = [];
      for (const e of input.entries) {
        const title = e.title.trim();
        if (!title) continue;
        const pStart = Math.max(1, Math.min(e.pageStart, doc.total_pages));
        const pEnd = Math.max(pStart, Math.min(e.pageEnd, doc.total_pages));
        const row: MobileChapterRow = {
          id: `ch_${ulid()}`,
          track_id: input.trackId,
          title,
          parent_chapter_id: null,
          sort_order: order++,
          document_id: input.documentId,
          page_start: pStart,
          page_end: pEnd,
          deleted_at: null,
        };
        this.state.chapters[row.id] = row;
        created.push(row);
      }
      this.enqueueOutbox(
        opId,
        created.map((ch) => ({
          kind: 'chapter',
          op: 'upsert',
          id: ch.id,
          base_op_id: null,
          data: pickAllowed('chapter', ch as unknown as Record<string, unknown>),
        })),
      );
      return created;
    });
  }

  // ==================== Documents & Anchors ====================

  public async ingestDocument(
    opId: string,
    input: {
      id?: string;
      trackId?: string | null;
      title: string;
      fileExt: DocumentExt;
      mimeType: string;
      bytes: Uint8Array;
      totalPages?: number;
      outline?: unknown;
    },
    nowMs: number = Date.now(),
  ) {
    await this.init();
    const sha256 = await sha256HexBytes(input.bytes);
    await this.persistence.putBlob(sha256, input.bytes);
    const sizeBytes = input.bytes.byteLength;
    return this.runIdempotent(
      opId,
      'document.ingest',
      { id: input.id, trackId: input.trackId ?? null, title: input.title, fileExt: input.fileExt, sha256, sizeBytes },
      () => {
        this.state.blobs[sha256] = { sha256, size_bytes: sizeBytes, mime_type: input.mimeType };
        this.state.localBlobCache[sha256] = {
          sha256,
          local_present: 1,
          remote_verified_at: this.state.localBlobCache[sha256]?.remote_verified_at ?? null,
          remote_vault_id: this.state.localBlobCache[sha256]?.remote_vault_id ?? null,
          remote_epoch: this.state.localBlobCache[sha256]?.remote_epoch ?? null,
          last_accessed_at: nowMs,
        };
        const id = input.id ?? `doc_${ulid()}`;
        const row: MobileDocumentRow = {
          id,
          track_id: input.trackId ?? null,
          title: input.title.trim(),
          file_ext: input.fileExt,
          blob_sha256: sha256,
          total_pages: Math.max(1, input.totalPages ?? 1),
          outline_json: input.outline !== undefined ? JSON.stringify(input.outline) : null,
          deleted_at: null,
        };
        this.state.documents[id] = row;
        this.state.localReader[id] = 1;
        this.enqueueOutbox(
          opId,
          [
            { kind: 'blob_meta', op: 'append', id: sha256, data: { sha256, size_bytes: sizeBytes, mime_type: input.mimeType } },
            { kind: 'document', op: 'upsert', id, base_op_id: null, data: pickAllowed('document', row as unknown as Record<string, unknown>) },
          ],
          nowMs,
        );
        return this.enrichDocument(row);
      },
    );
  }

  private enrichDocument(d: MobileDocumentRow) {
    const b = this.state.blobs[d.blob_sha256];
    const cache = this.state.localBlobCache[d.blob_sha256];
    return {
      ...d,
      size_bytes: b?.size_bytes ?? 0,
      mime_type: b?.mime_type ?? 'application/octet-stream',
      last_page: this.state.localReader[d.id] ?? 1,
      local_present: cache?.local_present ?? 0,
    };
  }

  public async listDocuments(trackId?: string) {
    await this.init();
    return Object.values(this.state.documents)
      .filter((d) => d.deleted_at === null && (!trackId || d.track_id === trackId))
      .sort((a, b) => b.id.localeCompare(a.id))
      .map((d) => this.enrichDocument(d));
  }

  public async getDocument(id: string) {
    await this.init();
    const d = this.state.documents[id];
    if (!d || d.deleted_at !== null) return null;
    return this.enrichDocument(d);
  }

  public async updateDocumentMeta(
    opId: string,
    docId: string,
    patch: { totalPages?: number; outline?: unknown; title?: string; trackId?: string | null },
  ) {
    return this.runIdempotent(opId, 'document.update_meta', { docId, patch }, () => {
      const cur = this.state.documents[docId];
      if (!cur || cur.deleted_at !== null) throw new Error(`Document '${docId}' not found`);
      const next: MobileDocumentRow = {
        ...cur,
        total_pages: patch.totalPages !== undefined ? Math.max(1, patch.totalPages) : cur.total_pages,
        outline_json: patch.outline !== undefined ? JSON.stringify(patch.outline) : cur.outline_json,
        title: patch.title?.trim() ?? cur.title,
        track_id: patch.trackId !== undefined ? patch.trackId : cur.track_id,
      };
      this.state.documents[docId] = next;
      this.enqueueOutbox(opId, [
        {
          kind: 'document',
          op: 'upsert',
          id: docId,
          base_op_id: this.getLocalBaseOpId('document', docId),
          data: pickAllowed('document', next as unknown as Record<string, unknown>),
        },
      ]);
      return this.enrichDocument(next);
    });
  }

  public async setReaderLastPage(documentId: string, lastPage: number) {
    await this.init();
    const doc = this.state.documents[documentId];
    if (!doc || doc.deleted_at !== null) throw new Error(`Document '${documentId}' not found`);
    const clamped = Math.max(1, Math.min(Math.round(lastPage), doc.total_pages));
    this.state.localReader[documentId] = clamped;
    await this.persist();
    return { documentId, lastPage: clamped };
  }

  public async getDocumentBytes(docId: string): Promise<Uint8Array> {
    await this.init();
    const doc = this.state.documents[docId];
    if (!doc || doc.deleted_at !== null) throw new Error('HTTP 404: NOT_FOUND');
    const bytes = await this.persistence.getBlob(doc.blob_sha256);
    if (!bytes) {
      throw new Error('HTTP 404: BLOB_MISSING_LOCAL');
    }
    const cache = this.state.localBlobCache[doc.blob_sha256];
    if (cache) {
      cache.last_accessed_at = Date.now();
      await this.persist();
    }
    return bytes;
  }

  public async getBlobBase64(sha256: string): Promise<string> {
    await this.init();
    const bytes = await this.persistence.getBlob(sha256);
    if (!bytes) throw new Error('HTTP 404: BLOB_NOT_FOUND');
    return bytesToBase64(bytes);
  }

  public async createReadingAnchor(
    opId: string,
    input: {
      id?: string;
      documentId: string;
      pageNumber?: number | null;
      rect?: unknown;
      selectedText?: string;
      surroundingText?: string;
      cropPngBase64?: string | null;
      userQuestion?: string;
      setActive?: boolean;
    },
    nowMs: number = Date.now(),
  ) {
    await this.init();
    let cropSha: string | null = null;
    let cropSize = 0;
    if (input.cropPngBase64) {
      const bytes = base64ToBytes(input.cropPngBase64);
      cropSha = await sha256HexBytes(bytes);
      cropSize = bytes.byteLength;
      await this.persistence.putBlob(cropSha, bytes);
    }
    return this.runIdempotent(opId, 'anchor.create', { ...input, cropPngBase64: cropSha }, () => {
      if (cropSha) {
        this.state.blobs[cropSha] = { sha256: cropSha, size_bytes: cropSize, mime_type: 'image/png' };
        this.state.localBlobCache[cropSha] = {
          sha256: cropSha,
          local_present: 1,
          remote_verified_at: this.state.localBlobCache[cropSha]?.remote_verified_at ?? null,
          remote_vault_id: this.state.localBlobCache[cropSha]?.remote_vault_id ?? null,
          remote_epoch: this.state.localBlobCache[cropSha]?.remote_epoch ?? null,
          last_accessed_at: nowMs,
        };
      }
      const id = input.id ?? `anc_${ulid()}`;
      const row: MobileReadingAnchorRow = {
        id,
        document_id: input.documentId,
        page_number: input.pageNumber ?? null,
        rect_json: input.rect !== undefined && input.rect !== null ? JSON.stringify(input.rect) : null,
        selected_text: input.selectedText ?? '',
        surrounding_text: (input.surroundingText ?? '').slice(0, 2000),
        crop_blob_sha256: cropSha,
        user_question: input.userQuestion ?? '',
        created_at: nowMs,
        deleted_at: null,
      };
      this.state.readingAnchors[id] = row;
      if (input.setActive) this.state.activeAnchorId = id;
      const muts: SyncMutation[] = [];
      if (cropSha) {
        muts.push({ kind: 'blob_meta', op: 'append', id: cropSha, data: { sha256: cropSha, size_bytes: cropSize, mime_type: 'image/png' } });
      }
      muts.push({
        kind: 'reading_anchor',
        op: 'upsert',
        id,
        base_op_id: null,
        data: pickAllowed('reading_anchor', row as unknown as Record<string, unknown>),
      });
      this.enqueueOutbox(opId, muts, nowMs);
      return row;
    });
  }

  public async listAnchors(documentId?: string, pageNumber?: number) {
    await this.init();
    return Object.values(this.state.readingAnchors)
      .filter(
        (a) =>
          a.deleted_at === null &&
          (!documentId || a.document_id === documentId) &&
          (pageNumber === undefined || a.page_number === pageNumber),
      )
      .sort((a, b) => b.created_at - a.created_at);
  }

  public async getActiveAnchor() {
    await this.init();
    if (!this.state.activeAnchorId) return null;
    const a = this.state.readingAnchors[this.state.activeAnchorId];
    if (!a || a.deleted_at !== null) return null;
    const d = this.state.documents[a.document_id];
    if (!d || d.deleted_at !== null) return null;
    return { ...a, document_title: d.title, file_ext: d.file_ext };
  }

  public async clearActiveAnchor() {
    await this.init();
    this.state.activeAnchorId = null;
    await this.persist();
    return { cleared: true };
  }

  // ==================== Nodes, Links & Deterministic Replay ====================

  private getOrCreateFsrsConfig(nodeType: 'item' | 'exercise', trackId: string): AlgorithmConfigSnapshot {
    const base = nodeType === 'item' ? DEFAULT_ITEM_FSRS_CONFIG : DEFAULT_EXERCISE_FSRS_CONFIG;
    const trk = this.state.tracks[trackId];
    const retention = trk?.fsrs_retention;
    if (!retention || Math.abs(retention - base.params.request_retention) < 1e-6) {
      return base;
    }
    const id = `fsrs6-${nodeType}-r${Math.round(retention * 1000)}-v1`;
    if (!this.state.algorithmConfigs[id]) {
      const cfg: AlgorithmConfigSnapshot = {
        id,
        library_version: LOCKED_FSRS_LIBRARY_VERSION,
        params: { ...base.params, request_retention: retention, w: LOCKED_FSRS6_WEIGHTS, enable_fuzz: false },
      };
      this.state.algorithmConfigs[id] = {
        id,
        library_version: cfg.library_version,
        params_json: JSON.stringify(cfg.params),
      };
    }
    const saved = this.state.algorithmConfigs[id]!;
    return { id: saved.id, library_version: saved.library_version, params: JSON.parse(saved.params_json) };
  }

  private reevaluateLockedExercise(exerciseId: string, nowMs: number): boolean {
    const ex = this.state.nodes[exerciseId];
    if (!ex || ex.deleted_at !== null || ex.type !== 'exercise' || ex.status !== 'locked') return false;
    const prereqs = Object.values(this.state.nodeLinks)
      .filter((l) => l.deleted_at === null && l.to_node_id === exerciseId && l.relation === 'prerequisite')
      .map((l) => {
        const t = this.state.nodes[l.from_node_id];
        return {
          topicId: l.from_node_id,
          status: (t?.status ?? 'active') as TopicStatus,
          deleted: !t || t.deleted_at !== null,
        };
      });
    const evalRes = evaluateExerciseUnlock('locked', prereqs);
    if (!evalRes.unlocked) return false;
    ex.status = 'active';
    ex.fsrs_json = ex.fsrs_json ?? JSON.stringify(createInitialFsrsCard(ex.created_at));
    ex.due_at = ex.due_at ?? nowMs;
    return true;
  }

  private replayNodeProjection(nodeId: string, nowMs: number = Date.now()): void {
    const node = this.state.nodes[nodeId];
    if (!node) return;
    if (node.type === 'item' || node.type === 'exercise') {
      if (node.type === 'exercise' && node.status === 'locked' && node.deleted_at === null) {
        this.reevaluateLockedExercise(node.id, nowMs);
      }
      const logs = Object.values(this.state.reviewLogs)
        .filter((r) => r.node_id === nodeId && r.action === 'fsrs_rate' && r.rating !== null && r.algorithm_config_id)
        .sort((a, b) => a.reviewed_at - b.reviewed_at || a.device_id.localeCompare(b.device_id) || a.id.localeCompare(b.id));
      if (logs.length === 0) {
        if (node.status === 'active' && !node.fsrs_json) {
          node.fsrs_json = JSON.stringify(createInitialFsrsCard(node.created_at));
          node.due_at = node.due_at ?? node.created_at;
        }
        return;
      }
      const cfgMap = new Map<string, AlgorithmConfigSnapshot>();
      for (const l of logs) {
        const cid = l.algorithm_config_id!;
        const cRow = this.state.algorithmConfigs[cid];
        if (cRow) cfgMap.set(cid, { id: cRow.id, library_version: cRow.library_version, params: JSON.parse(cRow.params_json) });
      }
      const events: FsrsReviewEvent[] = logs.map((l) => ({
        id: l.id,
        node_id: l.node_id,
        device_id: l.device_id,
        reviewed_at: l.reviewed_at,
        rating: l.rating as FsrsRatingValue,
        algorithm_config_id: l.algorithm_config_id!,
      }));
      const rep = replayFsrsCard(node.created_at, events, cfgMap);
      node.fsrs_json = JSON.stringify(rep.card);
      node.due_at = rep.due_at;
      node.reps = rep.reps;
      node.lapses = rep.lapses;
      node.is_leech = rep.is_leech ? 1 : 0;
      return;
    }

    // Topic deterministic replay
    const tLogs = Object.values(this.state.reviewLogs)
      .filter((r) => r.node_id === nodeId && r.action.startsWith('topic_'))
      .sort((a, b) => a.reviewed_at - b.reviewed_at || a.device_id.localeCompare(b.device_id) || a.id.localeCompare(b.id));
    if (tLogs.length > 0) {
      const evs: TopicReviewReplayEvent[] = tLogs.map((r) => ({
        id: r.id,
        device_id: r.device_id,
        reviewed_at: r.reviewed_at,
        study_tz: r.study_tz,
        action: r.action as TopicReviewAction,
      }));
      const rep = replayTopicReviews(
        {
          created_at: node.created_at,
          priority: node.priority,
          priority_boost: node.priority_boost,
          boost_expires_at: node.boost_expires_at,
          a_factor: node.a_factor,
          suspended: node.status === 'suspended',
          cutoffHour: this.state.settings.cutoffHour,
        },
        evs,
      );
      const latestRevAt = tLogs[tLogs.length - 1]!.reviewed_at;
      const boostStarted = node.priority_boost > 0 && node.boost_expires_at !== null ? node.boost_expires_at - 7 * 86_400_000 : null;
      const keepBacktrack = boostStarted !== null && boostStarted > latestRevAt && node.status === 'active';
      node.status = keepBacktrack ? 'active' : rep.status;
      node.interval_days = rep.interval_days;
      node.due_at = keepBacktrack ? boostStarted : rep.due_at;
      node.reps = rep.reps;
    }
    if (node.status === 'understood' || node.status === 'digested' || node.deleted_at !== null) {
      for (const l of Object.values(this.state.nodeLinks)) {
        if (l.deleted_at === null && l.from_node_id === node.id && l.relation === 'prerequisite') {
          this.reevaluateLockedExercise(l.to_node_id, nowMs);
        }
      }
    }
  }

  public async createNode(
    opId: string,
    input: {
      id?: string;
      type: NodeType;
      trackId: string;
      chapterId?: string | null;
      parentId?: string | null;
      documentId?: string | null;
      originAnchorId?: string | null;
      title: string;
      contentMd?: string;
      answerMd?: string;
      cardSubtype?: CardSubtype | null;
      sourceUrl?: string | null;
      sourceCodeRef?: string | null;
      tags?: string[];
      priority?: number;
      asDraft?: boolean;
      isExtract?: boolean;
      aiAuditNote?: string;
      prerequisiteTopicIds?: string[];
    },
    nowMs: number = Date.now(),
  ) {
    return this.runIdempotent(opId, 'node.create', input, () => {
      const trk = this.state.tracks[input.trackId];
      if (!trk || trk.deleted_at !== null) throw new Error(`Track '${input.trackId}' not found`);
      const id = input.id ?? `nod_${ulid()}`;
      const prereqIds = Array.from(new Set(input.prerequisiteTopicIds ?? []));
      let status: NodeStatus = 'active';
      let fsrsJson: string | null = null;
      let dueAt: number | null = nowMs;
      if (input.type === 'item') {
        if (input.asDraft) {
          status = 'draft';
          dueAt = null;
        } else {
          fsrsJson = JSON.stringify(createInitialFsrsCard(nowMs));
        }
      } else if (input.type === 'exercise') {
        const prereqItems = prereqIds.map((tid) => {
          const t = this.state.nodes[tid];
          return { topicId: tid, status: (t?.status ?? 'active') as TopicStatus, deleted: !t || t.deleted_at !== null };
        });
        status = evaluateExerciseUnlock('locked', prereqItems).nextStatus;
        if (status === 'active') fsrsJson = JSON.stringify(createInitialFsrsCard(nowMs));
        else dueAt = null;
      }

      const row: MobileNodeRow = {
        rid: this.state.nextRid++,
        id,
        type: input.type,
        track_id: input.trackId,
        chapter_id: input.chapterId ?? null,
        parent_id: input.parentId ?? null,
        document_id: input.documentId ?? null,
        origin_anchor_id: input.originAnchorId ?? null,
        title: input.title.trim(),
        content_md: input.contentMd ?? '',
        answer_md: input.answerMd ?? '',
        card_subtype: input.cardSubtype ?? (input.type === 'item' ? 'qa' : null),
        source_url: input.sourceUrl ?? null,
        source_code_ref: input.sourceCodeRef ?? null,
        tags_json: JSON.stringify(input.tags ?? []),
        priority: input.priority ?? trk.default_priority,
        priority_boost: 0,
        boost_expires_at: null,
        status,
        a_factor: 1.6,
        interval_days: 1,
        due_at: dueAt,
        postpone_until: null,
        fsrs_json: fsrsJson,
        reps: 0,
        lapses: 0,
        is_leech: 0,
        ai_audit_note: input.aiAuditNote ?? '',
        created_at: nowMs,
        deleted_at: null,
      };
      this.state.nodes[id] = row;

      const muts: SyncMutation[] = [
        { kind: 'node', op: 'upsert', id, base_op_id: null, data: pickAllowed('node', row as unknown as Record<string, unknown>) },
      ];
      if (input.type === 'exercise') {
        for (const tid of prereqIds) {
          const lnk: MobileNodeLinkRow = {
            id: `lnk_${ulid()}`,
            from_node_id: tid,
            to_node_id: id,
            relation: 'prerequisite',
            note: '',
            deleted_at: null,
          };
          this.state.nodeLinks[lnk.id] = lnk;
          muts.push({
            kind: 'node_link',
            op: 'upsert',
            id: lnk.id,
            base_op_id: null,
            data: pickAllowed('node_link', lnk as unknown as Record<string, unknown>),
          });
        }
      }
      if (input.isExtract) {
        const dayKey = computeStudyDayKey(nowMs, this.state.settings.studyTz, this.state.settings.cutoffHour);
        const act: MobileActivityEventRow = {
          id: `act_${ulid()}`,
          source_command_id: opId,
          event_type: 'extract_or_anchor',
          node_id: id,
          track_id: input.trackId,
          device_id: this.state.deviceId,
          created_at: nowMs,
          study_day_key: dayKey,
          study_tz: this.state.settings.studyTz,
          score: this.state.settings.activityWeights.extract_or_anchor,
          duration_sec: 0,
        };
        this.state.activityEvents[act.id] = act;
        muts.push({ kind: 'activity_event', op: 'append', id: act.id, data: act as unknown as Record<string, unknown> });
      }
      this.enqueueOutbox(opId, muts, nowMs);
      return row;
    });
  }

  public async listNodes(
    filters: { trackId?: string; chapterId?: string; type?: NodeType; status?: NodeStatus; leechOnly?: boolean; limit?: number } = {},
  ) {
    await this.init();
    const limit = Math.max(1, Math.min(filters.limit ?? 200, 1000));
    return Object.values(this.state.nodes)
      .filter(
        (n) =>
          n.deleted_at === null &&
          (!filters.trackId || n.track_id === filters.trackId) &&
          (!filters.chapterId || n.chapter_id === filters.chapterId) &&
          (!filters.type || n.type === filters.type) &&
          (!filters.status || n.status === filters.status) &&
          (!filters.leechOnly || n.is_leech === 1),
      )
      .sort((a, b) => b.priority - a.priority || b.created_at - a.created_at)
      .slice(0, limit);
  }

  public async getNodeDetail(id: string) {
    await this.init();
    const node = this.state.nodes[id];
    if (!node || node.deleted_at !== null) return null;
    const links = Object.values(this.state.nodeLinks).filter((l) => l.deleted_at === null);
    const prerequisites = links
      .filter((l) => l.to_node_id === id && l.relation === 'prerequisite')
      .map((l) => {
        const n = this.state.nodes[l.from_node_id];
        return n && n.deleted_at === null
          ? { link_id: l.id, id: n.id, title: n.title, status: n.status, chapter_id: n.chapter_id, document_id: n.document_id }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const unlocksExercises = links
      .filter((l) => l.from_node_id === id && l.relation === 'prerequisite')
      .map((l) => {
        const n = this.state.nodes[l.to_node_id];
        return n && n.deleted_at === null
          ? { link_id: l.id, id: n.id, title: n.title, status: n.status, source_code_ref: n.source_code_ref }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const wrongCauses = links
      .filter((l) => l.from_node_id === id && l.relation === 'wrong_cause')
      .map((l) => {
        const n = this.state.nodes[l.to_node_id];
        return n && n.deleted_at === null
          ? { link_id: l.id, note: l.note, topic_id: n.id, topic_title: n.title, topic_status: n.status }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const originAnchor =
      node.origin_anchor_id && this.state.readingAnchors[node.origin_anchor_id]?.deleted_at === null
        ? this.state.readingAnchors[node.origin_anchor_id]!
        : null;
    return { ...node, prerequisites, unlocksExercises, wrongCauses, originAnchor };
  }

  public async updateNode(
    opId: string,
    id: string,
    patch: {
      title?: string;
      contentMd?: string;
      answerMd?: string;
      chapterId?: string | null;
      priority?: number;
      status?: NodeStatus;
      cardSubtype?: CardSubtype | null;
      sourceUrl?: string | null;
      sourceCodeRef?: string | null;
      tags?: string[];
      aFactor?: number;
      aiAuditNote?: string;
    },
    nowMs: number = Date.now(),
  ) {
    return this.runIdempotent(opId, 'node.update', { id, patch }, () => {
      const cur = this.state.nodes[id];
      if (!cur || cur.deleted_at !== null) throw new Error(`Node '${id}' not found`);
      const nextStatus = patch.status ?? cur.status;
      let nextFsrs = cur.fsrs_json;
      let nextDue = cur.due_at;
      if ((cur.type === 'item' || cur.type === 'exercise') && nextStatus === 'active') {
        if (!nextFsrs) nextFsrs = JSON.stringify(createInitialFsrsCard(cur.created_at));
        if (nextDue === null) nextDue = nowMs;
      }
      const next: MobileNodeRow = {
        ...cur,
        title: patch.title?.trim() ?? cur.title,
        content_md: patch.contentMd ?? cur.content_md,
        answer_md: patch.answerMd ?? cur.answer_md,
        chapter_id: patch.chapterId !== undefined ? patch.chapterId : cur.chapter_id,
        priority: patch.priority ?? cur.priority,
        status: nextStatus,
        card_subtype: patch.cardSubtype !== undefined ? patch.cardSubtype : cur.card_subtype,
        source_url: patch.sourceUrl !== undefined ? patch.sourceUrl : cur.source_url,
        source_code_ref: patch.sourceCodeRef !== undefined ? patch.sourceCodeRef : cur.source_code_ref,
        tags_json: patch.tags ? JSON.stringify(patch.tags) : cur.tags_json,
        a_factor: patch.aFactor ?? cur.a_factor,
        ai_audit_note: patch.aiAuditNote ?? cur.ai_audit_note,
        fsrs_json: nextFsrs,
        due_at: nextDue,
      };
      this.state.nodes[id] = next;
      this.enqueueOutbox(
        opId,
        [
          {
            kind: 'node',
            op: 'upsert',
            id,
            base_op_id: this.getLocalBaseOpId('node', id),
            data: pickAllowed('node', next as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return next;
    });
  }

  public async deleteNode(opId: string, id: string, nowMs: number = Date.now()) {
    return this.runIdempotent(opId, 'node.delete', { id }, () => {
      const cur = this.state.nodes[id];
      if (!cur || cur.deleted_at !== null) throw new Error(`Node '${id}' not found`);
      cur.deleted_at = nowMs;
      if (cur.type === 'topic') {
        for (const l of Object.values(this.state.nodeLinks)) {
          if (l.deleted_at === null && l.from_node_id === id && l.relation === 'prerequisite') {
            this.reevaluateLockedExercise(l.to_node_id, nowMs);
          }
        }
      }
      this.enqueueOutbox(
        opId,
        [
          {
            kind: 'node',
            op: 'delete',
            id,
            base_op_id: this.getLocalBaseOpId('node', id),
            data: pickAllowed('node', cur as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return { deleted: true as const, id };
    });
  }

  public async restoreNode(opId: string, id: string, nowMs: number = Date.now()) {
    return this.runIdempotent(opId, 'node.restore', { id }, () => {
      const cur = this.state.nodes[id];
      if (!cur) throw new Error(`Node '${id}' not found`);
      cur.deleted_at = null;
      this.enqueueOutbox(
        opId,
        [
          {
            kind: 'node',
            op: 'restore',
            id,
            base_op_id: this.getLocalBaseOpId('node', id),
            data: pickAllowed('node', cur as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return cur;
    });
  }

  public async manualUnlockExercise(opId: string, exerciseId: string, nowMs: number = Date.now()) {
    return this.runIdempotent(opId, 'exercise.manual_unlock', { exerciseId }, () => {
      const ex = this.state.nodes[exerciseId];
      if (!ex || ex.deleted_at !== null || ex.type !== 'exercise') throw new Error(`Exercise '${exerciseId}' not found`);
      if (ex.status === 'locked') {
        ex.status = 'active';
        ex.fsrs_json = ex.fsrs_json ?? JSON.stringify(createInitialFsrsCard(ex.created_at));
        ex.due_at = ex.due_at ?? nowMs;
      }
      this.enqueueOutbox(
        opId,
        [
          {
            kind: 'node',
            op: 'upsert',
            id: exerciseId,
            base_op_id: this.getLocalBaseOpId('node', exerciseId),
            data: pickAllowed('node', ex as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return ex;
    });
  }

  // ==================== Search, Queue, Reviews, Postpone, Heatmap ====================

  public async searchNodes(query: string, trackId?: string, limit: number = 50) {
    await this.init();
    const plan = classifySearchQuery(query, false);
    if (plan.mode === 'empty') return { backend: 'empty' as const, hits: [] };
    const needle = plan.mode === 'instr_fallback' ? plan.needleLower : plan.raw.trim().toLowerCase();
    const hits = Object.values(this.state.nodes)
      .filter(
        (n) =>
          n.deleted_at === null &&
          (!trackId || n.track_id === trackId) &&
          (n.title.toLowerCase().includes(needle) ||
            n.content_md.toLowerCase().includes(needle) ||
            n.answer_md.toLowerCase().includes(needle) ||
            (n.source_code_ref ?? '').toLowerCase().includes(needle)),
      )
      .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((n) => ({
        id: n.id,
        type: n.type,
        track_id: n.track_id,
        title: n.title,
        source_code_ref: n.source_code_ref,
        status: n.status,
        priority: n.priority,
      }));
    return { backend: 'instr_fallback' as const, hits };
  }

  private getProcessedTodaySets(studyDayKey: string) {
    const processedNodeIds = new Set<string>();
    const processedCountByType = { item: 0, topic: 0, exercise: 0 };
    for (const r of Object.values(this.state.reviewLogs)) {
      if (r.study_day_key !== studyDayKey) continue;
      const n = this.state.nodes[r.node_id];
      if (!n || processedNodeIds.has(r.node_id)) continue;
      processedNodeIds.add(r.node_id);
      processedCountByType[n.type] += 1;
    }
    return { processedNodeIds, processedCountByType };
  }

  private loadQueueCandidates(): QueueNodeCandidate[] {
    return Object.values(this.state.nodes)
      .filter((n) => n.deleted_at === null)
      .map((n) => ({
        id: n.id,
        type: n.type,
        track_id: n.track_id,
        chapter_id: n.chapter_id,
        title: n.title,
        priority: n.priority,
        priority_boost: n.priority_boost,
        boost_expires_at: n.boost_expires_at,
        status: n.status,
        due_at: n.due_at,
        postpone_until: n.postpone_until,
        fsrs: n.fsrs_json ? (JSON.parse(n.fsrs_json) as FsrsCardSnapshot) : null,
        deleted_at: n.deleted_at,
      }));
  }

  public async getTodayQueue(
    options: { mode?: QueueMode; trackId?: string; currentChapterId?: string | null; nowMs?: number } = {},
  ) {
    await this.init();
    const nowMs = options.nowMs ?? Date.now();
    const settings = this.state.settings;
    const todayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
    const { processedNodeIds, processedCountByType } = this.getProcessedTodaySets(todayKey);
    const extra = this.state.extraBudgetByDay[todayKey] ?? {};

    let candidates = this.loadQueueCandidates();
    if (options.trackId) {
      candidates = candidates.filter((c) => c.track_id === options.trackId);
    }

    let nextChapterId: string | null = null;
    if (options.currentChapterId) {
      const curCh = this.state.chapters[options.currentChapterId];
      if (curCh && curCh.deleted_at === null) {
        const nxt = Object.values(this.state.chapters)
          .filter((c) => c.deleted_at === null && c.track_id === curCh.track_id && c.sort_order > curCh.sort_order)
          .sort((a, b) => a.sort_order - b.sort_order)[0];
        nextChapterId = nxt?.id ?? null;
      }
    }

    const composed: ComposedDailyQueue = composeDailyQueue({
      nodes: candidates,
      nowMs,
      timeZone: settings.studyTz,
      cutoffHour: settings.cutoffHour,
      mode: options.mode ?? 'mixed',
      budget: settings.dailyBudget,
      extraBudget: extra,
      processedNodeIdsToday: processedNodeIds,
      processedCountByTypeToday: processedCountByType,
      currentChapterId: options.currentChapterId ?? null,
      nextChapterId,
      fsrsConfigByNodeType: {
        item: DEFAULT_ITEM_FSRS_CONFIG,
        exercise: DEFAULT_EXERCISE_FSRS_CONFIG,
      },
    });

    const hydratedNodes: Record<string, Awaited<ReturnType<MobileMemoFlowEngine['getNodeDetail']>>> = {};
    for (const q of composed.queue) {
      hydratedNodes[q.nodeId] = await this.getNodeDetail(q.nodeId);
    }

    const liveNodes = Object.values(this.state.nodes).filter((n) => n.deleted_at === null);
    return {
      ...composed,
      hydratedNodes,
      draftsCount: liveNodes.filter((n) => n.type === 'item' && n.status === 'draft').length,
      leechCount: liveNodes.filter((n) => n.is_leech === 1 && n.status === 'active').length,
    };
  }

  public async addExtraDailyBudget(opId: string, nodeType: NodeType, delta: number, nowMs: number = Date.now()) {
    return this.runIdempotent(opId, 'budget.extra', { nodeType, delta }, () => {
      const todayKey = computeStudyDayKey(nowMs, this.state.settings.studyTz, this.state.settings.cutoffHour);
      const cur = this.state.extraBudgetByDay[todayKey] ?? {};
      cur[nodeType] = (cur[nodeType] ?? 0) + Math.max(1, Math.min(delta, 100));
      this.state.extraBudgetByDay[todayKey] = cur;
      return cur;
    });
  }

  public async submitReview(
    opId: string,
    input: {
      nodeId: string;
      action: 'fsrs_rate' | TopicReviewAction;
      rating?: FsrsRatingValue;
      effortMode?: 'solo' | 'guided';
      elapsedMs?: number;
    },
    nowMs: number = Date.now(),
  ) {
    return this.runIdempotent(opId, 'queue.review', input, () => {
      const node = this.state.nodes[input.nodeId];
      if (!node || node.deleted_at !== null) throw new Error(`Node '${input.nodeId}' not found`);
      const settings = this.state.settings;
      const studyDayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
      const elapsedMs = Math.max(0, Math.round(input.elapsedMs ?? 0));
      const reviewLogId = `rev_${ulid()}`;
      const unlockedExerciseIds: string[] = [];
      let activityScoreEarned = 0;
      const syncMutations: SyncMutation[] = [];

      if (input.action === 'fsrs_rate') {
        if (node.type !== 'item' && node.type !== 'exercise') throw new Error('fsrs_rate only valid for Item/Exercise');
        if (!input.rating) throw new Error('rating required');
        const cfg = this.getOrCreateFsrsConfig(node.type, node.track_id);
        syncMutations.push({
          kind: 'algorithm_config',
          op: 'append',
          id: cfg.id,
          data: { id: cfg.id, library_version: cfg.library_version, params_json: JSON.stringify(cfg.params) },
        });
        const curCard = node.fsrs_json ? (JSON.parse(node.fsrs_json) as FsrsCardSnapshot) : createInitialFsrsCard(node.created_at);
        const wasRelearning = curCard.state === 3;
        const stepped = rateFsrsCard(curCard, nowMs, input.rating, cfg);
        const rev: MobileReviewLogRow = {
          id: reviewLogId,
          node_id: node.id,
          device_id: this.state.deviceId,
          reviewed_at: nowMs,
          study_day_key: studyDayKey,
          study_tz: settings.studyTz,
          action: 'fsrs_rate',
          rating: input.rating,
          elapsed_ms: elapsedMs,
          algorithm_config_id: cfg.id,
          inputs_json: JSON.stringify({ effortMode: input.effortMode ?? 'solo', wasRelearning }),
        };
        this.state.reviewLogs[reviewLogId] = rev;
        syncMutations.push({ kind: 'review_log', op: 'append', id: reviewLogId, data: rev as unknown as Record<string, unknown> });

        node.fsrs_json = JSON.stringify(stepped.card);
        node.due_at = stepped.card.due_ms;
        node.postpone_until = null;
        node.reps = stepped.card.reps;
        node.lapses = stepped.card.lapses;
        node.is_leech = isCardLeech(stepped.card) ? 1 : 0;

        let eventType: ActivityEventType | null = null;
        if (node.type === 'item') {
          if (input.rating >= 3) eventType = wasRelearning ? 'review_item_recover' : 'review_item_pass';
        } else {
          if (input.effortMode === 'guided') eventType = 'solve_exercise_guided';
          else if (input.rating >= 3) eventType = 'solve_exercise_solo';
        }
        if (eventType) {
          activityScoreEarned = settings.activityWeights[eventType];
          const act: MobileActivityEventRow = {
            id: `act_${ulid()}`,
            source_command_id: opId,
            event_type: eventType,
            node_id: node.id,
            track_id: node.track_id,
            device_id: this.state.deviceId,
            created_at: nowMs,
            study_day_key: studyDayKey,
            study_tz: settings.studyTz,
            score: activityScoreEarned,
            duration_sec: Math.round(elapsedMs / 1000),
          };
          this.state.activityEvents[act.id] = act;
          syncMutations.push({ kind: 'activity_event', op: 'append', id: act.id, data: act as unknown as Record<string, unknown> });
        }
      } else {
        if (node.type !== 'topic') throw new Error('Topic action only valid for Topic');
        const topicRes = applyTopicAction(
          {
            status: node.status as TopicStatus,
            priority: node.priority,
            priority_boost: node.priority_boost,
            boost_expires_at: node.boost_expires_at,
            a_factor: node.a_factor,
            interval_days: node.interval_days,
          },
          input.action,
          nowMs,
          settings.studyTz,
          settings.cutoffHour,
        );
        const rev: MobileReviewLogRow = {
          id: reviewLogId,
          node_id: node.id,
          device_id: this.state.deviceId,
          reviewed_at: nowMs,
          study_day_key: studyDayKey,
          study_tz: settings.studyTz,
          action: input.action,
          rating: null,
          elapsed_ms: elapsedMs,
          algorithm_config_id: null,
          inputs_json: '{}',
        };
        this.state.reviewLogs[reviewLogId] = rev;
        syncMutations.push({ kind: 'review_log', op: 'append', id: reviewLogId, data: rev as unknown as Record<string, unknown> });

        node.status = topicRes.status;
        node.interval_days = topicRes.interval_days;
        node.due_at = topicRes.due_at;
        node.postpone_until = null;
        node.reps += 1;

        if (topicRes.earnsAdvanceScore) {
          activityScoreEarned = settings.activityWeights.advance_topic;
          const act: MobileActivityEventRow = {
            id: `act_${ulid()}`,
            source_command_id: opId,
            event_type: 'advance_topic',
            node_id: node.id,
            track_id: node.track_id,
            device_id: this.state.deviceId,
            created_at: nowMs,
            study_day_key: studyDayKey,
            study_tz: settings.studyTz,
            score: activityScoreEarned,
            duration_sec: Math.round(elapsedMs / 1000),
          };
          this.state.activityEvents[act.id] = act;
          syncMutations.push({ kind: 'activity_event', op: 'append', id: act.id, data: act as unknown as Record<string, unknown> });
        }
        if (topicRes.shouldCheckDownstreamUnlock) {
          for (const l of Object.values(this.state.nodeLinks)) {
            if (l.deleted_at === null && l.from_node_id === node.id && l.relation === 'prerequisite') {
              if (this.reevaluateLockedExercise(l.to_node_id, nowMs)) unlockedExerciseIds.push(l.to_node_id);
            }
          }
        }
      }

      // Append-only envelope: never coupled with node CAS edit
      this.enqueueOutbox(opId, syncMutations, nowMs);
      return { node, reviewLogId, unlockedExerciseIds, activityScoreEarned };
    });
  }

  public async backtrackExercise(
    opId: string,
    input: {
      exerciseId: string;
      topicIds: string[];
      wrongCauseNote?: string;
      draftCard?: { title: string; contentMd: string; answerMd: string; cardSubtype?: CardSubtype } | null;
    },
    nowMs: number = Date.now(),
  ) {
    return this.runIdempotent(opId, 'exercise.backtrack', input, () => {
      const ex = this.state.nodes[input.exerciseId];
      if (!ex || ex.deleted_at !== null || ex.type !== 'exercise') throw new Error(`Exercise '${input.exerciseId}' not found`);
      const boostExpiresAt = nowMs + 7 * 86_400_000;
      const boostedTopicIds: string[] = [];
      const muts: SyncMutation[] = [];

      for (const tid of Array.from(new Set(input.topicIds))) {
        const topic = this.state.nodes[tid];
        if (!topic || topic.deleted_at !== null || topic.type !== 'topic') continue;
        topic.status = 'active';
        topic.postpone_until = null;
        topic.due_at = nowMs;
        topic.priority_boost = 15;
        topic.boost_expires_at = boostExpiresAt;
        muts.push({
          kind: 'node',
          op: 'upsert',
          id: tid,
          base_op_id: this.getLocalBaseOpId('node', tid),
          data: pickAllowed('node', topic as unknown as Record<string, unknown>),
        });

        const existingLink = Object.values(this.state.nodeLinks).find(
          (l) => l.deleted_at === null && l.from_node_id === ex.id && l.to_node_id === tid && l.relation === 'wrong_cause',
        );
        const lnk: MobileNodeLinkRow = existingLink
          ? { ...existingLink, note: input.wrongCauseNote ?? '' }
          : { id: `lnk_${ulid()}`, from_node_id: ex.id, to_node_id: tid, relation: 'wrong_cause', note: input.wrongCauseNote ?? '', deleted_at: null };
        this.state.nodeLinks[lnk.id] = lnk;
        muts.push({
          kind: 'node_link',
          op: 'upsert',
          id: lnk.id,
          base_op_id: existingLink ? this.getLocalBaseOpId('node_link', existingLink.id) : null,
          data: pickAllowed('node_link', lnk as unknown as Record<string, unknown>),
        });
        boostedTopicIds.push(tid);
      }

      let draftNodeId: string | null = null;
      if (input.draftCard && input.draftCard.title.trim()) {
        draftNodeId = `nod_${ulid()}`;
        const draft: MobileNodeRow = {
          rid: this.state.nextRid++,
          id: draftNodeId,
          type: 'item',
          track_id: ex.track_id,
          chapter_id: ex.chapter_id,
          parent_id: ex.id,
          document_id: null,
          origin_anchor_id: null,
          title: input.draftCard.title.trim(),
          content_md: input.draftCard.contentMd,
          answer_md: input.draftCard.answerMd,
          card_subtype: input.draftCard.cardSubtype ?? 'qa',
          source_url: null,
          source_code_ref: null,
          tags_json: '[]',
          priority: 85,
          priority_boost: 0,
          boost_expires_at: null,
          status: 'draft',
          a_factor: 1.6,
          interval_days: 1,
          due_at: null,
          postpone_until: null,
          fsrs_json: null,
          reps: 0,
          lapses: 0,
          is_leech: 0,
          ai_audit_note: input.wrongCauseNote ? `错题反溯: ${input.wrongCauseNote}` : '错题反溯草稿卡',
          created_at: nowMs,
          deleted_at: null,
        };
        this.state.nodes[draftNodeId] = draft;
        muts.push({
          kind: 'node',
          op: 'upsert',
          id: draftNodeId,
          base_op_id: null,
          data: pickAllowed('node', draft as unknown as Record<string, unknown>),
        });
      }
      this.enqueueOutbox(opId, muts, nowMs);
      return { boostedTopicIds, draftNodeId };
    });
  }

  public async listDrafts() {
    await this.init();
    return Object.values(this.state.nodes)
      .filter((n) => n.deleted_at === null && n.type === 'item' && n.status === 'draft')
      .sort((a, b) => b.created_at - a.created_at);
  }

  public async approveDraft(
    opId: string,
    nodeId: string,
    edits?: { title?: string; contentMd?: string; answerMd?: string; priority?: number },
    nowMs: number = Date.now(),
  ) {
    return this.runIdempotent(opId, 'draft.approve', { nodeId, edits }, () => {
      const d = this.state.nodes[nodeId];
      if (!d || d.deleted_at !== null || d.type !== 'item' || d.status !== 'draft') throw new Error(`Draft '${nodeId}' not found`);
      d.title = edits?.title?.trim() ?? d.title;
      d.content_md = edits?.contentMd ?? d.content_md;
      d.answer_md = edits?.answerMd ?? d.answer_md;
      d.priority = edits?.priority ?? d.priority;
      d.status = 'active';
      d.due_at = nowMs;
      d.fsrs_json = JSON.stringify(createInitialFsrsCard(d.created_at));
      this.enqueueOutbox(
        opId,
        [
          {
            kind: 'node',
            op: 'upsert',
            id: nodeId,
            base_op_id: this.getLocalBaseOpId('node', nodeId),
            data: pickAllowed('node', d as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return d;
    });
  }

  public async discardDraft(opId: string, nodeId: string, nowMs: number = Date.now()) {
    return this.deleteNode(opId, nodeId, nowMs);
  }

  private getLastReviewId(nodeId: string): string | null {
    const logs = Object.values(this.state.reviewLogs)
      .filter((r) => r.node_id === nodeId)
      .sort((a, b) => b.reviewed_at - a.reviewed_at || b.id.localeCompare(a.id));
    return logs[0]?.id ?? null;
  }

  public async previewPostpone(nowMs: number = Date.now()) {
    await this.init();
    const settings = this.state.settings;
    const todayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
    const { processedNodeIds, processedCountByType } = this.getProcessedTodaySets(todayKey);
    const extra = this.state.extraBudgetByDay[todayKey] ?? {};
    const remainingBudgetByType: Record<NodeType, number> = {
      item: Math.max(0, settings.dailyBudget.item + (extra.item ?? 0) - processedCountByType.item),
      topic: Math.max(0, settings.dailyBudget.topic + (extra.topic ?? 0) - processedCountByType.topic),
      exercise: Math.max(0, settings.dailyBudget.exercise + (extra.exercise ?? 0) - processedCountByType.exercise),
    };
    const preview = buildPostponePreview({
      nodes: this.loadQueueCandidates(),
      nowMs,
      timeZone: settings.studyTz,
      cutoffHour: settings.cutoffHour,
      remainingBudgetByType,
      processedNodeIdsToday: processedNodeIds,
    });
    const guards: Record<string, { lastReviewId: string | null; oldPostponeUntil: number | null }> = {};
    for (const mv of preview.moves) {
      guards[mv.nodeId] = { lastReviewId: this.getLastReviewId(mv.nodeId), oldPostponeUntil: mv.oldPostponeUntil };
    }
    this.state.postponePreviewLatest = { previewId: `ppv_${ulid()}`, preview, guards };
    await this.persist();
    return this.state.postponePreviewLatest;
  }

  public async applyPostpone(opId: string, previewId: string, nowMs: number = Date.now()) {
    return this.runIdempotent(opId, 'postpone.apply', { previewId }, () => {
      const stored = this.state.postponePreviewLatest;
      if (!stored || stored.previewId !== previewId) throw new Error('HTTP 409: Postpone preview mismatch');
      const appliedMoves: Array<{ nodeId: string; oldPostponeUntil: number | null; newPostponeUntil: number; lastReviewIdAtApply: string | null }> = [];
      const skippedNodeIds: string[] = [];
      for (const mv of stored.preview.moves) {
        const n = this.state.nodes[mv.nodeId];
        const guard = stored.guards[mv.nodeId];
        const curRev = this.getLastReviewId(mv.nodeId);
        if (!n || n.deleted_at !== null || !guard || curRev !== guard.lastReviewId || n.postpone_until !== guard.oldPostponeUntil) {
          skippedNodeIds.push(mv.nodeId);
          continue;
        }
        n.postpone_until = mv.newPostponeUntil;
        appliedMoves.push({ nodeId: mv.nodeId, oldPostponeUntil: mv.oldPostponeUntil, newPostponeUntil: mv.newPostponeUntil, lastReviewIdAtApply: curRev });
      }
      const batchId = `ppb_${ulid()}`;
      this.state.postponeBatches[batchId] = { batchId, appliedAt: nowMs, moves: appliedMoves };
      if (appliedMoves.length > 0) {
        this.enqueueOutbox(
          opId,
          appliedMoves.map((mv) => ({
            kind: 'node',
            op: 'upsert',
            id: mv.nodeId,
            base_op_id: this.getLocalBaseOpId('node', mv.nodeId),
            data: pickAllowed('node', this.state.nodes[mv.nodeId]! as unknown as Record<string, unknown>),
          })),
          nowMs,
        );
      }
      return { batchId, appliedCount: appliedMoves.length, skippedNodeIds };
    });
  }

  public async undoPostpone(opId: string, batchId: string) {
    return this.runIdempotent(opId, 'postpone.undo', { batchId }, () => {
      const batch = this.state.postponeBatches[batchId];
      if (!batch) throw new Error(`Batch '${batchId}' not found`);
      let restoredCount = 0;
      const skippedNodeIds: string[] = [];
      const restoredIds: string[] = [];
      for (const mv of batch.moves) {
        const n = this.state.nodes[mv.nodeId];
        if (!n || n.deleted_at !== null || this.getLastReviewId(mv.nodeId) !== mv.lastReviewIdAtApply || n.postpone_until !== mv.newPostponeUntil) {
          skippedNodeIds.push(mv.nodeId);
          continue;
        }
        n.postpone_until = mv.oldPostponeUntil;
        restoredCount += 1;
        restoredIds.push(mv.nodeId);
      }
      if (restoredIds.length > 0) {
        this.enqueueOutbox(
          opId,
          restoredIds.map((nid) => ({
            kind: 'node',
            op: 'upsert',
            id: nid,
            base_op_id: this.getLocalBaseOpId('node', nid),
            data: pickAllowed('node', this.state.nodes[nid]! as unknown as Record<string, unknown>),
          })),
        );
      }
      return { batchId, restoredCount, skippedNodeIds };
    });
  }

  public async recordFocusChunk(
    opId: string,
    input: { sessionId: string; chunkIndex: number; trackId?: string | null; durationSec?: number },
    nowMs: number = Date.now(),
  ) {
    const dedup = `focus::${input.sessionId}::${input.chunkIndex}`;
    return this.runIdempotent(opId, 'focus.chunk', input, () => {
      if (Object.values(this.state.activityEvents).some((e) => e.source_command_id === dedup && e.event_type === 'focus_chunk')) {
        return { recorded: false, score: 0 };
      }
      const dayKey = computeStudyDayKey(nowMs, this.state.settings.studyTz, this.state.settings.cutoffHour);
      const score = this.state.settings.activityWeights.focus_chunk;
      const act: MobileActivityEventRow = {
        id: `act_${ulid()}`,
        source_command_id: dedup,
        event_type: 'focus_chunk',
        node_id: null,
        track_id: input.trackId ?? null,
        device_id: this.state.deviceId,
        created_at: nowMs,
        study_day_key: dayKey,
        study_tz: this.state.settings.studyTz,
        score,
        duration_sec: Math.max(60, Math.min(input.durationSec ?? 900, 3600)),
      };
      this.state.activityEvents[act.id] = act;
      this.enqueueOutbox(opId, [{ kind: 'activity_event', op: 'append', id: act.id, data: act as unknown as Record<string, unknown> }], nowMs);
      return { recorded: true, score };
    });
  }

  public async getHeatmap(options: { trackId?: string | null; days?: number; nowMs?: number } = {}): Promise<HeatmapSummary> {
    await this.init();
    const nowMs = options.nowMs ?? Date.now();
    const todayKey = computeStudyDayKey(nowMs, this.state.settings.studyTz, this.state.settings.cutoffHour);
    const events: RawActivityEvent[] = Object.values(this.state.activityEvents).sort(
      (a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id),
    );
    return buildHeatmapSummary({
      allEvents: events,
      todayKey,
      numDays: options.days ?? 365,
      filterTrackId: options.trackId ?? null,
      dailyTarget: this.state.settings.dailyStreakTarget,
    });
  }

  public async exportReadableBundle() {
    await this.init();
    return {
      exportedAt: Date.now(),
      settings: this.state.settings,
      tracks: await this.listTracks(),
      chapters: Object.values(this.state.chapters).filter((c) => c.deleted_at === null),
      documents: await this.listDocuments(),
      nodes: Object.values(this.state.nodes).filter((n) => n.deleted_at === null).map(({ rid: _r, ...rest }) => rest),
      links: Object.values(this.state.nodeLinks).filter((l) => l.deleted_at === null),
      reviewLogs: Object.values(this.state.reviewLogs),
      activityEvents: Object.values(this.state.activityEvents),
    };
  }

  public async exportMarkdownPreview() {
    const bundle = await this.exportReadableBundle();
    const files: Array<{ relPath: string; content: string }> = [
      {
        relPath: 'README.md',
        content: `# MemoFlow Android 可读导出\n\n- 学科数：${bundle.tracks.length}\n- 节点数：${bundle.nodes.length}\n- 复习数：${bundle.reviewLogs.length}\n`,
      },
      { relPath: 'memoflow-export.json', content: JSON.stringify(bundle, null, 2) },
    ];
    for (const n of bundle.nodes) {
      files.push({
        relPath: `nodes/${n.type}-${n.id.slice(-6)}.md`,
        content: `# ${n.title}\n\n${n.content_md}\n\n${n.answer_md ? `## 参考答案\n\n${n.answer_md}\n` : ''}`,
      });
    }
    return {
      exportedAt: bundle.exportedAt,
      stats: {
        tracks: bundle.tracks.length,
        chapters: bundle.chapters.length,
        documents: bundle.documents.length,
        nodes: bundle.nodes.length,
        reviewLogs: bundle.reviewLogs.length,
        filesCount: files.length,
      },
      files,
    };
  }

  public async getDiagnostics() {
    await this.init();
    const sync = await this.getSyncStatus();
    return {
      generatedAt: Date.now(),
      runtime: 'android-offline',
      engineVersion: MEMOFLOW_ENGINE_VERSION,
      protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
      syncProtocolVersion: MEMOFLOW_SYNC_PROTOCOL_VERSION,
      schemaVersion: MEMOFLOW_SCHEMA_VERSION,
      counts: {
        tracks: Object.values(this.state.tracks).filter((t) => t.deleted_at === null).length,
        chapters: Object.values(this.state.chapters).filter((c) => c.deleted_at === null).length,
        documents: Object.values(this.state.documents).filter((d) => d.deleted_at === null).length,
        nodes: Object.values(this.state.nodes).filter((n) => n.deleted_at === null).length,
        reviewLogs: Object.keys(this.state.reviewLogs).length,
        activityEvents: Object.keys(this.state.activityEvents).length,
      },
      sync: {
        enabled: sync.enabled,
        vaultEpoch: sync.vaultEpoch,
        pullCursor: sync.pullCursor,
        remoteHeadSeq: sync.remoteHeadSeq,
        pendingOutboxCount: sync.pendingOutboxCount,
        unresolvedConflictsCount: sync.unresolvedConflictsCount,
        missingLocalBlobsCount: sync.missingLocalBlobsCount,
        lastSuccessAt: sync.lastSuccessAt,
        lastErrorCode: sync.lastErrorCode,
      },
    };
  }

  // ==================== Phase 3 sync-v1 Full Client ====================

  public async getSyncStatus(): Promise<SyncStatusSnapshot> {
    await this.init();
    const cfg = this.state.syncConfig;
    const meta = this.state.syncRuntimeMeta;
    const liveDocShas = new Set(Object.values(this.state.documents).filter((d) => d.deleted_at === null).map((d) => d.blob_sha256));
    const liveCropShas = new Set(
      Object.values(this.state.readingAnchors)
        .filter((a) => a.deleted_at === null && a.crop_blob_sha256)
        .map((a) => a.crop_blob_sha256!),
    );
    const neededShas = new Set([...liveDocShas, ...liveCropShas]);

    let pendingUploadBlobsCount = 0;
    for (const c of Object.values(this.state.localBlobCache)) {
      if (
        c.local_present === 1 &&
        (c.remote_verified_at === null || c.remote_vault_id !== this.state.vaultId || c.remote_epoch !== this.state.vaultEpoch)
      ) {
        pendingUploadBlobsCount += 1;
      }
    }
    let missingLocalBlobsCount = 0;
    for (const sha of neededShas) {
      if ((this.state.localBlobCache[sha]?.local_present ?? 0) === 0) missingLocalBlobsCount += 1;
    }

    return {
      enabled: Boolean(cfg?.enabled && cfg.remoteUrl && cfg.token),
      remoteUrl: cfg?.remoteUrl || null,
      deviceId: this.state.deviceId,
      vaultId: this.state.vaultId,
      vaultEpoch: this.state.vaultEpoch,
      pullCursor: this.state.pullCursor,
      remoteHeadSeq: meta.remoteHeadSeq,
      pendingOutboxCount: this.state.syncOutbox.filter((o) => o.status === 'pending').length,
      blockedConflictCount: this.state.syncOutbox.filter((o) => o.status === 'blocked_conflict').length,
      unresolvedConflictsCount: Object.values(this.state.conflictBackups).filter((c) => c.resolved === 0).length,
      pendingUploadBlobsCount,
      missingLocalBlobsCount,
      lastSuccessAt: meta.lastSuccessAt,
      lastError: meta.lastError,
      lastErrorCode: meta.lastErrorCode,
      authInvalid: meta.authInvalid,
      epochMismatch: meta.epochMismatch,
      vaultMismatch: meta.vaultMismatch,
      syncing: this.syncing,
    };
  }

  public async updateSyncConfig(input: { remoteUrl?: string; token?: string; enabled?: boolean; resetVaultBinding?: boolean }) {
    await this.init();
    const prev: MobileSyncConfig = this.state.syncConfig ?? { enabled: false, remoteUrl: '', token: '' };
    const nextUrl =
      input.remoteUrl !== undefined
        ? input.remoteUrl.trim()
          ? new URL(input.remoteUrl.trim()).toString().replace(/\/+$/, '')
          : ''
        : prev.remoteUrl;
    const nextToken = input.token !== undefined ? input.token.trim() : prev.token;
    const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled;
    const urlChanged = Boolean(prev.remoteUrl && nextUrl && prev.remoteUrl !== nextUrl);
    this.state.syncConfig = { enabled: nextEnabled, remoteUrl: nextUrl, token: nextToken };
    if (urlChanged || input.resetVaultBinding) {
      for (const c of Object.values(this.state.localBlobCache)) {
        c.remote_verified_at = null;
        c.remote_vault_id = null;
        c.remote_epoch = null;
      }
      if (input.resetVaultBinding) {
        this.state.vaultId = null;
        this.state.vaultEpoch = null;
        this.state.pullCursor = 0;
        this.state.entityHeads = {};
      }
    }
    this.state.syncRuntimeMeta = {
      ...this.state.syncRuntimeMeta,
      authInvalid: false,
      vaultMismatch: false,
      epochMismatch: false,
      lastError: null,
      lastErrorCode: null,
    };
    await this.persist();
    return this.getSyncStatus();
  }

  private hasBusinessData(): boolean {
    return (
      Object.keys(this.state.tracks).length > 0 ||
      Object.keys(this.state.documents).length > 0 ||
      Object.keys(this.state.nodes).length > 0 ||
      Object.keys(this.state.reviewLogs).length > 0
    );
  }

  private prepareBaseline(): void {
    if (this.state.baselineCompleted) {
      this.state.outboxCaptureEnabled = true;
      return;
    }
    const code = this.state.baselineCode ?? `bsl_${ulid()}`;
    this.state.baselineCode = code;
    if (!this.hasBusinessData()) {
      this.state.baselineCompleted = true;
      this.state.outboxCaptureEnabled = true;
      return;
    }

    const muts: SyncMutation[] = [];
    for (const a of Object.values(this.state.algorithmConfigs)) {
      muts.push({ kind: 'algorithm_config', op: 'append', id: a.id, data: a as unknown as Record<string, unknown> });
    }
    for (const b of Object.values(this.state.blobs)) {
      muts.push({ kind: 'blob_meta', op: 'append', id: b.sha256, data: b as unknown as Record<string, unknown> });
    }
    for (const t of Object.values(this.state.tracks)) {
      muts.push({ kind: 'track', op: t.deleted_at !== null ? 'delete' : 'upsert', id: t.id, base_op_id: null, data: pickAllowed('track', t as unknown as Record<string, unknown>) });
    }
    for (const d of Object.values(this.state.documents)) {
      muts.push({ kind: 'document', op: d.deleted_at !== null ? 'delete' : 'upsert', id: d.id, base_op_id: null, data: pickAllowed('document', d as unknown as Record<string, unknown>) });
    }
    for (const c of Object.values(this.state.chapters)) {
      muts.push({ kind: 'chapter', op: c.deleted_at !== null ? 'delete' : 'upsert', id: c.id, base_op_id: null, data: pickAllowed('chapter', c as unknown as Record<string, unknown>) });
    }
    for (const a of Object.values(this.state.readingAnchors)) {
      muts.push({ kind: 'reading_anchor', op: a.deleted_at !== null ? 'delete' : 'upsert', id: a.id, base_op_id: null, data: pickAllowed('reading_anchor', a as unknown as Record<string, unknown>) });
    }
    for (const n of Object.values(this.state.nodes)) {
      muts.push({ kind: 'node', op: n.deleted_at !== null ? 'delete' : 'upsert', id: n.id, base_op_id: null, data: pickAllowed('node', n as unknown as Record<string, unknown>) });
    }
    for (const l of Object.values(this.state.nodeLinks)) {
      muts.push({ kind: 'node_link', op: l.deleted_at !== null ? 'delete' : 'upsert', id: l.id, base_op_id: null, data: pickAllowed('node_link', l as unknown as Record<string, unknown>) });
    }
    for (const r of Object.values(this.state.reviewLogs)) {
      muts.push({ kind: 'review_log', op: 'append', id: r.id, data: r as unknown as Record<string, unknown> });
    }
    for (const e of Object.values(this.state.activityEvents)) {
      muts.push({ kind: 'activity_event', op: 'append', id: e.id, data: e as unknown as Record<string, unknown> });
    }

    const now = Date.now();
    this.state.outboxCaptureEnabled = true;
    const chunk = 64;
    for (let i = 0; i < muts.length; i += chunk) {
      const opId = `baseline::${code}::${String(Math.floor(i / chunk)).padStart(4, '0')}`;
      this.enqueueOutbox(opId, muts.slice(i, i + chunk), now);
    }
    this.state.baselineCompleted = true;
  }

  private applyRemoteEditableToWorking(m: EditableSyncMutation, nowMs: number, affectedNodes: Set<string>): Record<string, unknown> {
    const d = m.data;
    const deletedAt = m.op === 'delete' ? Number(d.deleted_at ?? nowMs) : m.op === 'restore' ? null : ((d.deleted_at as number | null | undefined) ?? null);
    switch (m.kind) {
      case 'track': {
        const cur = this.state.tracks[m.id];
        const next: MobileTrackRow = {
          id: m.id,
          name: d.name !== undefined ? String(d.name) : cur?.name ?? '',
          slug: d.slug !== undefined ? String(d.slug) : cur?.slug ?? m.id,
          color: d.color !== undefined ? String(d.color) : cur?.color ?? '#1b7a43',
          description: d.description !== undefined ? String(d.description) : cur?.description ?? '',
          default_priority: d.default_priority !== undefined ? Number(d.default_priority) : cur?.default_priority ?? 75,
          fsrs_retention: d.fsrs_retention !== undefined ? (d.fsrs_retention === null ? null : Number(d.fsrs_retention)) : cur?.fsrs_retention ?? null,
          sort_order: d.sort_order !== undefined ? Number(d.sort_order) : cur?.sort_order ?? 0,
          deleted_at: deletedAt,
        };
        this.state.tracks[m.id] = next;
        return pickAllowed('track', next as unknown as Record<string, unknown>);
      }
      case 'chapter': {
        const cur = this.state.chapters[m.id];
        const next: MobileChapterRow = {
          id: m.id,
          track_id: d.track_id !== undefined ? String(d.track_id) : cur?.track_id ?? '',
          title: d.title !== undefined ? String(d.title) : cur?.title ?? '',
          parent_chapter_id: d.parent_chapter_id !== undefined ? (d.parent_chapter_id as string | null) : cur?.parent_chapter_id ?? null,
          sort_order: d.sort_order !== undefined ? Number(d.sort_order) : cur?.sort_order ?? 0,
          document_id: d.document_id !== undefined ? (d.document_id as string | null) : cur?.document_id ?? null,
          page_start: d.page_start !== undefined ? (d.page_start === null ? null : Number(d.page_start)) : cur?.page_start ?? null,
          page_end: d.page_end !== undefined ? (d.page_end === null ? null : Number(d.page_end)) : cur?.page_end ?? null,
          deleted_at: deletedAt,
        };
        this.state.chapters[m.id] = next;
        return pickAllowed('chapter', next as unknown as Record<string, unknown>);
      }
      case 'document': {
        const cur = this.state.documents[m.id];
        const next: MobileDocumentRow = {
          id: m.id,
          track_id: d.track_id !== undefined ? (d.track_id as string | null) : cur?.track_id ?? null,
          title: d.title !== undefined ? String(d.title) : cur?.title ?? '',
          file_ext: (d.file_ext ?? cur?.file_ext ?? 'pdf') as DocumentExt,
          blob_sha256: cur ? cur.blob_sha256 : String(d.blob_sha256),
          total_pages: d.total_pages !== undefined ? Math.max(1, Number(d.total_pages)) : cur?.total_pages ?? 1,
          outline_json: d.outline_json !== undefined ? (d.outline_json as string | null) : cur?.outline_json ?? null,
          deleted_at: deletedAt,
        };
        this.state.documents[m.id] = next;
        return pickAllowed('document', next as unknown as Record<string, unknown>);
      }
      case 'reading_anchor': {
        const cur = this.state.readingAnchors[m.id];
        const next: MobileReadingAnchorRow = {
          id: m.id,
          document_id: d.document_id !== undefined ? String(d.document_id) : cur?.document_id ?? '',
          page_number: d.page_number !== undefined ? (d.page_number === null ? null : Number(d.page_number)) : cur?.page_number ?? null,
          rect_json: d.rect_json !== undefined ? (d.rect_json as string | null) : cur?.rect_json ?? null,
          selected_text: d.selected_text !== undefined ? String(d.selected_text) : cur?.selected_text ?? '',
          surrounding_text: d.surrounding_text !== undefined ? String(d.surrounding_text) : cur?.surrounding_text ?? '',
          crop_blob_sha256: d.crop_blob_sha256 !== undefined ? (d.crop_blob_sha256 as string | null) : cur?.crop_blob_sha256 ?? null,
          user_question: d.user_question !== undefined ? String(d.user_question) : cur?.user_question ?? '',
          created_at: cur ? cur.created_at : Number(d.created_at ?? nowMs),
          deleted_at: deletedAt,
        };
        this.state.readingAnchors[m.id] = next;
        return pickAllowed('reading_anchor', next as unknown as Record<string, unknown>);
      }
      case 'node': {
        const cur = this.state.nodes[m.id];
        if (!cur) {
          const type = String(d.type) as NodeType;
          const createdAt = Number(d.created_at ?? nowMs);
          const status = String(d.status ?? (type === 'exercise' ? 'locked' : 'active')) as NodeStatus;
          const next: MobileNodeRow = {
            rid: this.state.nextRid++,
            id: m.id,
            type,
            track_id: String(d.track_id),
            chapter_id: (d.chapter_id as string | null | undefined) ?? null,
            parent_id: (d.parent_id as string | null | undefined) ?? null,
            document_id: (d.document_id as string | null | undefined) ?? null,
            origin_anchor_id: (d.origin_anchor_id as string | null | undefined) ?? null,
            title: String(d.title ?? ''),
            content_md: String(d.content_md ?? ''),
            answer_md: String(d.answer_md ?? ''),
            card_subtype: (d.card_subtype as CardSubtype | null | undefined) ?? null,
            source_url: (d.source_url as string | null | undefined) ?? null,
            source_code_ref: (d.source_code_ref as string | null | undefined) ?? null,
            tags_json: String(d.tags_json ?? '[]'),
            priority: Number(d.priority ?? 75),
            priority_boost: Number(d.priority_boost ?? 0),
            boost_expires_at: d.boost_expires_at !== undefined && d.boost_expires_at !== null ? Number(d.boost_expires_at) : null,
            status,
            a_factor: Number(d.a_factor ?? 1.6),
            interval_days: 1,
            due_at: status === 'active' ? createdAt : null,
            postpone_until: d.postpone_until !== undefined && d.postpone_until !== null ? Number(d.postpone_until) : null,
            fsrs_json: (type === 'item' || type === 'exercise') && status === 'active' ? JSON.stringify(createInitialFsrsCard(createdAt)) : null,
            reps: 0,
            lapses: 0,
            is_leech: 0,
            ai_audit_note: String(d.ai_audit_note ?? ''),
            created_at: createdAt,
            deleted_at: deletedAt,
          };
          this.state.nodes[m.id] = next;
        } else {
          Object.assign(cur, {
            track_id: d.track_id !== undefined ? String(d.track_id) : cur.track_id,
            chapter_id: d.chapter_id !== undefined ? (d.chapter_id as string | null) : cur.chapter_id,
            parent_id: d.parent_id !== undefined ? (d.parent_id as string | null) : cur.parent_id,
            document_id: d.document_id !== undefined ? (d.document_id as string | null) : cur.document_id,
            origin_anchor_id: d.origin_anchor_id !== undefined ? (d.origin_anchor_id as string | null) : cur.origin_anchor_id,
            title: d.title !== undefined ? String(d.title) : cur.title,
            content_md: d.content_md !== undefined ? String(d.content_md) : cur.content_md,
            answer_md: d.answer_md !== undefined ? String(d.answer_md) : cur.answer_md,
            card_subtype: d.card_subtype !== undefined ? (d.card_subtype as CardSubtype | null) : cur.card_subtype,
            source_url: d.source_url !== undefined ? (d.source_url as string | null) : cur.source_url,
            source_code_ref: d.source_code_ref !== undefined ? (d.source_code_ref as string | null) : cur.source_code_ref,
            tags_json: d.tags_json !== undefined ? String(d.tags_json) : cur.tags_json,
            priority: d.priority !== undefined ? Number(d.priority) : cur.priority,
            priority_boost: d.priority_boost !== undefined ? Number(d.priority_boost) : cur.priority_boost,
            boost_expires_at: d.boost_expires_at !== undefined ? (d.boost_expires_at === null ? null : Number(d.boost_expires_at)) : cur.boost_expires_at,
            status: d.status !== undefined ? (String(d.status) as NodeStatus) : cur.status,
            a_factor: d.a_factor !== undefined ? Number(d.a_factor) : cur.a_factor,
            postpone_until: d.postpone_until !== undefined ? (d.postpone_until === null ? null : Number(d.postpone_until)) : cur.postpone_until,
            ai_audit_note: d.ai_audit_note !== undefined ? String(d.ai_audit_note) : cur.ai_audit_note,
            deleted_at: deletedAt,
          });
        }
        affectedNodes.add(m.id);
        return pickAllowed('node', this.state.nodes[m.id]! as unknown as Record<string, unknown>);
      }
      case 'node_link': {
        const cur = this.state.nodeLinks[m.id];
        const next: MobileNodeLinkRow = {
          id: m.id,
          from_node_id: d.from_node_id !== undefined ? String(d.from_node_id) : cur?.from_node_id ?? '',
          to_node_id: d.to_node_id !== undefined ? String(d.to_node_id) : cur?.to_node_id ?? '',
          relation: (d.relation ?? cur?.relation ?? 'related') as LinkRelation,
          note: d.note !== undefined ? String(d.note) : cur?.note ?? '',
          deleted_at: deletedAt,
        };
        this.state.nodeLinks[m.id] = next;
        if (next.relation === 'prerequisite') affectedNodes.add(next.to_node_id);
        return pickAllowed('node_link', next as unknown as Record<string, unknown>);
      }
      case 'app_setting': {
        const key = String(d.key ?? m.id);
        const val = JSON.parse(String(d.value_json));
        if (key === 'study_tz') this.state.settings.studyTz = val;
        else if (key === 'cutoff_hour') this.state.settings.cutoffHour = val;
        else if (key === 'daily_budget') this.state.settings.dailyBudget = val;
        else if (key === 'daily_streak_target') this.state.settings.dailyStreakTarget = val;
        else if (key === 'activity_weights') this.state.settings.activityWeights = { ...this.state.settings.activityWeights, ...val };
        return { key, value_json: String(d.value_json) };
      }
    }
  }

  private applyPullEntries(entries: ReadonlyArray<SyncPullEntry>, nextCursor: number, nowMs: number): void {
    const pendingKeys = new Set<string>();
    for (const o of this.state.syncOutbox) {
      if (o.status !== 'pending') continue;
      for (const m of o.envelope.mutations) {
        if (m.op !== 'append') pendingKeys.add(this.headKey(m.kind, m.id));
      }
    }
    const affectedNodes = new Set<string>();

    for (const entry of entries) {
      const env = entry.envelope;
      const alreadyLocal =
        Boolean(this.state.commandReceipts[env.op_id]) ||
        this.state.syncOutbox.some((o) => o.op_id === env.op_id && o.status === 'acked');

      for (const m of env.mutations) {
        if (m.op === 'append') {
          if (m.kind === 'blob_meta') {
            const sha = String(m.data.sha256 ?? m.id);
            if (!this.state.blobs[sha]) {
              this.state.blobs[sha] = { sha256: sha, size_bytes: Number(m.data.size_bytes), mime_type: String(m.data.mime_type) };
            }
            if (!this.state.localBlobCache[sha]) {
              this.state.localBlobCache[sha] = {
                sha256: sha,
                local_present: 0,
                remote_verified_at: null,
                remote_vault_id: null,
                remote_epoch: null,
                last_accessed_at: null,
              };
            }
          } else if (m.kind === 'algorithm_config') {
            if (!this.state.algorithmConfigs[m.id]) {
              this.state.algorithmConfigs[m.id] = {
                id: m.id,
                library_version: String(m.data.library_version),
                params_json: String(m.data.params_json),
              };
            }
          } else if (m.kind === 'review_log') {
            if (!this.state.reviewLogs[m.id]) {
              this.state.reviewLogs[m.id] = {
                id: m.id,
                node_id: String(m.data.node_id),
                device_id: String(m.data.device_id),
                reviewed_at: Number(m.data.reviewed_at),
                study_day_key: String(m.data.study_day_key),
                study_tz: String(m.data.study_tz),
                action: String(m.data.action),
                rating: m.data.rating !== undefined && m.data.rating !== null ? Number(m.data.rating) : null,
                elapsed_ms: Number(m.data.elapsed_ms ?? 0),
                algorithm_config_id: (m.data.algorithm_config_id as string | null | undefined) ?? null,
                inputs_json: String(m.data.inputs_json ?? '{}'),
              };
            }
            affectedNodes.add(String(m.data.node_id));
          } else if (m.kind === 'activity_event') {
            const dupCmd = Object.values(this.state.activityEvents).some(
              (a) => a.source_command_id === String(m.data.source_command_id) && a.event_type === String(m.data.event_type),
            );
            if (!this.state.activityEvents[m.id] && !dupCmd) {
              this.state.activityEvents[m.id] = {
                id: m.id,
                source_command_id: String(m.data.source_command_id),
                event_type: String(m.data.event_type) as ActivityEventType,
                node_id: (m.data.node_id as string | null | undefined) ?? null,
                track_id: (m.data.track_id as string | null | undefined) ?? null,
                device_id: String(m.data.device_id),
                created_at: Number(m.data.created_at),
                study_day_key: String(m.data.study_day_key),
                study_tz: String(m.data.study_tz),
                score: Number(m.data.score),
                duration_sec: Number(m.data.duration_sec ?? 0),
              };
            }
          }
          continue;
        }

        const k = this.headKey(m.kind, m.id);
        const hasPendingDraft = !alreadyLocal && pendingKeys.has(k);
        if (alreadyLocal || hasPendingDraft) {
          const prevSnap = this.state.entityHeads[k]?.snapshot ?? {};
          this.state.entityHeads[k] = {
            head_op_id: env.op_id,
            snapshot: {
              ...prevSnap,
              ...m.data,
              deleted_at: m.op === 'delete' ? Number(m.data.deleted_at ?? entry.appliedAt) : m.op === 'restore' ? null : (m.data.deleted_at ?? null),
            },
          };
        } else {
          const snap = this.applyRemoteEditableToWorking(m, entry.appliedAt || nowMs, affectedNodes);
          this.state.entityHeads[k] = { head_op_id: env.op_id, snapshot: snap };
        }
      }

      // Remove acked outbox entry once reflected in entityHeads
      this.state.syncOutbox = this.state.syncOutbox.filter((o) => !(o.op_id === env.op_id && o.status === 'acked'));
      if (!alreadyLocal) {
        this.state.commandReceipts[env.op_id] = {
          requestHash: `pull:${entry.serverSeq}`,
          resultJson: JSON.stringify({ syncedFromServerSeq: entry.serverSeq }),
        };
      }
    }

    for (const nid of affectedNodes) this.replayNodeProjection(nid, nowMs);
    this.state.pullCursor = nextCursor;
  }

  public async runSync(options: { pullLimit?: number; allowMergeExistingVault?: boolean; skipBlobUpload?: boolean; skipBlobDownload?: boolean } = {}) {
    await this.init();
    if (this.inFlightSync) return this.inFlightSync;
    this.syncing = true;
    const p = this.executeSyncRound(options).finally(() => {
      this.syncing = false;
      this.inFlightSync = null;
    });
    this.inFlightSync = p;
    return p;
  }

  private async executeSyncRound(options: { pullLimit?: number; allowMergeExistingVault?: boolean; skipBlobUpload?: boolean; skipBlobDownload?: boolean }) {
    const cfg = this.state.syncConfig;
    if (!cfg || !cfg.enabled || !cfg.remoteUrl || !cfg.token) {
      return {
        ok: false,
        pushedApplied: 0,
        pushedConflicts: 0,
        pulledEntries: 0,
        uploadedBlobs: 0,
        downloadedBlobs: 0,
        blobErrors: [] as Array<{ sha256: string; reason: string }>,
        errorCode: 'SYNC_NOT_CONFIGURED',
        error: 'Sync is not configured',
        status: await this.getSyncStatus(),
      };
    }

    const authHeaders = (extra?: Record<string, string>) => ({
      Authorization: `Bearer ${cfg.token}`,
      ...(extra ?? {}),
    });

    let pushedApplied = 0;
    let pushedConflicts = 0;
    let pulledEntries = 0;
    let uploadedBlobs = 0;
    let downloadedBlobs = 0;
    const blobErrors: Array<{ sha256: string; reason: string }> = [];

    try {
      const hsResp = await this.fetchFn(`${cfg.remoteUrl}/api/sync/handshake`, { method: 'GET', headers: authHeaders() });
      if (hsResp.status === 401 || hsResp.status === 403) {
        this.state.syncRuntimeMeta = { ...this.state.syncRuntimeMeta, authInvalid: true, lastErrorCode: 'AUTH_INVALID', lastError: `HTTP ${hsResp.status}` };
        await this.persist();
        return { ok: false, pushedApplied, pushedConflicts, pulledEntries, uploadedBlobs, downloadedBlobs, blobErrors, errorCode: 'AUTH_INVALID', error: `HTTP ${hsResp.status}`, status: await this.getSyncStatus() };
      }
      if (!hsResp.ok) throw new Error(`Handshake HTTP ${hsResp.status}`);
      const hs = (await hsResp.json()) as SyncHandshakeResponse;
      this.state.syncRuntimeMeta.remoteHeadSeq = hs.headSeq;
      this.state.syncRuntimeMeta.authInvalid = false;

      if (!this.state.vaultId) {
        if (this.hasBusinessData() && hs.headSeq > 0 && !options.allowMergeExistingVault) {
          this.state.syncRuntimeMeta.vaultMismatch = true;
          this.state.syncRuntimeMeta.lastErrorCode = 'VAULT_MISMATCH_CONFIRM_REQUIRED';
          this.state.syncRuntimeMeta.lastError = 'Local library has data while remote vault is non-empty';
          await this.persist();
          return { ok: false, pushedApplied, pushedConflicts, pulledEntries, uploadedBlobs, downloadedBlobs, blobErrors, errorCode: 'VAULT_MISMATCH_CONFIRM_REQUIRED', error: this.state.syncRuntimeMeta.lastError, status: await this.getSyncStatus() };
        }
        this.state.vaultId = hs.vaultId;
        this.state.vaultEpoch = hs.vaultEpoch;
      } else if (this.state.vaultId !== hs.vaultId) {
        this.state.syncRuntimeMeta.vaultMismatch = true;
        this.state.syncRuntimeMeta.lastErrorCode = 'VAULT_MISMATCH';
        this.state.syncRuntimeMeta.lastError = 'Remote vault ID mismatch';
        await this.persist();
        return { ok: false, pushedApplied, pushedConflicts, pulledEntries, uploadedBlobs, downloadedBlobs, blobErrors, errorCode: 'VAULT_MISMATCH', error: 'Remote vault ID mismatch', status: await this.getSyncStatus() };
      } else if (this.state.vaultEpoch !== hs.vaultEpoch) {
        for (const c of Object.values(this.state.localBlobCache)) {
          c.remote_verified_at = null;
          c.remote_vault_id = null;
          c.remote_epoch = null;
        }
        this.state.syncRuntimeMeta.epochMismatch = true;
        this.state.syncRuntimeMeta.lastErrorCode = 'EPOCH_MISMATCH';
        this.state.syncRuntimeMeta.lastError = `Server epoch changed (${this.state.vaultEpoch} -> ${hs.vaultEpoch})`;
        await this.persist();
        return { ok: false, pushedApplied, pushedConflicts, pulledEntries, uploadedBlobs, downloadedBlobs, blobErrors, errorCode: 'EPOCH_MISMATCH', error: this.state.syncRuntimeMeta.lastError, status: await this.getSyncStatus() };
      }

      this.prepareBaseline();

      // Upload local blobs
      if (!options.skipBlobUpload) {
        for (const c of Object.values(this.state.localBlobCache)) {
          if (c.local_present !== 1) continue;
          if (c.remote_verified_at !== null && c.remote_vault_id === hs.vaultId && c.remote_epoch === hs.vaultEpoch) continue;
          const bytes = await this.persistence.getBlob(c.sha256);
          if (!bytes) continue;
          const head = await this.fetchFn(`${cfg.remoteUrl}/api/blobs/${c.sha256}`, { method: 'HEAD', headers: authHeaders() });
          if (head.ok) {
            c.remote_verified_at = Date.now();
            c.remote_vault_id = hs.vaultId;
            c.remote_epoch = hs.vaultEpoch;
            continue;
          }
          const bodyBytes = new Uint8Array(bytes.byteLength);
          bodyBytes.set(bytes);
          const put = await this.fetchFn(`${cfg.remoteUrl}/api/blobs/${c.sha256}`, {
            method: 'PUT',
            headers: authHeaders({
              'Content-Type': 'application/octet-stream',
              'X-MemoFlow-Mime': this.state.blobs[c.sha256]?.mime_type ?? 'application/octet-stream',
            }),
            body: bodyBytes,
          });
          if (put.ok) {
            c.remote_verified_at = Date.now();
            c.remote_vault_id = hs.vaultId;
            c.remote_epoch = hs.vaultEpoch;
            uploadedBlobs += 1;
          } else {
            blobErrors.push({ sha256: c.sha256, reason: `HTTP_${put.status}` });
          }
        }
      }

      // Push pending outbox (dependency-safe batching, NEVER advances pullCursor!)
      for (;;) {
        const pending = this.state.syncOutbox.filter((o) => o.status === 'pending').slice(0, Math.min(hs.maxPushBatch, 25));
        if (pending.length === 0) break;
        const batchOpIds = new Set<string>();
        const batchEnvs: SyncEnvelope[] = [];
        for (const item of pending) {
          const deps = item.envelope.mutations.some((m) => m.op !== 'append' && m.base_op_id !== null && batchOpIds.has(m.base_op_id));
          if (batchEnvs.length > 0 && deps) break;
          batchEnvs.push(item.envelope);
          batchOpIds.add(item.op_id);
        }
        const pushResp = await this.fetchFn(`${cfg.remoteUrl}/api/sync/push`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ envelopes: batchEnvs, expectedEpoch: hs.vaultEpoch }),
        });
        if (!pushResp.ok) throw new Error(`Push HTTP ${pushResp.status}`);
        const pushData = (await pushResp.json()) as SyncPushResponse;
        let progressed = 0;
        for (const res of pushData.results) {
          const outItem = this.state.syncOutbox.find((o) => o.op_id === res.opId);
          if (res.status === 'applied') {
            if (outItem && outItem.status === 'pending') {
              outItem.status = 'acked';
              pushedApplied += 1;
              progressed += 1;
            }
          } else if (res.status === 'conflict') {
            const cid = res.conflictBackupId ?? `cfb_${ulid()}`;
            this.state.conflictBackups[cid] = {
              id: cid,
              entity_type: res.entityType,
              entity_id: res.entityId,
              op_id: res.opId,
              proposed_json: JSON.stringify(res.proposedSnapshot ?? null),
              current_json: JSON.stringify(res.currentSnapshot ?? null),
              reason: res.reason,
              created_at: Date.now(),
              resolved: 0,
            };
            if (res.currentHeadOpId && res.currentSnapshot && res.entityType in ALLOWED_SYNC_FIELDS) {
              this.state.entityHeads[this.headKey(res.entityType as EditableEntityKind, res.entityId)] = {
                head_op_id: res.currentHeadOpId,
                snapshot: res.currentSnapshot,
              };
            }
            if (outItem) {
              outItem.status = 'blocked_conflict';
              outItem.blocked_by_op_id = res.opId;
              const blockedChain = new Set<string>([res.opId]);
              for (const later of this.state.syncOutbox) {
                if (later.status !== 'pending' || later.local_order <= outItem.local_order) continue;
                if (later.envelope.mutations.some((m) => m.op !== 'append' && m.base_op_id !== null && blockedChain.has(m.base_op_id))) {
                  later.status = 'blocked_conflict';
                  later.blocked_by_op_id = res.opId;
                  blockedChain.add(later.op_id);
                }
              }
            }
            pushedConflicts += 1;
            progressed += 1;
          } else if (outItem) {
            outItem.status = 'blocked_conflict';
            outItem.blocked_by_op_id = res.opId;
            pushedConflicts += 1;
            progressed += 1;
          }
        }
        await this.persist();
        if (progressed === 0) break;
      }

      // Pull with pinned until_seq
      const limit = Math.max(1, Math.min(options.pullLimit ?? SYNC_LIMITS.DEFAULT_PULL_LIMIT, hs.maxPullLimit));
      let cursor = this.state.pullCursor;
      let pinnedUntil: number | null = null;
      for (;;) {
        const qs = new URLSearchParams({
          since_seq: String(cursor),
          limit: String(limit),
          expected_epoch: String(hs.vaultEpoch),
        });
        if (pinnedUntil !== null) qs.set('until_seq', String(pinnedUntil));
        const pr = await this.fetchFn(`${cfg.remoteUrl}/api/sync/pull?${qs.toString()}`, { method: 'GET', headers: authHeaders() });
        if (!pr.ok) throw new Error(`Pull HTTP ${pr.status}`);
        const page = (await pr.json()) as SyncPullResponse;
        if (pinnedUntil === null) pinnedUntil = page.untilSeq;
        this.applyPullEntries(page.entries, page.nextCursor, Date.now());
        pulledEntries += page.entries.length;
        cursor = page.nextCursor;
        await this.persist();
        if (!page.hasMore) {
          this.state.syncRuntimeMeta.remoteHeadSeq = Math.max(hs.headSeq, page.untilSeq);
          break;
        }
      }

      // Download missing blobs
      if (!options.skipBlobDownload) {
        const liveShas = new Set([
          ...Object.values(this.state.documents).filter((d) => d.deleted_at === null).map((d) => d.blob_sha256),
          ...Object.values(this.state.readingAnchors).filter((a) => a.deleted_at === null && a.crop_blob_sha256).map((a) => a.crop_blob_sha256!),
        ]);
        for (const sha of liveShas) {
          if ((this.state.localBlobCache[sha]?.local_present ?? 0) === 1) continue;
          const dl = await this.downloadBlobFromRemote(sha);
          if (dl.ok) downloadedBlobs += 1;
          else blobErrors.push({ sha256: sha, reason: dl.reason });
        }
      }

      this.state.syncRuntimeMeta = {
        ...this.state.syncRuntimeMeta,
        lastSuccessAt: Date.now(),
        lastError: blobErrors.length > 0 ? `${blobErrors.length} 个附件待传输或下载` : null,
        lastErrorCode: blobErrors.length > 0 ? 'BLOBS_PENDING' : null,
        authInvalid: false,
        epochMismatch: false,
        vaultMismatch: false,
      };
      await this.persist();
      return {
        ok: true,
        pushedApplied,
        pushedConflicts,
        pulledEntries,
        uploadedBlobs,
        downloadedBlobs,
        blobErrors,
        errorCode: null,
        error: null,
        status: await this.getSyncStatus(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.syncRuntimeMeta.lastError = msg;
      this.state.syncRuntimeMeta.lastErrorCode = 'NETWORK_OR_SYNC_ERROR';
      await this.persist();
      return {
        ok: false,
        pushedApplied,
        pushedConflicts,
        pulledEntries,
        uploadedBlobs,
        downloadedBlobs,
        blobErrors,
        errorCode: 'NETWORK_OR_SYNC_ERROR',
        error: msg,
        status: await this.getSyncStatus(),
      };
    }
  }

  public async downloadBlobFromRemote(sha256: string): Promise<{ ok: true; sizeBytes: number; resumedFromBytes: number } | { ok: false; reason: string }> {
    await this.init();
    const cfg = this.state.syncConfig;
    if (!cfg || !cfg.remoteUrl || !cfg.token) return { ok: false, reason: 'SYNC_NOT_CONFIGURED' };
    try {
      const resp = await this.fetchFn(`${cfg.remoteUrl}/api/blobs/${sha256}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${cfg.token}` },
      });
      if (resp.status === 404) return { ok: false, reason: 'REMOTE_BLOB_NOT_UPLOADED_YET' };
      if (!resp.ok) return { ok: false, reason: `HTTP_${resp.status}` };
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const actualSha = await sha256HexBytes(bytes);
      const expectedSize = this.state.blobs[sha256]?.size_bytes;
      if (actualSha !== sha256 || (expectedSize !== undefined && bytes.byteLength !== expectedSize)) {
        return { ok: false, reason: 'HASH_OR_SIZE_MISMATCH' };
      }
      await this.persistence.putBlob(sha256, bytes);
      const now = Date.now();
      this.state.localBlobCache[sha256] = {
        sha256,
        local_present: 1,
        remote_verified_at: now,
        remote_vault_id: this.state.vaultId,
        remote_epoch: this.state.vaultEpoch,
        last_accessed_at: now,
      };
      await this.persist();
      return { ok: true, sizeBytes: bytes.byteLength, resumedFromBytes: 0 };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  public async listConflicts(): Promise<SyncConflictBackupRecord[]> {
    await this.init();
    return Object.values(this.state.conflictBackups)
      .filter((c) => c.resolved === 0)
      .sort((a, b) => b.created_at - a.created_at);
  }

  public async resolveConflict(conflictId: string, choice: 'keep_remote' | 'keep_mine' | 'merged', mergedData?: Record<string, unknown>) {
    await this.init();
    const cf = this.state.conflictBackups[conflictId];
    if (!cf || cf.resolved !== 0) throw new Error(`Unresolved conflict '${conflictId}' not found`);
    const kind = cf.entity_type as EditableEntityKind;
    const entityId = cf.entity_id;
    const proposed = JSON.parse(cf.proposed_json) as Record<string, unknown> | null;
    const currentFromBackup = JSON.parse(cf.current_json) as Record<string, unknown> | null;
    const head = this.state.entityHeads[this.headKey(kind, entityId)];
    const latestHeadOpId = head?.head_op_id ?? null;
    const latestBaseline = head?.snapshot ?? currentFromBackup;

    this.state.syncOutbox = this.state.syncOutbox.filter((o) => o.op_id !== cf.op_id && o.blocked_by_op_id !== cf.op_id);
    const affected = new Set<string>();
    const now = Date.now();
    let newOpId: string | null = null;

    if (choice === 'keep_remote') {
      if (latestBaseline && kind in ALLOWED_SYNC_FIELDS) {
        const isDel = latestBaseline.deleted_at !== null && latestBaseline.deleted_at !== undefined;
        this.applyRemoteEditableToWorking(
          { kind, op: isDel ? 'delete' : 'upsert', id: entityId, base_op_id: latestHeadOpId, data: pickAllowed(kind, latestBaseline) },
          now,
          affected,
        );
      }
    } else {
      const targetFields = pickAllowed(kind, { ...(latestBaseline ?? {}), ...(proposed ?? {}), ...(mergedData ?? {}), deleted_at: null });
      const wasDel = latestBaseline !== null && latestBaseline.deleted_at !== null && latestBaseline.deleted_at !== undefined;
      newOpId = `res_${ulid()}`;
      const mut: EditableSyncMutation = {
        kind,
        op: wasDel ? 'restore' : 'upsert',
        id: entityId,
        base_op_id: latestHeadOpId,
        data: targetFields,
      };
      const snap = this.applyRemoteEditableToWorking(mut, now, affected);
      this.enqueueOutbox(newOpId, [{ ...mut, data: snap }], now);
    }

    for (const nid of affected) this.replayNodeProjection(nid, now);
    cf.resolved = 1;
    await this.persist();
    return { conflictId, resolved: true as const, newOpId };
  }

  public async recoverFromEpochChange() {
    await this.init();
    const cfg = this.state.syncConfig;
    if (!cfg || !cfg.remoteUrl || !cfg.token) throw new Error('Sync is not configured');
    const hsResp = await this.fetchFn(`${cfg.remoteUrl}/api/sync/handshake`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!hsResp.ok) throw new Error(`Handshake HTTP ${hsResp.status}`);
    const hs = (await hsResp.json()) as SyncHandshakeResponse;
    const previousEpoch = this.state.vaultEpoch;
    const preReviews = Object.values(this.state.reviewLogs);
    const preActs = Object.values(this.state.activityEvents);

    this.state.vaultId = hs.vaultId;
    this.state.vaultEpoch = hs.vaultEpoch;
    this.state.pullCursor = 0;
    this.state.entityHeads = {};
    this.state.syncOutbox = [];
    this.state.syncRuntimeMeta.epochMismatch = false;
    await this.persist();
    await this.runSync();

    // Rescue any local review/activity missing after server rollback
    const rescueMuts: SyncMutation[] = [];
    for (const r of preReviews) {
      if (!this.state.reviewLogs[r.id]) {
        this.state.reviewLogs[r.id] = r;
        rescueMuts.push({ kind: 'review_log', op: 'append', id: r.id, data: r as unknown as Record<string, unknown> });
      }
    }
    for (const a of preActs) {
      if (!this.state.activityEvents[a.id]) {
        this.state.activityEvents[a.id] = a;
        rescueMuts.push({ kind: 'activity_event', op: 'append', id: a.id, data: a as unknown as Record<string, unknown> });
      }
    }
    if (rescueMuts.length > 0) {
      this.enqueueOutbox(`rescue::ep${hs.vaultEpoch}::${ulid()}`, rescueMuts);
      await this.persist();
      await this.runSync();
    }
    return {
      ok: true as const,
      localBackupDir: 'IndexedDB-pre-recovery',
      previousEpoch,
      newEpoch: hs.vaultEpoch,
      rescuedAppendEvents: rescueMuts.length,
      rescuedNewEntities: 0,
      recordedConflicts: 0,
      status: await this.getSyncStatus(),
    };
  }

  public async pruneLocalBlobCache(options: { pruneAllVerified?: boolean } = {}) {
    await this.init();
    const protectedShas = new Set<string>();
    for (const o of this.state.syncOutbox) {
      if (o.status === 'acked') continue;
      for (const m of o.envelope.mutations) {
        if (m.kind === 'blob_meta') protectedShas.add(m.id);
        if (m.kind === 'document' && typeof m.data.blob_sha256 === 'string') protectedShas.add(m.data.blob_sha256);
      }
    }
    let prunedCount = 0;
    let freedBytes = 0;
    let skippedUnverifiedCount = 0;
    let skippedProtectedCount = 0;
    let remainingCachedBytes = 0;
    for (const c of Object.values(this.state.localBlobCache)) {
      if (c.local_present !== 1) continue;
      const size = this.state.blobs[c.sha256]?.size_bytes ?? 0;
      const verified = c.remote_verified_at !== null && c.remote_vault_id === this.state.vaultId && c.remote_epoch === this.state.vaultEpoch;
      if (!verified) {
        skippedUnverifiedCount += 1;
        remainingCachedBytes += size;
        continue;
      }
      if (protectedShas.has(c.sha256)) {
        skippedProtectedCount += 1;
        remainingCachedBytes += size;
        continue;
      }
      if (options.pruneAllVerified) {
        await this.persistence.deleteBlob(c.sha256);
        c.local_present = 0;
        prunedCount += 1;
        freedBytes += size;
      } else {
        remainingCachedBytes += size;
      }
    }
    await this.persist();
    return { prunedCount, freedBytes, skippedUnverifiedCount, skippedProtectedCount, remainingCachedBytes };
  }
}
