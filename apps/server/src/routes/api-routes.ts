import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  MEMOFLOW_ENGINE_VERSION,
  MEMOFLOW_PROTOCOL_VERSION,
  MEMOFLOW_SYNC_PROTOCOL_VERSION,
} from '@memoflow/core';
import {
  assertValidSha256,
  buildReadableMarkdownExport,
  createConsistentBackup,
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
  IdempotencyConflictError,
  probeDatabaseCapabilities,
  restoreBackupToEmptyDir,
  writeReadableMarkdownExport,
  type MemoFlowStore,
} from '@memoflow/db';
import type { LeaseManager } from '../leases.js';
import type { LocalSyncWorker } from '../sync-client.js';

function getOpId(request: FastifyRequest, bodyOpId?: string): string {
  if (bodyOpId && bodyOpId.trim().length > 0) return bodyOpId.trim();
  const hdr = request.headers['x-memoflow-op-id'];
  if (typeof hdr === 'string' && hdr.trim().length > 0) return hdr.trim();
  return `op_${ulid()}`;
}

function handleDomainError(err: unknown, reply: FastifyReply) {
  if (err instanceof IdempotencyConflictError || err instanceof DomainConflictError) {
    return reply.code(409).send({
      error: err.name,
      message: err.message,
      details: err instanceof DomainConflictError ? err.details : undefined,
      retryable: false,
    });
  }
  if (err instanceof DomainValidationError) {
    return reply.code(422).send({
      error: err.name,
      message: err.message,
      details: err.details,
      retryable: false,
    });
  }
  if (err instanceof DomainNotFoundError) {
    return reply.code(404).send({
      error: err.name,
      message: err.message,
      retryable: false,
    });
  }
  throw err;
}

const TrackCreateSchema = z.object({
  opId: z.string().optional(),
  id: z.string().optional(),
  name: z.string().min(1),
  slug: z.string().optional(),
  color: z.string().optional(),
  description: z.string().optional(),
  defaultPriority: z.number().int().min(0).max(100).optional(),
  fsrsRetention: z.number().gt(0).lt(1).nullable().optional(),
  sortOrder: z.number().int().optional(),
});

const ChapterCreateSchema = z.object({
  opId: z.string().optional(),
  id: z.string().optional(),
  trackId: z.string().min(1),
  title: z.string().min(1),
  parentChapterId: z.string().nullable().optional(),
  sortOrder: z.number().int().optional(),
  documentId: z.string().nullable().optional(),
  pageStart: z.number().int().min(1).nullable().optional(),
  pageEnd: z.number().int().min(1).nullable().optional(),
});

const NodeCreateSchema = z.object({
  opId: z.string().optional(),
  id: z.string().optional(),
  type: z.enum(['topic', 'exercise', 'item']),
  trackId: z.string().min(1),
  chapterId: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  documentId: z.string().nullable().optional(),
  originAnchorId: z.string().nullable().optional(),
  title: z.string().min(1),
  contentMd: z.string().optional(),
  answerMd: z.string().optional(),
  cardSubtype: z.enum(['qa', 'cloze', 'code_debug']).nullable().optional(),
  sourceUrl: z.string().nullable().optional(),
  sourceCodeRef: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  asDraft: z.boolean().optional(),
  isExtract: z.boolean().optional(),
  aiAuditNote: z.string().optional(),
  prerequisiteTopicIds: z.array(z.string()).optional(),
});

const ReviewSubmitSchema = z.object({
  opId: z.string().optional(),
  nodeId: z.string().min(1),
  action: z.enum(['fsrs_rate', 'topic_snooze', 'topic_advance', 'topic_understood', 'topic_digest']),
  rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  effortMode: z.enum(['solo', 'guided']).optional(),
  elapsedMs: z.number().int().min(0).optional(),
});

const AnchorCreateSchema = z.object({
  opId: z.string().optional(),
  id: z.string().optional(),
  documentId: z.string().min(1),
  pageNumber: z.number().int().min(1).nullable().optional(),
  rect: z.unknown().optional(),
  selectedText: z.string().optional(),
  surroundingText: z.string().optional(),
  cropPngBase64: z.string().nullable().optional(),
  userQuestion: z.string().optional(),
  setActive: z.boolean().optional(),
});

export function registerDomainRoutes(
  server: FastifyInstance,
  store: MemoFlowStore,
  leases: LeaseManager,
  syncWorker?: LocalSyncWorker,
): void {
  const runWrite = async <T>(reply: FastifyReply, fn: () => T) => {
    leases.beginWrite();
    try {
      return fn();
    } catch (err) {
      return handleDomainError(err, reply);
    } finally {
      leases.endWrite();
    }
  };

  // Support raw binary uploads (PDF/docs up to 300 MiB)
  server.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: 300 * 1024 * 1024 },
    (_req, body, done) => {
      done(null, body);
    },
  );

  // ---------- Settings ----------
  server.get('/api/settings', async () => store.getSettings());
  server.patch('/api/settings', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const opId = getOpId(request, typeof body.opId === 'string' ? body.opId : undefined);
    return runWrite(reply, () => store.updateSettings(opId, body));
  });

  // ---------- Tracks ----------
  server.get('/api/tracks', async () => ({ tracks: store.listTracks() }));
  server.post('/api/tracks', async (request, reply) => {
    const parsed = TrackCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.createTrack(opId, parsed.data));
  });
  server.patch('/api/tracks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const opId = getOpId(request, typeof body.opId === 'string' ? body.opId : undefined);
    return runWrite(reply, () => store.updateTrack(opId, id, body));
  });
  server.delete('/api/tracks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const opId = getOpId(request);
    return runWrite(reply, () => store.deleteTrack(opId, id));
  });

  // ---------- Chapters ----------
  server.get('/api/chapters', async (request, reply) => {
    const { trackId } = request.query as { trackId?: string };
    if (!trackId) return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'trackId required' });
    return { chapters: store.listChapters(trackId) };
  });
  server.post('/api/chapters', async (request, reply) => {
    const parsed = ChapterCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.createChapter(opId, parsed.data));
  });
  server.post('/api/documents/:id/import-toc', async (request, reply) => {
    const { id } = request.params as { id: string };
    const schema = z.object({
      opId: z.string().optional(),
      trackId: z.string().min(1),
      entries: z.array(
        z.object({
          title: z.string().min(1),
          pageStart: z.number().int().min(1),
          pageEnd: z.number().int().min(1),
        }),
      ),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () =>
      store.importChaptersFromToc(opId, {
        trackId: parsed.data.trackId,
        documentId: id,
        entries: parsed.data.entries,
      }),
    );
  });

  // ---------- Documents & Blobs ----------
  server.get('/api/documents', async (request) => {
    const { trackId } = request.query as { trackId?: string };
    return { documents: store.listDocuments(trackId) };
  });

  server.post('/api/documents/upload', { bodyLimit: 64 * 1024 * 1024 }, async (request, reply) => {
    const schema = z.object({
      opId: z.string().optional(),
      id: z.string().optional(),
      trackId: z.string().nullable().optional(),
      title: z.string().min(1),
      fileExt: z.enum(['pdf', 'md', 'txt', 'c', 'h', 'cpp']),
      mimeType: z.string().min(1),
      bytesBase64: z.string().min(1),
      totalPages: z.number().int().min(1).optional(),
      outline: z.unknown().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    const bytes = Buffer.from(parsed.data.bytesBase64, 'base64');
    return runWrite(reply, () =>
      store.ingestDocument(opId, {
        id: parsed.data.id,
        trackId: parsed.data.trackId,
        title: parsed.data.title,
        fileExt: parsed.data.fileExt,
        mimeType: parsed.data.mimeType,
        bytes,
        totalPages: parsed.data.totalPages,
        outline: parsed.data.outline,
      }),
    );
  });

  server.post('/api/documents/upload-raw', { bodyLimit: 300 * 1024 * 1024 }, async (request, reply) => {
    const bytes = request.body as Buffer;
    if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'Empty binary body' });
    }
    const h = request.headers;
    const titleRaw = typeof h['x-memoflow-title'] === 'string' ? decodeURIComponent(h['x-memoflow-title']) : '';
    const fileExt = (typeof h['x-memoflow-ext'] === 'string' ? h['x-memoflow-ext'] : '') as
      | 'pdf'
      | 'md'
      | 'txt'
      | 'c'
      | 'h'
      | 'cpp';
    const mimeType = typeof h['x-memoflow-mime'] === 'string' ? h['x-memoflow-mime'] : 'application/octet-stream';
    const trackId = typeof h['x-memoflow-track-id'] === 'string' && h['x-memoflow-track-id'] ? h['x-memoflow-track-id'] : null;
    const totalPages = typeof h['x-memoflow-pages'] === 'string' ? Number(h['x-memoflow-pages']) : 1;
    const opId = getOpId(request);
    if (!titleRaw || !['pdf', 'md', 'txt', 'c', 'h', 'cpp'].includes(fileExt)) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', message: 'Missing valid x-memoflow-title or x-memoflow-ext' });
    }
    return runWrite(reply, () =>
      store.ingestDocument(opId, {
        trackId,
        title: titleRaw,
        fileExt,
        mimeType,
        bytes,
        totalPages: Number.isFinite(totalPages) && totalPages >= 1 ? totalPages : 1,
      }),
    );
  });

  server.get('/api/documents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = store.getDocument(id);
    if (!doc) return reply.code(404).send({ error: 'NOT_FOUND' });
    return doc;
  });

  server.patch('/api/documents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const opId = getOpId(request, typeof body.opId === 'string' ? body.opId : undefined);
    return runWrite(reply, () => store.updateDocumentMeta(opId, id, body));
  });

  server.get('/api/documents/:id/file', async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = store.getDocument(id);
    if (!doc) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (!store.blobStore.has(doc.blob_sha256)) {
      return reply
        .code(404)
        .send({ error: 'BLOB_MISSING_LOCAL', sha256: doc.blob_sha256, message: 'Document blob not cached locally' });
    }
    store.handle.db
      .prepare(`UPDATE local_blob_cache SET last_accessed_at = ? WHERE sha256 = ?`)
      .run(Date.now(), doc.blob_sha256);
    const data = readFileSync(store.blobStore.getAbsolutePath(doc.blob_sha256));
    reply.header('Content-Type', doc.mime_type ?? 'application/octet-stream');
    reply.header('ETag', `"${doc.blob_sha256}"`);
    return reply.send(data);
  });

  server.put('/api/documents/:id/reader-state', async (request, reply) => {
    const { id } = request.params as { id: string };
    const schema = z.object({ lastPage: z.number().int().min(1) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    try {
      return store.setReaderLastPage(id, parsed.data.lastPage);
    } catch (err) {
      return handleDomainError(err, reply);
    }
  });

  server.get('/api/blobs/:sha256', async (request, reply) => {
    const { sha256 } = request.params as { sha256: string };
    try {
      assertValidSha256(sha256);
    } catch {
      return reply.code(422).send({ error: 'INVALID_SHA256' });
    }
    if (!store.blobStore.has(sha256)) {
      return reply.code(404).send({ error: 'BLOB_NOT_FOUND' });
    }
    const row = store.handle.db
      .prepare('SELECT mime_type FROM blobs WHERE sha256 = ?')
      .get(sha256) as { mime_type: string } | undefined;
    const data = readFileSync(store.blobStore.getAbsolutePath(sha256));
    reply.header('Content-Type', row?.mime_type ?? 'application/octet-stream');
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    return reply.send(data);
  });

  // ---------- Reading Anchors ----------
  server.get('/api/anchors', async (request) => {
    const q = request.query as { documentId?: string; pageNumber?: string };
    const pageNum = q.pageNumber ? Number(q.pageNumber) : undefined;
    return { anchors: store.listAnchors(q.documentId, Number.isFinite(pageNum) ? pageNum : undefined) };
  });
  server.get('/api/anchors/active', async () => ({ anchor: store.getActiveAnchor() }));
  server.delete('/api/anchors/active', async () => {
    store.clearActiveAnchor();
    return { cleared: true };
  });
  server.post('/api/anchors', { bodyLimit: 20 * 1024 * 1024 }, async (request, reply) => {
    const parsed = AnchorCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    const cropPngBytes = parsed.data.cropPngBase64
      ? Buffer.from(parsed.data.cropPngBase64, 'base64')
      : null;
    return runWrite(reply, () =>
      store.createReadingAnchor(opId, {
        id: parsed.data.id,
        documentId: parsed.data.documentId,
        pageNumber: parsed.data.pageNumber,
        rect: parsed.data.rect,
        selectedText: parsed.data.selectedText,
        surroundingText: parsed.data.surroundingText,
        cropPngBytes,
        userQuestion: parsed.data.userQuestion,
        setActive: parsed.data.setActive,
      }),
    );
  });

  // ---------- Nodes & Links ----------
  server.get('/api/nodes', async (request) => {
    const q = request.query as {
      trackId?: string;
      chapterId?: string;
      type?: 'topic' | 'exercise' | 'item';
      status?: 'draft' | 'locked' | 'active' | 'understood' | 'digested' | 'suspended';
      leechOnly?: string;
      limit?: string;
    };
    return {
      nodes: store.listNodes({
        trackId: q.trackId,
        chapterId: q.chapterId,
        type: q.type,
        status: q.status,
        leechOnly: q.leechOnly === 'true' || q.leechOnly === '1',
        limit: q.limit ? Number(q.limit) : undefined,
      }),
    };
  });

  server.get('/api/nodes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const detail = store.getNodeDetail(id);
    if (!detail) return reply.code(404).send({ error: 'NOT_FOUND' });
    return detail;
  });

  server.post('/api/nodes', async (request, reply) => {
    const parsed = NodeCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.createNode(opId, parsed.data));
  });

  server.patch('/api/nodes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const opId = getOpId(request, typeof body.opId === 'string' ? body.opId : undefined);
    return runWrite(reply, () => store.updateNode(opId, id, body));
  });

  server.delete('/api/nodes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const opId = getOpId(request);
    return runWrite(reply, () => store.deleteNode(opId, id));
  });

  server.post('/api/nodes/:id/restore', async (request, reply) => {
    const { id } = request.params as { id: string };
    const opId = getOpId(request, (request.body as { opId?: string } | undefined)?.opId);
    return runWrite(reply, () => store.restoreNode(opId, id));
  });

  server.post('/api/nodes/:id/unlock', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { opId?: string };
    const opId = getOpId(request, body.opId);
    return runWrite(reply, () => store.manualUnlockExercise(opId, id));
  });

  server.post('/api/nodes/:id/backtrack', async (request, reply) => {
    const { id } = request.params as { id: string };
    const schema = z.object({
      opId: z.string().optional(),
      topicIds: z.array(z.string().min(1)).min(1),
      wrongCauseNote: z.string().optional(),
      draftCard: z
        .object({
          title: z.string().min(1),
          contentMd: z.string(),
          answerMd: z.string(),
          cardSubtype: z.enum(['qa', 'cloze', 'code_debug']).optional(),
        })
        .nullable()
        .optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () =>
      store.backtrackExercise(opId, {
        exerciseId: id,
        topicIds: parsed.data.topicIds,
        wrongCauseNote: parsed.data.wrongCauseNote,
        draftCard: parsed.data.draftCard,
      }),
    );
  });

  server.post('/api/links', async (request, reply) => {
    const schema = z.object({
      opId: z.string().optional(),
      fromNodeId: z.string().min(1),
      toNodeId: z.string().min(1),
      relation: z.enum(['prerequisite', 'related', 'wrong_cause']),
      note: z.string().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.addNodeLink(opId, parsed.data));
  });

  // ---------- Queue, Reviews & Postpone ----------
  server.get('/api/queue/today', async (request) => {
    const q = request.query as {
      mode?: 'mixed' | 'item' | 'topic' | 'exercise';
      trackId?: string;
      currentChapterId?: string;
    };
    return store.getTodayQueue({
      mode: q.mode ?? 'mixed',
      trackId: q.trackId || undefined,
      currentChapterId: q.currentChapterId || undefined,
    });
  });

  server.post('/api/queue/extra-budget', async (request, reply) => {
    const schema = z.object({
      opId: z.string().optional(),
      nodeType: z.enum(['item', 'topic', 'exercise']),
      delta: z.number().int().min(1).max(100),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.addExtraDailyBudget(opId, parsed.data.nodeType, parsed.data.delta));
  });

  server.post('/api/queue/review', async (request, reply) => {
    const parsed = ReviewSubmitSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.submitReview(opId, parsed.data));
  });

  server.post('/api/queue/postpone-preview', async () => store.previewPostpone());

  server.post('/api/queue/postpone-apply', async (request, reply) => {
    const schema = z.object({ opId: z.string().optional(), previewId: z.string().min(1) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.applyPostpone(opId, parsed.data.previewId));
  });

  server.post('/api/queue/postpone-undo', async (request, reply) => {
    const schema = z.object({ opId: z.string().optional(), batchId: z.string().min(1) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.undoPostpone(opId, parsed.data.batchId));
  });

  // ---------- Draft Tray ----------
  server.get('/api/drafts', async () => ({ drafts: store.listDrafts() }));
  server.post('/api/drafts/:id/approve', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      opId?: string;
      title?: string;
      contentMd?: string;
      answerMd?: string;
      priority?: number;
      cardSubtype?: 'qa' | 'cloze' | 'code_debug';
    };
    const opId = getOpId(request, body.opId);
    return runWrite(reply, () => store.approveDraft(opId, id, body));
  });
  server.post('/api/drafts/:id/discard', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { opId?: string };
    const opId = getOpId(request, body.opId);
    return runWrite(reply, () => store.discardDraft(opId, id));
  });

  // ---------- Heatmap & Focus ----------
  server.get('/api/heatmap', async (request) => {
    const q = request.query as { trackId?: string; days?: string };
    const days = q.days ? Number(q.days) : 365;
    return store.getHeatmap({
      trackId: q.trackId || null,
      days: Number.isFinite(days) ? days : 365,
    });
  });

  server.post('/api/focus/chunk', async (request, reply) => {
    const schema = z.object({
      opId: z.string().optional(),
      sessionId: z.string().min(1),
      chunkIndex: z.number().int().min(0),
      trackId: z.string().nullable().optional(),
      durationSec: z.number().int().min(60).max(3600).optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    const opId = getOpId(request, parsed.data.opId);
    return runWrite(reply, () => store.recordFocusChunk(opId, parsed.data));
  });

  // ---------- Backup, Restore & Export ----------
  server.post('/api/backup/create', async (request, reply) => {
    const schema = z.object({ destDir: z.string().min(1) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    return runWrite(reply, () => createConsistentBackup(store.handle, store.blobStore, parsed.data.destDir));
  });

  server.post('/api/backup/restore', async (request, reply) => {
    const schema = z.object({ backupDir: z.string().min(1), targetDataDir: z.string().min(1) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    return runWrite(reply, () => restoreBackupToEmptyDir(parsed.data.backupDir, parsed.data.targetDataDir));
  });

  server.get('/api/export/bundle', async () => store.exportReadableBundle());

  server.get('/api/export/markdown-preview', async () => buildReadableMarkdownExport(store));

  server.post('/api/export/markdown', async (request, reply) => {
    const schema = z.object({ destDir: z.string().min(1) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    return runWrite(reply, () => writeReadableMarkdownExport(store, parsed.data.destDir));
  });

  // Section 9: Privacy-safe diagnostics — strictly excludes tokens, passwords, host paths, notes, answers, and blob content
  server.get('/api/diagnostics', async () => {
    const probe = probeDatabaseCapabilities(store.handle);
    const countOf = (sql: string): number =>
      Number((store.handle.db.prepare(sql).get() as { c: number }).c);
    const sync = syncWorker ? syncWorker.getStatus() : null;
    return {
      generatedAt: Date.now(),
      engineVersion: MEMOFLOW_ENGINE_VERSION,
      protocolVersion: MEMOFLOW_PROTOCOL_VERSION,
      syncProtocolVersion: MEMOFLOW_SYNC_PROTOCOL_VERSION,
      schemaVersion: probe.schemaVersion,
      searchBackend: probe.searchBackend,
      sqliteVersion: probe.sqliteVersion,
      journalMode: probe.journalMode,
      synchronous: probe.synchronous,
      foreignKeys: probe.foreignKeys,
      integrityCheck: probe.integrityCheck,
      foreignKeyViolations: probe.foreignKeyViolations,
      counts: {
        tracks: countOf('SELECT count(*) AS c FROM tracks WHERE deleted_at IS NULL'),
        chapters: countOf('SELECT count(*) AS c FROM chapters WHERE deleted_at IS NULL'),
        documents: countOf('SELECT count(*) AS c FROM documents WHERE deleted_at IS NULL'),
        nodes: countOf('SELECT count(*) AS c FROM nodes WHERE deleted_at IS NULL'),
        reviewLogs: countOf('SELECT count(*) AS c FROM review_logs'),
        activityEvents: countOf('SELECT count(*) AS c FROM activity_events'),
        blobsCachedLocal: countOf('SELECT count(*) AS c FROM local_blob_cache WHERE local_present = 1'),
        blobsTotal: countOf('SELECT count(*) AS c FROM blobs'),
      },
      sync: sync
        ? {
            enabled: sync.enabled,
            vaultEpoch: sync.vaultEpoch,
            pullCursor: sync.pullCursor,
            remoteHeadSeq: sync.remoteHeadSeq,
            pendingOutboxCount: sync.pendingOutboxCount,
            blockedConflictCount: sync.blockedConflictCount,
            unresolvedConflictsCount: sync.unresolvedConflictsCount,
            pendingUploadBlobsCount: sync.pendingUploadBlobsCount,
            missingLocalBlobsCount: sync.missingLocalBlobsCount,
            lastSuccessAt: sync.lastSuccessAt,
            lastErrorCode: sync.lastErrorCode,
            authInvalid: sync.authInvalid,
            epochMismatch: sync.epochMismatch,
            vaultMismatch: sync.vaultMismatch,
          }
        : null,
    };
  });

  // ---------- Phase 3 Local Sync Control & Safe Blob Cache Management ----------
  if (syncWorker) {
    server.get('/api/sync/status', async () => syncWorker.getStatus());

    server.put('/api/sync/config', async (request, reply) => {
      const schema = z.object({
        remoteUrl: z.string().optional(),
        token: z.string().optional(),
        enabled: z.boolean().optional(),
        resetVaultBinding: z.boolean().optional(),
      });
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      return runWrite(reply, () => syncWorker.updateConfig(parsed.data));
    });

    server.post('/api/sync/run', async (request, reply) => {
      const schema = z
        .object({
          pullLimit: z.number().int().min(1).max(200).optional(),
          skipBlobUpload: z.boolean().optional(),
          skipBlobDownload: z.boolean().optional(),
          allowMergeExistingVault: z.boolean().optional(),
        })
        .optional();
      const parsed = schema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      leases.beginWrite();
      try {
        return await syncWorker.runSync(parsed.data ?? {});
      } catch (err) {
        return handleDomainError(err, reply);
      } finally {
        leases.endWrite();
      }
    });

    server.post('/api/sync/recover-epoch', async (request, reply) => {
      const schema = z.object({ backupDestDir: z.string().optional() }).optional();
      const parsed = schema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      leases.beginWrite();
      try {
        return await syncWorker.recoverFromEpochChange(parsed.data?.backupDestDir);
      } catch (err) {
        return handleDomainError(err, reply);
      } finally {
        leases.endWrite();
      }
    });

    server.get('/api/sync/conflicts', async () => ({
      conflicts: syncWorker.listConflicts(),
    }));

    server.post('/api/sync/conflicts/:id/resolve', async (request, reply) => {
      const { id } = request.params as { id: string };
      const schema = z.object({
        choice: z.enum(['keep_remote', 'keep_mine', 'merged']),
        mergedData: z.record(z.string(), z.unknown()).optional(),
      });
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      return runWrite(reply, () =>
        syncWorker.resolveConflict(id, parsed.data.choice, parsed.data.mergedData),
      );
    });

    server.post('/api/blobs/:sha256/download', async (request, reply) => {
      const { sha256 } = request.params as { sha256: string };
      try {
        assertValidSha256(sha256);
      } catch {
        return reply.code(422).send({ error: 'INVALID_SHA256' });
      }
      const res = await syncWorker.downloadBlobFromRemote(sha256);
      if (!res.ok) {
        const status = res.reason === 'REMOTE_BLOB_NOT_UPLOADED_YET' ? 404 : 502;
        return reply.code(status).send({ error: res.reason });
      }
      return res;
    });

    server.post('/api/cache/prune-blobs', async (request, reply) => {
      const schema = z
        .object({
          maxCacheBytes: z.number().int().min(0).optional(),
          pruneAllVerified: z.boolean().optional(),
          pinnedSha256s: z.array(z.string()).optional(),
          openDocumentId: z.string().nullable().optional(),
        })
        .optional();
      const parsed = schema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(422).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      return runWrite(reply, () => syncWorker.pruneLocalBlobCache(parsed.data ?? {}));
    });
  }
}
