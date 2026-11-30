import { invoke } from '@tauri-apps/api/core';
import {
  mobileApiCall,
  mobileFetchBlobBase64,
  mobileFetchDocumentBytes,
  mobilePickAndImportDocument,
} from './mobile-bridge';
import type {
  AppSettings,
  ChapterItem,
  DocumentItem,
  EngineStatus,
  HeatmapSummary,
  NodeItem,
  PostponePreviewResponse,
  QueueMode,
  ReadingAnchorItem,
  SearchHit,
  SyncConflictBackupRecord,
  SyncStatusSnapshot,
  TodayQueuePayload,
  TrackItem,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isMobileRuntime(): boolean {
  if (isTauriRuntime()) return false;
  const hasCapacitor =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { Capacitor?: unknown }).Capacitor);
  return hasCapacitor || import.meta.env.MODE === 'mobile';
}

export function newOpId(prefix = 'op'): string {
  const rand = crypto.getRandomValues(new Uint8Array(8));
  const hex = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

export async function apiCall<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  if (isTauriRuntime()) {
    return invoke<T>('engine_api_call', {
      method,
      path,
      body: body === undefined ? null : body,
    });
  }
  if (isMobileRuntime()) {
    return mobileApiCall<T>(method, path, body);
  }
  if (import.meta.env.DEV) {
    const res = await fetch(`/__dev_api${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }
  throw new Error('请在 MemoFlow 原生桌面或 Android 应用中运行。');
}

export const memoApi = {
  getStatus: () => apiCall<EngineStatus>('GET', '/api/status'),
  getSettings: () => apiCall<AppSettings>('GET', '/api/settings'),
  updateSettings: (opId: string, patch: Partial<AppSettings>) =>
    apiCall<{ result: AppSettings }>('PATCH', '/api/settings', { opId, ...patch }),

  listTracks: () => apiCall<{ tracks: TrackItem[] }>('GET', '/api/tracks'),
  createTrack: (opId: string, input: { name: string; color?: string; description?: string; defaultPriority?: number }) =>
    apiCall<{ result: TrackItem }>('POST', '/api/tracks', { opId, ...input }),
  deleteTrack: (id: string) => apiCall<{ result: { deleted: true } }>('DELETE', `/api/tracks/${encodeURIComponent(id)}`),

  listChapters: (trackId: string) =>
    apiCall<{ chapters: ChapterItem[] }>('GET', `/api/chapters?trackId=${encodeURIComponent(trackId)}`),
  createChapter: (
    opId: string,
    input: {
      trackId: string;
      title: string;
      parentChapterId?: string | null;
      documentId?: string | null;
      pageStart?: number | null;
      pageEnd?: number | null;
    },
  ) => apiCall<{ result: ChapterItem }>('POST', '/api/chapters', { opId, ...input }),
  importTocChapters: (
    opId: string,
    documentId: string,
    trackId: string,
    entries: Array<{ title: string; pageStart: number; pageEnd: number }>,
  ) =>
    apiCall<{ result: ChapterItem[] }>('POST', `/api/documents/${encodeURIComponent(documentId)}/import-toc`, {
      opId,
      trackId,
      entries,
    }),

  listDocuments: (trackId?: string) =>
    apiCall<{ documents: DocumentItem[] }>(
      'GET',
      trackId ? `/api/documents?trackId=${encodeURIComponent(trackId)}` : '/api/documents',
    ),
  getDocument: (id: string) => apiCall<DocumentItem>('GET', `/api/documents/${encodeURIComponent(id)}`),
  updateDocumentMeta: (opId: string, id: string, patch: { totalPages?: number; outline?: unknown; title?: string; trackId?: string | null }) =>
    apiCall<{ result: DocumentItem }>('PATCH', `/api/documents/${encodeURIComponent(id)}`, { opId, ...patch }),
  setReaderLastPage: (id: string, lastPage: number) =>
    apiCall<{ documentId: string; lastPage: number }>('PUT', `/api/documents/${encodeURIComponent(id)}/reader-state`, {
      lastPage,
    }),
  pickAndImportDocument: (trackId?: string | null) => {
    if (isMobileRuntime()) {
      return mobilePickAndImportDocument(trackId) as Promise<{ cancelled?: boolean; result?: DocumentItem }>;
    }
    return invoke<{ cancelled?: boolean; result?: DocumentItem }>('pick_and_import_document', {
      trackId: trackId ?? null,
      opId: newOpId('doc'),
    });
  },
  fetchDocumentBytes: async (docId: string): Promise<Uint8Array> => {
    if (isTauriRuntime()) {
      const ab = await invoke<ArrayBuffer>('engine_fetch_document_bytes', { docId });
      return new Uint8Array(ab);
    }
    if (isMobileRuntime()) {
      return mobileFetchDocumentBytes(docId);
    }
    if (import.meta.env.DEV) {
      const res = await fetch(`/__dev_api/api/documents/${encodeURIComponent(docId)}/file`);
      return new Uint8Array(await res.arrayBuffer());
    }
    throw new Error('Document streaming requires MemoFlow native runtime');
  },
  fetchBlobBase64: async (sha256: string): Promise<string> => {
    if (isTauriRuntime()) {
      return invoke<string>('engine_fetch_blob_base64', { sha256 });
    }
    if (isMobileRuntime()) {
      return mobileFetchBlobBase64(sha256);
    }
    if (import.meta.env.DEV) {
      const res = await fetch(`/__dev_api/api/blobs/${encodeURIComponent(sha256)}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
      return btoa(bin);
    }
    throw new Error('Blob fetch requires MemoFlow native runtime');
  },

  listAnchors: (documentId?: string, pageNumber?: number) => {
    const params = new URLSearchParams();
    if (documentId) params.set('documentId', documentId);
    if (pageNumber !== undefined) params.set('pageNumber', String(pageNumber));
    const qs = params.toString();
    return apiCall<{ anchors: ReadingAnchorItem[] }>('GET', qs ? `/api/anchors?${qs}` : '/api/anchors');
  },
  getActiveAnchor: () => apiCall<{ anchor: ReadingAnchorItem | null }>('GET', '/api/anchors/active'),
  clearActiveAnchor: () => apiCall<{ cleared: boolean }>('DELETE', '/api/anchors/active'),
  createAnchor: (
    opId: string,
    input: {
      documentId: string;
      pageNumber?: number | null;
      rect?: unknown;
      selectedText?: string;
      surroundingText?: string;
      cropPngBase64?: string | null;
      userQuestion?: string;
      setActive?: boolean;
    },
  ) => apiCall<{ result: ReadingAnchorItem }>('POST', '/api/anchors', { opId, ...input }),

  listNodes: (filters: { trackId?: string; chapterId?: string; type?: string; status?: string; leechOnly?: boolean }) => {
    const params = new URLSearchParams();
    if (filters.trackId) params.set('trackId', filters.trackId);
    if (filters.chapterId) params.set('chapterId', filters.chapterId);
    if (filters.type) params.set('type', filters.type);
    if (filters.status) params.set('status', filters.status);
    if (filters.leechOnly) params.set('leechOnly', 'true');
    const qs = params.toString();
    return apiCall<{ nodes: NodeItem[] }>('GET', qs ? `/api/nodes?${qs}` : '/api/nodes');
  },
  getNode: (id: string) => apiCall<NodeItem>('GET', `/api/nodes/${encodeURIComponent(id)}`),
  createNode: (opId: string, input: Record<string, unknown>) =>
    apiCall<{ result: NodeItem }>('POST', '/api/nodes', { opId, ...input }),
  updateNode: (opId: string, id: string, patch: Record<string, unknown>) =>
    apiCall<{ result: NodeItem }>('PATCH', `/api/nodes/${encodeURIComponent(id)}`, { opId, ...patch }),
  deleteNode: (id: string) => apiCall<{ result: { deleted: true } }>('DELETE', `/api/nodes/${encodeURIComponent(id)}`),
  unlockExercise: (opId: string, id: string) =>
    apiCall<{ result: NodeItem }>('POST', `/api/nodes/${encodeURIComponent(id)}/unlock`, { opId }),
  backtrackExercise: (
    opId: string,
    exerciseId: string,
    input: {
      topicIds: string[];
      wrongCauseNote?: string;
      draftCard?: { title: string; contentMd: string; answerMd: string; cardSubtype?: string } | null;
    },
  ) =>
    apiCall<{ result: { boostedTopicIds: string[]; draftNodeId: string | null } }>(
      'POST',
      `/api/nodes/${encodeURIComponent(exerciseId)}/backtrack`,
      { opId, ...input },
    ),

  searchNodes: (query: string, trackId?: string) => {
    const params = new URLSearchParams({ q: query });
    if (trackId) params.set('trackId', trackId);
    return apiCall<{ backend: 'empty' | 'fts_trigram' | 'instr_fallback'; hits: SearchHit[] }>(
      'GET',
      `/api/search?${params.toString()}`,
    );
  },

  getTodayQueue: (mode: QueueMode = 'mixed', trackId?: string, currentChapterId?: string | null) => {
    const params = new URLSearchParams({ mode });
    if (trackId) params.set('trackId', trackId);
    if (currentChapterId) params.set('currentChapterId', currentChapterId);
    return apiCall<TodayQueuePayload>('GET', `/api/queue/today?${params.toString()}`);
  },
  addExtraBudget: (opId: string, nodeType: 'item' | 'topic' | 'exercise', delta: number) =>
    apiCall<{ result: Record<string, number> }>('POST', '/api/queue/extra-budget', { opId, nodeType, delta }),
  submitReview: (
    opId: string,
    input: {
      nodeId: string;
      action: 'fsrs_rate' | 'topic_snooze' | 'topic_advance' | 'topic_understood' | 'topic_digest';
      rating?: 1 | 2 | 3 | 4;
      effortMode?: 'solo' | 'guided';
      elapsedMs?: number;
    },
  ) =>
    apiCall<{
      replayed: boolean;
      result: {
        node: NodeItem;
        reviewLogId: string;
        unlockedExerciseIds: string[];
        activityScoreEarned: number;
      };
    }>('POST', '/api/queue/review', { opId, ...input }),

  previewPostpone: () => apiCall<PostponePreviewResponse>('POST', '/api/queue/postpone-preview', {}),
  applyPostpone: (opId: string, previewId: string) =>
    apiCall<{ result: { batchId: string; appliedCount: number; skippedNodeIds: string[] } }>(
      'POST',
      '/api/queue/postpone-apply',
      { opId, previewId },
    ),
  undoPostpone: (opId: string, batchId: string) =>
    apiCall<{ result: { batchId: string; restoredCount: number; skippedNodeIds: string[] } }>(
      'POST',
      '/api/queue/postpone-undo',
      { opId, batchId },
    ),

  listDrafts: () => apiCall<{ drafts: NodeItem[] }>('GET', '/api/drafts'),
  approveDraft: (
    opId: string,
    id: string,
    edits?: { title?: string; contentMd?: string; answerMd?: string; priority?: number },
  ) => apiCall<{ result: NodeItem }>('POST', `/api/drafts/${encodeURIComponent(id)}/approve`, { opId, ...edits }),
  discardDraft: (opId: string, id: string) =>
    apiCall<{ result: { discarded: true } }>('POST', `/api/drafts/${encodeURIComponent(id)}/discard`, { opId }),

  getHeatmap: (trackId?: string | null, days = 365) => {
    const params = new URLSearchParams({ days: String(days) });
    if (trackId) params.set('trackId', trackId);
    return apiCall<HeatmapSummary>('GET', `/api/heatmap?${params.toString()}`);
  },
  recordFocusChunk: (opId: string, input: { sessionId: string; chunkIndex: number; trackId?: string | null; durationSec: number }) =>
    apiCall<{ result: { recorded: boolean; score: number } }>('POST', '/api/focus/chunk', { opId, ...input }),

  pickAndCreateBackup: () =>
    invoke<{ cancelled?: boolean; complete?: boolean; dbSizeBytes?: number; blobs?: unknown[]; missingBlobs?: string[] }>(
      'pick_and_create_backup',
    ),
  pickAndRestoreBackup: () =>
    invoke<{ cancelled?: boolean; ok?: boolean; targetDataDir?: string; restoredBlobs?: number; elapsedMs?: number }>(
      'pick_and_restore_backup',
    ),
  pickAndExportMarkdown: () =>
    invoke<{
      cancelled?: boolean;
      destDir?: string;
      exportedAt?: number;
      stats?: { tracks: number; chapters: number; documents: number; nodes: number; reviewLogs: number; filesCount: number };
    }>('pick_and_export_markdown'),
  getDesktopPrefs: () =>
    invoke<{
      closeToTray: boolean;
      autoStart: boolean;
      pluginInstalled: boolean;
      pluginStatus: string;
      installScope: string;
      uninstallPreservesData: boolean;
      platform?: string;
    }>('get_desktop_prefs'),
  setDesktopPrefs: (input: { closeToTray?: boolean; autoStart?: boolean }) =>
    invoke<{
      closeToTray: boolean;
      autoStart: boolean;
      pluginInstalled: boolean;
      pluginStatus: string;
      installScope: string;
      uninstallPreservesData: boolean;
      platform?: string;
    }>('set_desktop_prefs', input),
  exportBundle: () => apiCall<unknown>('GET', '/api/export/bundle'),
  exportMarkdownPreview: () =>
    apiCall<{
      exportedAt: number;
      stats: { tracks: number; chapters: number; documents: number; nodes: number; reviewLogs: number; filesCount: number };
      files: Array<{ relPath: string; content: string }>;
    }>('GET', '/api/export/markdown-preview'),
  getDiagnostics: () => apiCall<Record<string, unknown>>('GET', '/api/diagnostics'),

  getSyncStatus: () => apiCall<SyncStatusSnapshot>('GET', '/api/sync/status'),
  updateSyncConfig: (input: {
    remoteUrl?: string;
    token?: string;
    enabled?: boolean;
    resetVaultBinding?: boolean;
  }) => apiCall<SyncStatusSnapshot>('PUT', '/api/sync/config', input),
  runSync: (options?: { allowMergeExistingVault?: boolean }) =>
    apiCall<{
      ok: boolean;
      pushedApplied: number;
      pushedConflicts: number;
      pulledEntries: number;
      uploadedBlobs: number;
      downloadedBlobs: number;
      blobErrors: Array<{ sha256: string; reason: string }>;
      errorCode: string | null;
      error: string | null;
      status: SyncStatusSnapshot;
    }>('POST', '/api/sync/run', options ?? {}),
  recoverSyncEpoch: () =>
    apiCall<{
      ok: true;
      localBackupDir: string;
      previousEpoch: number | null;
      newEpoch: number;
      rescuedAppendEvents: number;
      rescuedNewEntities: number;
      recordedConflicts: number;
      status: SyncStatusSnapshot;
    }>('POST', '/api/sync/recover-epoch', {}),
  listSyncConflicts: () => apiCall<{ conflicts: SyncConflictBackupRecord[] }>('GET', '/api/sync/conflicts'),
  resolveSyncConflict: (
    conflictId: string,
    choice: 'keep_remote' | 'keep_mine' | 'merged',
    mergedData?: Record<string, unknown>,
  ) =>
    apiCall<{ conflictId: string; resolved: true; newOpId: string | null }>(
      'POST',
      `/api/sync/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      { choice, mergedData },
    ),
  downloadBlob: (sha256: string) =>
    apiCall<{ ok: true; sizeBytes: number; resumedFromBytes: number }>(
      'POST',
      `/api/blobs/${encodeURIComponent(sha256)}/download`,
      {},
    ),
  pruneBlobCache: (options?: { maxCacheBytes?: number; pruneAllVerified?: boolean }) =>
    apiCall<{
      prunedCount: number;
      freedBytes: number;
      skippedUnverifiedCount: number;
      skippedProtectedCount: number;
      remainingCachedBytes: number;
    }>('POST', '/api/cache/prune-blobs', options ?? {}),
  restoreNode: (opId: string, id: string) =>
    apiCall<{ result: NodeItem }>('POST', `/api/nodes/${encodeURIComponent(id)}/restore`, { opId }),
};
