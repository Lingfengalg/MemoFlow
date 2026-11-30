import { IndexedDbPersistenceAdapter, MobileMemoFlowEngine } from '@memoflow/mobile-engine';
import type { DocumentExt, QueueMode } from '@memoflow/core';

let engineSingleton: MobileMemoFlowEngine | null = null;

export function getMobileEngine(): MobileMemoFlowEngine {
  if (!engineSingleton) {
    engineSingleton = new MobileMemoFlowEngine(new IndexedDbPersistenceAdapter());
  }
  return engineSingleton;
}

function makeOpId(prefix = 'mob'): string {
  const rand = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

function parseUrl(rawPath: string): { pathname: string; params: URLSearchParams } {
  const u = new URL(rawPath, 'http://memoflow.local');
  return { pathname: u.pathname, params: u.searchParams };
}

function asObj(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

export async function mobileApiCall<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  rawPath: string,
  body?: unknown,
): Promise<T> {
  const engine = getMobileEngine();
  await engine.init();
  const { pathname, params } = parseUrl(rawPath);
  const data = asObj(body);
  const opId = typeof data.opId === 'string' && data.opId.trim() ? data.opId : makeOpId();

  // Status & Settings
  if (method === 'GET' && pathname === '/api/status') return (await engine.getStatus()) as unknown as T;
  if (method === 'GET' && pathname === '/api/settings') return (await engine.getSettings()) as unknown as T;
  if (method === 'PATCH' && pathname === '/api/settings') {
    const { opId: _o, ...patch } = data;
    return (await engine.updateSettings(opId, patch)) as unknown as T;
  }

  // Tracks
  if (method === 'GET' && pathname === '/api/tracks') {
    return { tracks: await engine.listTracks() } as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/tracks') {
    return (await engine.createTrack(opId, {
      name: String(data.name ?? ''),
      color: typeof data.color === 'string' ? data.color : undefined,
      description: typeof data.description === 'string' ? data.description : undefined,
      defaultPriority: typeof data.defaultPriority === 'number' ? data.defaultPriority : undefined,
    })) as unknown as T;
  }
  const trackMatch = pathname.match(/^\/api\/tracks\/([^/]+)$/);
  if (method === 'DELETE' && trackMatch) {
    return (await engine.deleteTrack(opId, decodeURIComponent(trackMatch[1]!))) as unknown as T;
  }

  // Chapters
  if (method === 'GET' && pathname === '/api/chapters') {
    const trackId = params.get('trackId') ?? '';
    return { chapters: await engine.listChapters(trackId) } as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/chapters') {
    return (await engine.createChapter(opId, {
      trackId: String(data.trackId ?? ''),
      title: String(data.title ?? ''),
      parentChapterId: (data.parentChapterId as string | null | undefined) ?? null,
      documentId: (data.documentId as string | null | undefined) ?? null,
      pageStart: typeof data.pageStart === 'number' ? data.pageStart : null,
      pageEnd: typeof data.pageEnd === 'number' ? data.pageEnd : null,
    })) as unknown as T;
  }

  // Documents
  if (method === 'GET' && pathname === '/api/documents') {
    const trackId = params.get('trackId') ?? undefined;
    return { documents: await engine.listDocuments(trackId) } as unknown as T;
  }
  const docTocMatch = pathname.match(/^\/api\/documents\/([^/]+)\/import-toc$/);
  if (method === 'POST' && docTocMatch) {
    return (await engine.importChaptersFromToc(opId, {
      documentId: decodeURIComponent(docTocMatch[1]!),
      trackId: String(data.trackId ?? ''),
      entries: Array.isArray(data.entries)
        ? (data.entries as Array<{ title: string; pageStart: number; pageEnd: number }>)
        : [],
    })) as unknown as T;
  }
  const docReaderStateMatch = pathname.match(/^\/api\/documents\/([^/]+)\/reader-state$/);
  if (method === 'PUT' && docReaderStateMatch) {
    return (await engine.setReaderLastPage(
      decodeURIComponent(docReaderStateMatch[1]!),
      Number(data.lastPage ?? 1),
    )) as unknown as T;
  }
  const docMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
  if (docMatch) {
    const docId = decodeURIComponent(docMatch[1]!);
    if (method === 'GET') return (await engine.getDocument(docId)) as unknown as T;
    if (method === 'PATCH') {
      const { opId: _o, ...patch } = data;
      return (await engine.updateDocumentMeta(opId, docId, patch)) as unknown as T;
    }
  }

  // Anchors
  if (pathname === '/api/anchors/active') {
    if (method === 'GET') return { anchor: await engine.getActiveAnchor() } as unknown as T;
    if (method === 'DELETE') return (await engine.clearActiveAnchor()) as unknown as T;
  }
  if (pathname === '/api/anchors') {
    if (method === 'GET') {
      const documentId = params.get('documentId') ?? undefined;
      const pageRaw = params.get('pageNumber');
      const pageNumber = pageRaw !== null ? Number(pageRaw) : undefined;
      return { anchors: await engine.listAnchors(documentId, pageNumber) } as unknown as T;
    }
    if (method === 'POST') {
      return (await engine.createReadingAnchor(opId, {
        documentId: String(data.documentId ?? ''),
        pageNumber: typeof data.pageNumber === 'number' ? data.pageNumber : null,
        rect: data.rect,
        selectedText: typeof data.selectedText === 'string' ? data.selectedText : '',
        surroundingText: typeof data.surroundingText === 'string' ? data.surroundingText : '',
        cropPngBase64: typeof data.cropPngBase64 === 'string' ? data.cropPngBase64 : null,
        userQuestion: typeof data.userQuestion === 'string' ? data.userQuestion : '',
        setActive: Boolean(data.setActive),
      })) as unknown as T;
    }
  }

  // Nodes
  if (pathname === '/api/nodes') {
    if (method === 'GET') {
      return {
        nodes: await engine.listNodes({
          trackId: params.get('trackId') ?? undefined,
          chapterId: params.get('chapterId') ?? undefined,
          type: (params.get('type') as 'topic' | 'item' | 'exercise' | null) ?? undefined,
          status: (params.get('status') as 'draft' | 'active' | 'understood' | 'locked' | 'digested' | 'suspended' | null) ?? undefined,
          leechOnly: params.get('leechOnly') === 'true',
        }),
      } as unknown as T;
    }
    if (method === 'POST') {
      const { opId: _o, ...rest } = data;
      return (await engine.createNode(opId, rest as Parameters<MobileMemoFlowEngine['createNode']>[1])) as unknown as T;
    }
  }
  const nodeActionMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/(restore|unlock|backtrack)$/);
  if (method === 'POST' && nodeActionMatch) {
    const nodeId = decodeURIComponent(nodeActionMatch[1]!);
    const action = nodeActionMatch[2]!;
    if (action === 'restore') return (await engine.restoreNode(opId, nodeId)) as unknown as T;
    if (action === 'unlock') return (await engine.manualUnlockExercise(opId, nodeId)) as unknown as T;
    if (action === 'backtrack') {
      const { opId: _o, ...rest } = data;
      return (await engine.backtrackExercise(opId, {
        exerciseId: nodeId,
        topicIds: Array.isArray(rest.topicIds) ? (rest.topicIds as string[]) : [],
        wrongCauseNote: typeof rest.wrongCauseNote === 'string' ? rest.wrongCauseNote : undefined,
        draftCard: (rest.draftCard as Parameters<MobileMemoFlowEngine['backtrackExercise']>[1]['draftCard']) ?? null,
      })) as unknown as T;
    }
  }
  const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
  if (nodeMatch) {
    const nodeId = decodeURIComponent(nodeMatch[1]!);
    if (method === 'GET') return (await engine.getNodeDetail(nodeId)) as unknown as T;
    if (method === 'PATCH') {
      const { opId: _o, ...patch } = data;
      return (await engine.updateNode(opId, nodeId, patch)) as unknown as T;
    }
    if (method === 'DELETE') return (await engine.deleteNode(opId, nodeId)) as unknown as T;
  }

  // Search
  if (method === 'GET' && pathname === '/api/search') {
    return (await engine.searchNodes(params.get('q') ?? '', params.get('trackId') ?? undefined)) as unknown as T;
  }

  // Queue & Review & Postpone
  if (method === 'GET' && pathname === '/api/queue/today') {
    return (await engine.getTodayQueue({
      mode: (params.get('mode') as QueueMode | null) ?? 'mixed',
      trackId: params.get('trackId') ?? undefined,
      currentChapterId: params.get('currentChapterId'),
    })) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/queue/extra-budget') {
    return (await engine.addExtraDailyBudget(
      opId,
      data.nodeType as 'item' | 'topic' | 'exercise',
      Number(data.delta ?? 5),
    )) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/queue/review') {
    const { opId: _o, ...rest } = data;
    return (await engine.submitReview(
      opId,
      rest as Parameters<MobileMemoFlowEngine['submitReview']>[1],
    )) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/queue/postpone-preview') {
    return (await engine.previewPostpone()) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/queue/postpone-apply') {
    return (await engine.applyPostpone(opId, String(data.previewId ?? ''))) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/queue/postpone-undo') {
    return (await engine.undoPostpone(opId, String(data.batchId ?? ''))) as unknown as T;
  }

  // Drafts
  if (method === 'GET' && pathname === '/api/drafts') {
    return { drafts: await engine.listDrafts() } as unknown as T;
  }
  const draftMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/(approve|discard)$/);
  if (method === 'POST' && draftMatch) {
    const id = decodeURIComponent(draftMatch[1]!);
    if (draftMatch[2] === 'approve') {
      const { opId: _o, ...edits } = data;
      return (await engine.approveDraft(opId, id, edits)) as unknown as T;
    }
    return (await engine.discardDraft(opId, id)) as unknown as T;
  }

  // Heatmap & Focus
  if (method === 'GET' && pathname === '/api/heatmap') {
    return (await engine.getHeatmap({
      trackId: params.get('trackId'),
      days: Number(params.get('days') ?? 365),
    })) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/focus/chunk') {
    return (await engine.recordFocusChunk(opId, {
      sessionId: String(data.sessionId ?? ''),
      chunkIndex: Number(data.chunkIndex ?? 0),
      trackId: (data.trackId as string | null | undefined) ?? null,
      durationSec: Number(data.durationSec ?? 0),
    })) as unknown as T;
  }

  // Export & Diagnostics
  if (method === 'GET' && pathname === '/api/export/bundle') {
    return (await engine.exportReadableBundle()) as unknown as T;
  }
  if (method === 'GET' && pathname === '/api/export/markdown-preview') {
    return (await engine.exportMarkdownPreview()) as unknown as T;
  }
  if (method === 'GET' && pathname === '/api/diagnostics') {
    return (await engine.getDiagnostics()) as unknown as T;
  }

  // Phase 3 Sync
  if (method === 'GET' && pathname === '/api/sync/status') {
    return (await engine.getSyncStatus()) as unknown as T;
  }
  if (method === 'PUT' && pathname === '/api/sync/config') {
    return (await engine.updateSyncConfig(data as Parameters<MobileMemoFlowEngine['updateSyncConfig']>[0])) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/sync/run') {
    return (await engine.runSync(data as Parameters<MobileMemoFlowEngine['runSync']>[0])) as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/sync/recover-epoch') {
    return (await engine.recoverFromEpochChange()) as unknown as T;
  }
  if (method === 'GET' && pathname === '/api/sync/conflicts') {
    return { conflicts: await engine.listConflicts() } as unknown as T;
  }
  const conflictMatch = pathname.match(/^\/api\/sync\/conflicts\/([^/]+)\/resolve$/);
  if (method === 'POST' && conflictMatch) {
    return (await engine.resolveConflict(
      decodeURIComponent(conflictMatch[1]!),
      data.choice as 'keep_remote' | 'keep_mine' | 'merged',
      data.mergedData as Record<string, unknown> | undefined,
    )) as unknown as T;
  }
  const blobDlMatch = pathname.match(/^\/api\/blobs\/([a-f0-9]{64})\/download$/);
  if (method === 'POST' && blobDlMatch) {
    const res = await engine.downloadBlobFromRemote(blobDlMatch[1]!);
    if (!res.ok) throw new Error(res.reason);
    return res as unknown as T;
  }
  if (method === 'POST' && pathname === '/api/cache/prune-blobs') {
    return (await engine.pruneLocalBlobCache(
      data as Parameters<MobileMemoFlowEngine['pruneLocalBlobCache']>[0],
    )) as unknown as T;
  }

  throw new Error(`Unsupported mobile route: ${method} ${pathname}`);
}

const SUPPORTED_EXTS = new Set<DocumentExt>(['pdf', 'md', 'txt', 'c', 'h', 'cpp']);

export async function mobilePickAndImportDocument(trackId?: string | null): Promise<{
  cancelled?: boolean;
  result?: unknown;
}> {
  const file = await new Promise<File | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.md,.txt,.c,.h,.cpp,application/pdf,text/markdown,text/plain';
    input.style.display = 'none';
    document.body.appendChild(input);

    let settled = false;
    const finish = (chosen: File | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(chosen);
    };

    input.addEventListener('change', () => finish(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => finish(null));
    input.click();
  });

  if (!file) return { cancelled: true };

  const rawExt = (file.name.split('.').pop() ?? '').toLowerCase() as DocumentExt;
  const fileExt: DocumentExt = SUPPORTED_EXTS.has(rawExt) ? rawExt : file.type === 'application/pdf' ? 'pdf' : 'txt';
  const title = file.name.replace(/\.[^.]+$/, '') || file.name;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const engine = getMobileEngine();
  const outcome = await engine.ingestDocument(makeOpId('doc'), {
    trackId: trackId ?? null,
    title,
    fileExt,
    bytes,
    mimeType: file.type || (fileExt === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8'),
  });
  return { result: outcome.result };
}

export async function mobileFetchDocumentBytes(docId: string): Promise<Uint8Array> {
  const engine = getMobileEngine();
  await engine.init();
  try {
    return await engine.getDocumentBytes(docId);
  } catch (err) {
    const doc = await engine.getDocument(docId);
    if (doc && doc.local_present === 0) {
      const dl = await engine.downloadBlobFromRemote(doc.blob_sha256);
      if (dl.ok) {
        return await engine.getDocumentBytes(docId);
      }
      throw new Error(`文档尚未缓存到本地，且从云端下载失败：${dl.reason}`);
    }
    throw err;
  }
}

export async function mobileFetchBlobBase64(sha256: string): Promise<string> {
  const engine = getMobileEngine();
  await engine.init();
  try {
    return await engine.getBlobBase64(sha256);
  } catch {
    const dl = await engine.downloadBlobFromRemote(sha256);
    if (!dl.ok) throw new Error(`裁图资源缺失且无法从云端拉取：${dl.reason}`);
    return await engine.getBlobBase64(sha256);
  }
}
