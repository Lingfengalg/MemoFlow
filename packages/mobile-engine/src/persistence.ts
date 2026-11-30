import type {
  ActivityEventType,
  CardSubtype,
  DailyBudgetConfig,
  DocumentExt,
  LinkRelation,
  NodeStatus,
  NodeType,
  PostponePlanPreview,
  SyncConflictBackupRecord,
  SyncEnvelope,
} from '@memoflow/core';

export interface MobileAppSettings {
  studyTz: string;
  cutoffHour: number;
  dailyBudget: DailyBudgetConfig;
  dailyStreakTarget: number;
  activityWeights: Record<ActivityEventType, number>;
}

export interface MobileTrackRow {
  id: string;
  name: string;
  slug: string;
  color: string;
  description: string;
  default_priority: number;
  fsrs_retention: number | null;
  sort_order: number;
  deleted_at: number | null;
}

export interface MobileChapterRow {
  id: string;
  track_id: string;
  title: string;
  parent_chapter_id: string | null;
  sort_order: number;
  document_id: string | null;
  page_start: number | null;
  page_end: number | null;
  deleted_at: number | null;
}

export interface MobileBlobMeta {
  sha256: string;
  size_bytes: number;
  mime_type: string;
}

export interface MobileBlobCacheEntry {
  sha256: string;
  local_present: number;
  remote_verified_at: number | null;
  remote_vault_id: string | null;
  remote_epoch: number | null;
  last_accessed_at: number | null;
}

export interface MobileDocumentRow {
  id: string;
  track_id: string | null;
  title: string;
  file_ext: DocumentExt;
  blob_sha256: string;
  total_pages: number;
  outline_json: string | null;
  deleted_at: number | null;
}

export interface MobileReadingAnchorRow {
  id: string;
  document_id: string;
  page_number: number | null;
  rect_json: string | null;
  selected_text: string;
  surrounding_text: string;
  crop_blob_sha256: string | null;
  user_question: string;
  created_at: number;
  deleted_at: number | null;
}

export interface MobileNodeRow {
  rid: number;
  id: string;
  type: NodeType;
  track_id: string;
  chapter_id: string | null;
  parent_id: string | null;
  document_id: string | null;
  origin_anchor_id: string | null;
  title: string;
  content_md: string;
  answer_md: string;
  card_subtype: CardSubtype | null;
  source_url: string | null;
  source_code_ref: string | null;
  tags_json: string;
  priority: number;
  priority_boost: number;
  boost_expires_at: number | null;
  status: NodeStatus;
  a_factor: number;
  interval_days: number;
  due_at: number | null;
  postpone_until: number | null;
  fsrs_json: string | null;
  reps: number;
  lapses: number;
  is_leech: number;
  ai_audit_note: string;
  created_at: number;
  deleted_at: number | null;
}

export interface MobileNodeLinkRow {
  id: string;
  from_node_id: string;
  to_node_id: string;
  relation: LinkRelation;
  note: string;
  deleted_at: number | null;
}

export interface MobileAlgorithmConfigRow {
  id: string;
  library_version: string;
  params_json: string;
}

export interface MobileReviewLogRow {
  id: string;
  node_id: string;
  device_id: string;
  reviewed_at: number;
  study_day_key: string;
  study_tz: string;
  action: string;
  rating: number | null;
  elapsed_ms: number;
  algorithm_config_id: string | null;
  inputs_json: string;
}

export interface MobileActivityEventRow {
  id: string;
  source_command_id: string;
  event_type: ActivityEventType;
  node_id: string | null;
  track_id: string | null;
  device_id: string;
  created_at: number;
  study_day_key: string;
  study_tz: string;
  score: number;
  duration_sec: number;
}

export interface MobileOutboxEntry {
  local_order: number;
  op_id: string;
  envelope: SyncEnvelope;
  status: 'pending' | 'acked' | 'blocked_conflict';
  blocked_by_op_id: string | null;
  created_at: number;
}

export interface MobileEntityHead {
  head_op_id: string;
  snapshot: Record<string, unknown>;
}

export interface MobileSyncConfig {
  enabled: boolean;
  remoteUrl: string;
  token: string;
}

export interface MobileSyncRuntimeMeta {
  lastSuccessAt: number | null;
  lastError: string | null;
  lastErrorCode: string | null;
  authInvalid: boolean;
  epochMismatch: boolean;
  vaultMismatch: boolean;
  remoteHeadSeq: number | null;
}

export interface MobilePostponePreviewStored {
  previewId: string;
  preview: PostponePlanPreview;
  guards: Record<string, { lastReviewId: string | null; oldPostponeUntil: number | null }>;
}

export interface MobilePostponeBatchRecord {
  batchId: string;
  appliedAt: number;
  moves: Array<{
    nodeId: string;
    oldPostponeUntil: number | null;
    newPostponeUntil: number;
    lastReviewIdAtApply: string | null;
  }>;
}

export interface MobileDbState {
  stateVersion: 1;
  deviceId: string;
  nextRid: number;
  nextOutboxOrder: number;
  settings: MobileAppSettings;
  tracks: Record<string, MobileTrackRow>;
  chapters: Record<string, MobileChapterRow>;
  blobs: Record<string, MobileBlobMeta>;
  localBlobCache: Record<string, MobileBlobCacheEntry>;
  documents: Record<string, MobileDocumentRow>;
  localReader: Record<string, number>;
  readingAnchors: Record<string, MobileReadingAnchorRow>;
  activeAnchorId: string | null;
  nodes: Record<string, MobileNodeRow>;
  nodeLinks: Record<string, MobileNodeLinkRow>;
  algorithmConfigs: Record<string, MobileAlgorithmConfigRow>;
  reviewLogs: Record<string, MobileReviewLogRow>;
  activityEvents: Record<string, MobileActivityEventRow>;
  commandReceipts: Record<string, { requestHash: string; resultJson: string }>;
  extraBudgetByDay: Record<string, Partial<DailyBudgetConfig>>;
  postponePreviewLatest: MobilePostponePreviewStored | null;
  postponeBatches: Record<string, MobilePostponeBatchRecord>;
  // Phase 3 Sync state
  vaultId: string | null;
  vaultEpoch: number | null;
  pullCursor: number;
  outboxCaptureEnabled: boolean;
  baselineCode: string | null;
  baselineCompleted: boolean;
  syncConfig: MobileSyncConfig | null;
  syncRuntimeMeta: MobileSyncRuntimeMeta;
  syncOutbox: MobileOutboxEntry[];
  entityHeads: Record<string, MobileEntityHead>;
  conflictBackups: Record<string, SyncConflictBackupRecord>;
}

export interface MobilePersistenceAdapter {
  loadState(): Promise<MobileDbState | null>;
  saveState(state: MobileDbState): Promise<void>;
  getBlob(sha256: string): Promise<Uint8Array | null>;
  putBlob(sha256: string, bytes: Uint8Array): Promise<void>;
  hasBlob(sha256: string): Promise<boolean>;
  deleteBlob(sha256: string): Promise<void>;
}

/**
 * In-memory persistence adapter for deterministic Node.js 3-way sync E2E tests.
 */
export class MemoryPersistenceAdapter implements MobilePersistenceAdapter {
  private snapshot: string | null = null;
  private readonly blobs = new Map<string, Uint8Array>();

  public async loadState(): Promise<MobileDbState | null> {
    return this.snapshot ? (JSON.parse(this.snapshot) as MobileDbState) : null;
  }

  public async saveState(state: MobileDbState): Promise<void> {
    this.snapshot = JSON.stringify(state);
  }

  public async getBlob(sha256: string): Promise<Uint8Array | null> {
    const b = this.blobs.get(sha256);
    return b ? new Uint8Array(b) : null;
  }

  public async putBlob(sha256: string, bytes: Uint8Array): Promise<void> {
    this.blobs.set(sha256, new Uint8Array(bytes));
  }

  public async hasBlob(sha256: string): Promise<boolean> {
    return this.blobs.has(sha256);
  }

  public async deleteBlob(sha256: string): Promise<void> {
    this.blobs.delete(sha256);
  }
}

/**
 * Native IndexedDB persistence adapter for Android Capacitor WebView & mobile browsers.
 * Stores structured library state in `kv` and raw binary PDFs / PNG crops in `blobs`.
 */
export class IndexedDbPersistenceAdapter implements MobilePersistenceAdapter {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName: string = 'memoflow_android_v1') {}

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolveDb, rejectDb) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv');
        }
        if (!db.objectStoreNames.contains('blobs')) {
          db.createObjectStore('blobs');
        }
      };
      req.onsuccess = () => resolveDb(req.result);
      req.onerror = () => rejectDb(req.error ?? new Error('Failed to open IndexedDB'));
    });
    return this.dbPromise;
  }

  public async loadState(): Promise<MobileDbState | null> {
    const db = await this.openDb();
    return new Promise((resolveVal, rejectErr) => {
      const tx = db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get('state');
      req.onsuccess = () => resolveVal((req.result as MobileDbState | undefined) ?? null);
      req.onerror = () => rejectErr(req.error ?? new Error('IndexedDB loadState failed'));
    });
  }

  public async saveState(state: MobileDbState): Promise<void> {
    const db = await this.openDb();
    return new Promise((resolveDone, rejectErr) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(state, 'state');
      tx.oncomplete = () => resolveDone();
      tx.onerror = () => rejectErr(tx.error ?? new Error('IndexedDB saveState failed'));
    });
  }

  public async getBlob(sha256: string): Promise<Uint8Array | null> {
    const db = await this.openDb();
    return new Promise((resolveVal, rejectErr) => {
      const tx = db.transaction('blobs', 'readonly');
      const req = tx.objectStore('blobs').get(sha256);
      req.onsuccess = () => {
        const res = req.result as Uint8Array | ArrayBuffer | undefined;
        if (!res) return resolveVal(null);
        resolveVal(res instanceof Uint8Array ? res : new Uint8Array(res));
      };
      req.onerror = () => rejectErr(req.error ?? new Error('IndexedDB getBlob failed'));
    });
  }

  public async putBlob(sha256: string, bytes: Uint8Array): Promise<void> {
    const db = await this.openDb();
    return new Promise((resolveDone, rejectErr) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put(new Uint8Array(bytes), sha256);
      tx.oncomplete = () => resolveDone();
      tx.onerror = () => rejectErr(tx.error ?? new Error('IndexedDB putBlob failed'));
    });
  }

  public async hasBlob(sha256: string): Promise<boolean> {
    const db = await this.openDb();
    return new Promise((resolveVal, rejectErr) => {
      const tx = db.transaction('blobs', 'readonly');
      const req = tx.objectStore('blobs').count(sha256);
      req.onsuccess = () => resolveVal(Number(req.result) > 0);
      req.onerror = () => rejectErr(req.error ?? new Error('IndexedDB hasBlob failed'));
    });
  }

  public async deleteBlob(sha256: string): Promise<void> {
    const db = await this.openDb();
    return new Promise((resolveDone, rejectErr) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').delete(sha256);
      tx.oncomplete = () => resolveDone();
      tx.onerror = () => rejectErr(tx.error ?? new Error('IndexedDB deleteBlob failed'));
    });
  }
}
