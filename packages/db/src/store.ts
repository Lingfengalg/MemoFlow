import { ulid } from 'ulid';
import {
  applyTopicAction,
  buildHeatmapSummary,
  buildPostponePreview,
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
  rateFsrsCard,
  type ActivityEventType,
  type AlgorithmConfigSnapshot,
  type CardSubtype,
  type ComposedDailyQueue,
  type DailyBudgetConfig,
  type DocumentExt,
  type ExerciseStatus,
  type FsrsCardSnapshot,
  type FsrsRatingValue,
  type HeatmapSummary,
  type LinkRelation,
  type NodeStatus,
  type NodeType,
  type PostponePlanPreview,
  type QueueMode,
  type QueueNodeCandidate,
  type RawActivityEvent,
  type SyncMutation,
  type TopicReviewAction,
  type TopicStatus,
} from '@memoflow/core';
import type { MemoFlowDatabase } from './connection.js';
import type { BlobStore } from './blob-store.js';
import {
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
  runIdempotentCommand,
  type CommandOutcome,
} from './receipts.js';
import {
  enqueueOutboxEnvelopeInTx,
  getLocalBaseOpId,
  pickAllowedSyncFields,
} from './sync-capture.js';

export interface AppSettings {
  studyTz: string;
  cutoffHour: number;
  dailyBudget: DailyBudgetConfig;
  dailyStreakTarget: number;
  activityWeights: Record<ActivityEventType, number>;
}

export interface TrackRow {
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

export interface ChapterRow {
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

export interface DocumentRow {
  id: string;
  track_id: string | null;
  title: string;
  file_ext: DocumentExt;
  blob_sha256: string;
  total_pages: number;
  outline_json: string | null;
  deleted_at: number | null;
  size_bytes?: number;
  mime_type?: string;
  last_page?: number;
  local_present?: number;
}

export interface NodeRow {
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

export interface ReadingAnchorRow {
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

export interface NodeLinkRow {
  id: string;
  from_node_id: string;
  to_node_id: string;
  relation: LinkRelation;
  note: string;
  deleted_at: number | null;
}

export interface PostponePreviewStored {
  previewId: string;
  preview: PostponePlanPreview;
  guards: Record<string, { lastReviewId: string | null; oldPostponeUntil: number | null }>;
}

export interface PostponeBatchRecord {
  batchId: string;
  appliedAt: number;
  moves: Array<{
    nodeId: string;
    oldPostponeUntil: number | null;
    newPostponeUntil: number;
    lastReviewIdAtApply: string | null;
  }>;
}

function slugify(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii.length > 0 ? ascii : `track-${ulid().slice(-6).toLowerCase()}`;
}

export class MemoFlowStore {
  public readonly deviceId: string;

  constructor(
    public readonly handle: MemoFlowDatabase,
    public readonly blobStore: BlobStore,
  ) {
    this.deviceId = this.ensureBootstrapped();
  }

  private get db() {
    return this.handle.db;
  }

  private ensureBootstrapped(): string {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // 1. Ensure device_id
      const devRow = this.db
        .prepare(`SELECT value_json FROM local_state WHERE key = 'device_id'`)
        .get() as { value_json: string } | undefined;
      let deviceId: string;
      if (devRow) {
        deviceId = JSON.parse(devRow.value_json) as string;
      } else {
        deviceId = `dev_${ulid()}`;
        this.db
          .prepare(`INSERT INTO local_state(key, value_json) VALUES ('device_id', ?)`)
          .run(JSON.stringify(deviceId));
      }

      // 2. Seed immutable default algorithm_configs
      const insertCfg = this.db.prepare(
        `INSERT OR IGNORE INTO algorithm_configs(id, library_version, params_json) VALUES (?, ?, ?)`,
      );
      for (const cfg of [DEFAULT_ITEM_FSRS_CONFIG, DEFAULT_EXERCISE_FSRS_CONFIG]) {
        insertCfg.run(cfg.id, cfg.library_version, JSON.stringify(cfg.params));
      }

      // 3. Seed default app_settings
      const insertSetting = this.db.prepare(
        `INSERT OR IGNORE INTO app_settings(key, value_json) VALUES (?, ?)`,
      );
      insertSetting.run('study_tz', JSON.stringify(DEFAULT_STUDY_TZ));
      insertSetting.run('cutoff_hour', JSON.stringify(DEFAULT_STUDY_CUTOFF_HOUR));
      insertSetting.run('daily_budget', JSON.stringify(DEFAULT_DAILY_BUDGET));
      insertSetting.run('daily_streak_target', JSON.stringify(DEFAULT_DAILY_STREAK_TARGET));
      insertSetting.run('activity_weights', JSON.stringify(DEFAULT_ACTIVITY_WEIGHTS));

      this.db.exec('COMMIT;');
      return deviceId;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  // ==================== Settings ====================

  public getSettings(): AppSettings {
    const rows = this.db
      .prepare('SELECT key, value_json FROM app_settings')
      .all() as Array<{ key: string; value_json: string }>;
    const map = new Map(rows.map((r) => [r.key, JSON.parse(r.value_json)]));
    return {
      studyTz: (map.get('study_tz') as string | undefined) ?? DEFAULT_STUDY_TZ,
      cutoffHour: (map.get('cutoff_hour') as number | undefined) ?? DEFAULT_STUDY_CUTOFF_HOUR,
      dailyBudget: (map.get('daily_budget') as DailyBudgetConfig | undefined) ?? { ...DEFAULT_DAILY_BUDGET },
      dailyStreakTarget:
        (map.get('daily_streak_target') as number | undefined) ?? DEFAULT_DAILY_STREAK_TARGET,
      activityWeights: {
        ...DEFAULT_ACTIVITY_WEIGHTS,
        ...((map.get('activity_weights') as Partial<Record<ActivityEventType, number>> | undefined) ?? {}),
      },
    };
  }

  public updateSettings(opId: string, patch: Partial<AppSettings>): CommandOutcome<AppSettings> {
    return runIdempotentCommand(this.db, opId, 'settings.update', patch, () => {
      const upsert = this.db.prepare(
        `INSERT INTO app_settings(key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      );
      const updatedKeys: string[] = [];
      if (patch.studyTz !== undefined) {
        // Validate IANA timezone
        new Intl.DateTimeFormat('en-CA', { timeZone: patch.studyTz }).format(new Date());
        upsert.run('study_tz', JSON.stringify(patch.studyTz));
        updatedKeys.push('study_tz');
      }
      if (patch.cutoffHour !== undefined) {
        if (!Number.isInteger(patch.cutoffHour) || patch.cutoffHour < 0 || patch.cutoffHour > 12) {
          throw new DomainValidationError('cutoffHour must be an integer between 0 and 12');
        }
        upsert.run('cutoff_hour', JSON.stringify(patch.cutoffHour));
        updatedKeys.push('cutoff_hour');
      }
      if (patch.dailyBudget !== undefined) {
        upsert.run('daily_budget', JSON.stringify(patch.dailyBudget));
        updatedKeys.push('daily_budget');
      }
      if (patch.dailyStreakTarget !== undefined) {
        if (patch.dailyStreakTarget < 1 || patch.dailyStreakTarget > 500) {
          throw new DomainValidationError('dailyStreakTarget must be 1..500');
        }
        upsert.run('daily_streak_target', JSON.stringify(patch.dailyStreakTarget));
        updatedKeys.push('daily_streak_target');
      }
      if (patch.activityWeights !== undefined) {
        const merged = { ...this.getSettings().activityWeights, ...patch.activityWeights };
        upsert.run('activity_weights', JSON.stringify(merged));
        updatedKeys.push('activity_weights');
      }
      if (updatedKeys.length > 0) {
        const mutations: SyncMutation[] = updatedKeys.map((key) => {
          const row = this.db.prepare('SELECT key, value_json FROM app_settings WHERE key = ?').get(key) as {
            key: string;
            value_json: string;
          };
          return {
            kind: 'app_setting',
            op: 'upsert',
            id: key,
            base_op_id: getLocalBaseOpId(this.db, 'app_setting', key),
            data: { key: row.key, value_json: row.value_json },
          };
        });
        enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, mutations);
      }
      return this.getSettings();
    });
  }

  // ==================== Tracks ====================

  public listTracks() {
    const tracks = this.db
      .prepare(`SELECT * FROM tracks WHERE deleted_at IS NULL ORDER BY sort_order ASC, id ASC`)
      .all() as unknown as TrackRow[];

    return tracks.map((t) => {
      const stats = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN type = 'topic' THEN 1 ELSE 0 END) AS topics_total,
             SUM(CASE WHEN type = 'topic' AND status IN ('understood', 'digested') THEN 1 ELSE 0 END) AS topics_done,
             SUM(CASE WHEN type = 'exercise' AND status = 'active' THEN 1 ELSE 0 END) AS exercises_active,
             SUM(CASE WHEN type = 'exercise' AND status = 'locked' THEN 1 ELSE 0 END) AS exercises_locked,
             SUM(CASE WHEN type = 'item' AND status = 'active' THEN 1 ELSE 0 END) AS items_active,
             SUM(CASE WHEN type = 'item' AND status = 'draft' THEN 1 ELSE 0 END) AS items_draft
           FROM nodes
           WHERE track_id = ? AND deleted_at IS NULL`,
        )
        .get(t.id) as Record<string, number | null>;
      const docs = this.db
        .prepare(`SELECT count(*) AS c FROM documents WHERE track_id = ? AND deleted_at IS NULL`)
        .get(t.id) as { c: number };
      return {
        ...t,
        stats: {
          topicsTotal: Number(stats.topics_total ?? 0),
          topicsDone: Number(stats.topics_done ?? 0),
          exercisesActive: Number(stats.exercises_active ?? 0),
          exercisesLocked: Number(stats.exercises_locked ?? 0),
          itemsActive: Number(stats.items_active ?? 0),
          itemsDraft: Number(stats.items_draft ?? 0),
          documentsCount: Number(docs.c ?? 0),
        },
      };
    });
  }

  public createTrack(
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
  ): CommandOutcome<TrackRow> {
    return runIdempotentCommand(this.db, opId, 'track.create', input, () => {
      const name = input.name.trim();
      if (!name) throw new DomainValidationError('Track name cannot be empty');
      const id = input.id ?? `trk_${ulid()}`;
      const slug = input.slug?.trim() ? input.slug.trim() : slugify(name);
      const color = input.color ?? '#30a14e';
      const desc = input.description ?? '';
      const prio = input.defaultPriority ?? 75;
      const retention = input.fsrsRetention ?? null;
      const sortOrder = input.sortOrder ?? 0;

      const conflict = this.db
        .prepare(`SELECT id FROM tracks WHERE slug = ? AND deleted_at IS NULL`)
        .get(slug);
      if (conflict) {
        throw new DomainConflictError(`Track slug '${slug}' already exists.`);
      }

      this.db
        .prepare(
          `INSERT INTO tracks(id, name, slug, color, description, default_priority, fsrs_retention, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, name, slug, color, desc, prio, retention, sortOrder);

      const created = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as unknown as TrackRow;
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, [
        {
          kind: 'track',
          op: 'upsert',
          id,
          base_op_id: null,
          data: pickAllowedSyncFields('track', created as unknown as Record<string, unknown>),
        },
      ]);
      return created;
    });
  }

  public updateTrack(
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
  ): CommandOutcome<TrackRow> {
    return runIdempotentCommand(this.db, opId, 'track.update', { id, patch }, () => {
      const existing = this.db
        .prepare('SELECT * FROM tracks WHERE id = ? AND deleted_at IS NULL')
        .get(id) as unknown as TrackRow | undefined;
      if (!existing) throw new DomainNotFoundError(`Track '${id}' not found`);

      this.db
        .prepare(
          `UPDATE tracks
           SET name = ?, color = ?, description = ?, default_priority = ?, fsrs_retention = ?, sort_order = ?
           WHERE id = ?`,
        )
        .run(
          patch.name?.trim() ?? existing.name,
          patch.color ?? existing.color,
          patch.description ?? existing.description,
          patch.defaultPriority ?? existing.default_priority,
          patch.fsrsRetention !== undefined ? patch.fsrsRetention : existing.fsrs_retention,
          patch.sortOrder ?? existing.sort_order,
          id,
        );
      const updated = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as unknown as TrackRow;
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, [
        {
          kind: 'track',
          op: 'upsert',
          id,
          base_op_id: getLocalBaseOpId(this.db, 'track', id),
          data: pickAllowedSyncFields('track', updated as unknown as Record<string, unknown>),
        },
      ]);
      return updated;
    });
  }

  public deleteTrack(opId: string, id: string, nowMs: number = Date.now()): CommandOutcome<{ deleted: true; id: string }> {
    return runIdempotentCommand(this.db, opId, 'track.delete', { id }, () => {
      const existing = this.db
        .prepare('SELECT id FROM tracks WHERE id = ? AND deleted_at IS NULL')
        .get(id);
      if (!existing) throw new DomainNotFoundError(`Track '${id}' not found`);

      const liveNodes = (
        this.db.prepare('SELECT count(*) AS c FROM nodes WHERE track_id = ? AND deleted_at IS NULL').get(id) as {
          c: number;
        }
      ).c;
      const liveChapters = (
        this.db
          .prepare('SELECT count(*) AS c FROM chapters WHERE track_id = ? AND deleted_at IS NULL')
          .get(id) as { c: number }
      ).c;
      if (liveNodes > 0 || liveChapters > 0) {
        throw new DomainConflictError(
          `Cannot delete track '${id}' while it still has live references.`,
          { liveNodes, liveChapters },
        );
      }
      this.db.prepare('UPDATE tracks SET deleted_at = ? WHERE id = ?').run(nowMs, id);
      const deletedRow = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as Record<string, unknown>;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'track',
            op: 'delete',
            id,
            base_op_id: getLocalBaseOpId(this.db, 'track', id),
            data: pickAllowedSyncFields('track', deletedRow),
          },
        ],
        nowMs,
      );
      return { deleted: true, id };
    });
  }

  // ==================== Chapters ====================

  public listChapters(trackId: string) {
    const chapters = this.db
      .prepare(
        `SELECT * FROM chapters WHERE track_id = ? AND deleted_at IS NULL ORDER BY sort_order ASC, id ASC`,
      )
      .all(trackId) as unknown as ChapterRow[];

    return chapters.map((ch) => {
      const stats = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN type = 'topic' THEN 1 ELSE 0 END) AS topics_total,
             SUM(CASE WHEN type = 'topic' AND status IN ('understood','digested') THEN 1 ELSE 0 END) AS topics_understood,
             SUM(CASE WHEN type = 'exercise' AND status = 'active' THEN 1 ELSE 0 END) AS exercises_active,
             SUM(CASE WHEN type = 'exercise' AND status = 'locked' THEN 1 ELSE 0 END) AS exercises_locked,
             SUM(CASE WHEN type = 'item' AND status = 'active' THEN 1 ELSE 0 END) AS items_active
           FROM nodes
           WHERE chapter_id = ? AND deleted_at IS NULL`,
        )
        .get(ch.id) as Record<string, number | null>;
      return {
        ...ch,
        stats: {
          topicsTotal: Number(stats.topics_total ?? 0),
          topicsUnderstood: Number(stats.topics_understood ?? 0),
          exercisesActive: Number(stats.exercises_active ?? 0),
          exercisesLocked: Number(stats.exercises_locked ?? 0),
          itemsActive: Number(stats.items_active ?? 0),
        },
      };
    });
  }

  public createChapter(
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
  ): CommandOutcome<ChapterRow> {
    return runIdempotentCommand(this.db, opId, 'chapter.create', input, () => {
      const title = input.title.trim();
      if (!title) throw new DomainValidationError('Chapter title cannot be empty');
      const track = this.db
        .prepare('SELECT id FROM tracks WHERE id = ? AND deleted_at IS NULL')
        .get(input.trackId);
      if (!track) throw new DomainNotFoundError(`Track '${input.trackId}' not found`);

      if (input.parentChapterId) {
        const parent = this.db
          .prepare('SELECT track_id FROM chapters WHERE id = ? AND deleted_at IS NULL')
          .get(input.parentChapterId) as { track_id: string } | undefined;
        if (!parent || parent.track_id !== input.trackId) {
          throw new DomainValidationError('parentChapterId must belong to the same track');
        }
      }

      if (input.documentId) {
        const doc = this.db
          .prepare('SELECT total_pages FROM documents WHERE id = ? AND deleted_at IS NULL')
          .get(input.documentId) as { total_pages: number } | undefined;
        if (!doc) throw new DomainNotFoundError(`Document '${input.documentId}' not found`);
        if (input.pageStart !== undefined && input.pageStart !== null && input.pageStart > doc.total_pages) {
          throw new DomainValidationError(`pageStart (${input.pageStart}) exceeds document total_pages (${doc.total_pages})`);
        }
        if (input.pageEnd !== undefined && input.pageEnd !== null && input.pageEnd > doc.total_pages) {
          throw new DomainValidationError(`pageEnd (${input.pageEnd}) exceeds document total_pages (${doc.total_pages})`);
        }
      }

      const id = input.id ?? `ch_${ulid()}`;
      const maxOrder = (
        this.db
          .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM chapters WHERE track_id = ? AND deleted_at IS NULL')
          .get(input.trackId) as { m: number }
      ).m;

      this.db
        .prepare(
          `INSERT INTO chapters(id, track_id, title, parent_chapter_id, sort_order, document_id, page_start, page_end)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.trackId,
          title,
          input.parentChapterId ?? null,
          input.sortOrder ?? maxOrder + 1,
          input.documentId ?? null,
          input.pageStart ?? null,
          input.pageEnd ?? null,
        );

      const created = this.db.prepare('SELECT * FROM chapters WHERE id = ?').get(id) as unknown as ChapterRow;
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, [
        {
          kind: 'chapter',
          op: 'upsert',
          id,
          base_op_id: null,
          data: pickAllowedSyncFields('chapter', created as unknown as Record<string, unknown>),
        },
      ]);
      return created;
    });
  }

  public importChaptersFromToc(
    opId: string,
    input: {
      trackId: string;
      documentId: string;
      entries: Array<{ title: string; pageStart: number; pageEnd: number }>;
    },
  ): CommandOutcome<ChapterRow[]> {
    return runIdempotentCommand(this.db, opId, 'chapter.import_toc', input, () => {
      const track = this.db
        .prepare('SELECT id FROM tracks WHERE id = ? AND deleted_at IS NULL')
        .get(input.trackId);
      if (!track) throw new DomainNotFoundError(`Track '${input.trackId}' not found`);
      const doc = this.db
        .prepare('SELECT total_pages FROM documents WHERE id = ? AND deleted_at IS NULL')
        .get(input.documentId) as { total_pages: number } | undefined;
      if (!doc) throw new DomainNotFoundError(`Document '${input.documentId}' not found`);

      const maxOrder = (
        this.db
          .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM chapters WHERE track_id = ? AND deleted_at IS NULL')
          .get(input.trackId) as { m: number }
      ).m;

      const created: ChapterRow[] = [];
      let order = maxOrder + 1;
      for (const entry of input.entries) {
        const title = entry.title.trim();
        if (!title) continue;
        const pStart = Math.max(1, Math.min(entry.pageStart, doc.total_pages));
        const pEnd = Math.max(pStart, Math.min(entry.pageEnd, doc.total_pages));
        const id = `ch_${ulid()}`;
        this.db
          .prepare(
            `INSERT INTO chapters(id, track_id, title, parent_chapter_id, sort_order, document_id, page_start, page_end)
             VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
          )
          .run(id, input.trackId, title, order++, input.documentId, pStart, pEnd);
        created.push(this.db.prepare('SELECT * FROM chapters WHERE id = ?').get(id) as unknown as ChapterRow);
      }
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        created.map((ch) => ({
          kind: 'chapter',
          op: 'upsert',
          id: ch.id,
          base_op_id: null,
          data: pickAllowedSyncFields('chapter', ch as unknown as Record<string, unknown>),
        })),
      );
      return created;
    });
  }

  // ==================== Documents & Anchors ====================

  public ingestDocument(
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
  ): CommandOutcome<DocumentRow> {
    // Store blob atomically BEFORE DB transaction so DB never references a missing blob
    const stored = this.blobStore.putBuffer(input.bytes);
    const receiptPayload = {
      id: input.id,
      trackId: input.trackId ?? null,
      title: input.title,
      fileExt: input.fileExt,
      mimeType: input.mimeType,
      blobSha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
      totalPages: input.totalPages ?? 1,
    };

    return runIdempotentCommand(this.db, opId, 'document.ingest', receiptPayload, () => {
      const title = input.title.trim();
      if (!title) throw new DomainValidationError('Document title cannot be empty');
      if (input.trackId) {
        const trk = this.db
          .prepare('SELECT id FROM tracks WHERE id = ? AND deleted_at IS NULL')
          .get(input.trackId);
        if (!trk) throw new DomainNotFoundError(`Track '${input.trackId}' not found`);
      }

      this.db
        .prepare(`INSERT OR IGNORE INTO blobs(sha256, size_bytes, mime_type) VALUES (?, ?, ?)`)
        .run(stored.sha256, stored.sizeBytes, input.mimeType);

      this.db
        .prepare(
          `INSERT INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at)
           VALUES (?, 1, NULL, ?)
           ON CONFLICT(sha256) DO UPDATE SET local_present = 1, last_accessed_at = excluded.last_accessed_at`,
        )
        .run(stored.sha256, nowMs);

      const id = input.id ?? `doc_${ulid()}`;
      const totalPages = Math.max(1, input.totalPages ?? 1);
      const outlineJson = input.outline !== undefined ? JSON.stringify(input.outline) : null;

      this.db
        .prepare(
          `INSERT INTO documents(id, track_id, title, file_ext, blob_sha256, total_pages, outline_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.trackId ?? null, title, input.fileExt, stored.sha256, totalPages, outlineJson);

      this.db
        .prepare(`INSERT OR IGNORE INTO local_reader(document_id, last_page) VALUES (?, 1)`)
        .run(id);

      const rawDoc = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as Record<string, unknown>;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'blob_meta',
            op: 'append',
            id: stored.sha256,
            data: {
              sha256: stored.sha256,
              size_bytes: stored.sizeBytes,
              mime_type: input.mimeType,
            },
          },
          {
            kind: 'document',
            op: 'upsert',
            id,
            base_op_id: null,
            data: pickAllowedSyncFields('document', rawDoc),
          },
        ],
        nowMs,
      );

      return this.getDocument(id)!;
    });
  }

  public listDocuments(trackId?: string): DocumentRow[] {
    const sql = trackId
      ? `SELECT d.*, b.size_bytes, b.mime_type, COALESCE(lr.last_page, 1) AS last_page, COALESCE(lbc.local_present, 0) AS local_present
         FROM documents d
         JOIN blobs b ON b.sha256 = d.blob_sha256
         LEFT JOIN local_reader lr ON lr.document_id = d.id
         LEFT JOIN local_blob_cache lbc ON lbc.sha256 = d.blob_sha256
         WHERE d.deleted_at IS NULL AND d.track_id = ?
         ORDER BY d.id DESC`
      : `SELECT d.*, b.size_bytes, b.mime_type, COALESCE(lr.last_page, 1) AS last_page, COALESCE(lbc.local_present, 0) AS local_present
         FROM documents d
         JOIN blobs b ON b.sha256 = d.blob_sha256
         LEFT JOIN local_reader lr ON lr.document_id = d.id
         LEFT JOIN local_blob_cache lbc ON lbc.sha256 = d.blob_sha256
         WHERE d.deleted_at IS NULL
         ORDER BY d.id DESC`;
    return (trackId ? this.db.prepare(sql).all(trackId) : this.db.prepare(sql).all()) as unknown as DocumentRow[];
  }

  public getDocument(id: string): DocumentRow | null {
    const row = this.db
      .prepare(
        `SELECT d.*, b.size_bytes, b.mime_type, COALESCE(lr.last_page, 1) AS last_page, COALESCE(lbc.local_present, 0) AS local_present
         FROM documents d
         JOIN blobs b ON b.sha256 = d.blob_sha256
         LEFT JOIN local_reader lr ON lr.document_id = d.id
         LEFT JOIN local_blob_cache lbc ON lbc.sha256 = d.blob_sha256
         WHERE d.id = ? AND d.deleted_at IS NULL`,
      )
      .get(id) as unknown as DocumentRow | undefined;
    return row ?? null;
  }

  public updateDocumentMeta(
    opId: string,
    docId: string,
    patch: { totalPages?: number; outline?: unknown; title?: string; trackId?: string | null },
  ): CommandOutcome<DocumentRow> {
    return runIdempotentCommand(this.db, opId, 'document.update_meta', { docId, patch }, () => {
      const existing = this.getDocument(docId);
      if (!existing) throw new DomainNotFoundError(`Document '${docId}' not found`);
      const nextPages = patch.totalPages !== undefined ? Math.max(1, patch.totalPages) : existing.total_pages;
      const nextOutline = patch.outline !== undefined ? JSON.stringify(patch.outline) : existing.outline_json;
      const nextTitle = patch.title?.trim() ?? existing.title;
      const nextTrack = patch.trackId !== undefined ? patch.trackId : existing.track_id;

      this.db
        .prepare(`UPDATE documents SET total_pages = ?, outline_json = ?, title = ?, track_id = ? WHERE id = ?`)
        .run(nextPages, nextOutline, nextTitle, nextTrack, docId);
      const rawDoc = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as Record<string, unknown>;
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, [
        {
          kind: 'document',
          op: 'upsert',
          id: docId,
          base_op_id: getLocalBaseOpId(this.db, 'document', docId),
          data: pickAllowedSyncFields('document', rawDoc),
        },
      ]);
      return this.getDocument(docId)!;
    });
  }

  public setReaderLastPage(documentId: string, lastPage: number): { documentId: string; lastPage: number } {
    const doc = this.getDocument(documentId);
    if (!doc) throw new DomainNotFoundError(`Document '${documentId}' not found`);
    const clamped = Math.max(1, Math.min(Math.round(lastPage), doc.total_pages));
    this.db
      .prepare(
        `INSERT INTO local_reader(document_id, last_page) VALUES (?, ?)
         ON CONFLICT(document_id) DO UPDATE SET last_page = excluded.last_page`,
      )
      .run(documentId, clamped);
    return { documentId, lastPage: clamped };
  }

  public createReadingAnchor(
    opId: string,
    input: {
      id?: string;
      documentId: string;
      pageNumber?: number | null;
      rect?: unknown;
      selectedText?: string;
      surroundingText?: string;
      cropPngBytes?: Uint8Array | null;
      userQuestion?: string;
      setActive?: boolean;
    },
    nowMs: number = Date.now(),
  ): CommandOutcome<ReadingAnchorRow> {
    let cropSha: string | null = null;
    let cropSize = 0;
    if (input.cropPngBytes && input.cropPngBytes.byteLength > 0) {
      const stored = this.blobStore.putBuffer(input.cropPngBytes, 15 * 1024 * 1024);
      cropSha = stored.sha256;
      cropSize = stored.sizeBytes;
    }

    const receiptPayload = {
      id: input.id,
      documentId: input.documentId,
      pageNumber: input.pageNumber ?? null,
      rect: input.rect ?? null,
      selectedText: input.selectedText ?? '',
      cropSha,
      userQuestion: input.userQuestion ?? '',
      setActive: Boolean(input.setActive),
    };

    return runIdempotentCommand(this.db, opId, 'anchor.create', receiptPayload, () => {
      const doc = this.getDocument(input.documentId);
      if (!doc) throw new DomainNotFoundError(`Document '${input.documentId}' not found`);
      if (input.pageNumber !== undefined && input.pageNumber !== null) {
        if (input.pageNumber < 1 || input.pageNumber > doc.total_pages) {
          throw new DomainValidationError(`pageNumber ${input.pageNumber} out of range 1..${doc.total_pages}`);
        }
      }

      if (cropSha) {
        this.db
          .prepare(`INSERT OR IGNORE INTO blobs(sha256, size_bytes, mime_type) VALUES (?, ?, 'image/png')`)
          .run(cropSha, cropSize);
        this.db
          .prepare(
            `INSERT INTO local_blob_cache(sha256, local_present, remote_verified_at, last_accessed_at)
             VALUES (?, 1, NULL, ?)
             ON CONFLICT(sha256) DO UPDATE SET local_present = 1, last_accessed_at = excluded.last_accessed_at`,
          )
          .run(cropSha, nowMs);
      }

      const id = input.id ?? `anc_${ulid()}`;
      const rectJson = input.rect !== undefined && input.rect !== null ? JSON.stringify(input.rect) : null;
      const surrounding = (input.surroundingText ?? '').slice(0, 2000);

      this.db
        .prepare(
          `INSERT INTO reading_anchors(id, document_id, page_number, rect_json, selected_text, surrounding_text, crop_blob_sha256, user_question, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.documentId,
          input.pageNumber ?? null,
          rectJson,
          input.selectedText ?? '',
          surrounding,
          cropSha,
          input.userQuestion ?? '',
          nowMs,
        );

      if (input.setActive) {
        this.db
          .prepare(
            `INSERT INTO local_state(key, value_json) VALUES ('active_anchor_id', ?)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
          )
          .run(JSON.stringify(id));
      }

      const createdAnchor = this.db
        .prepare('SELECT * FROM reading_anchors WHERE id = ?')
        .get(id) as unknown as ReadingAnchorRow;
      const anchorMutations: SyncMutation[] = [];
      if (cropSha) {
        anchorMutations.push({
          kind: 'blob_meta',
          op: 'append',
          id: cropSha,
          data: { sha256: cropSha, size_bytes: cropSize, mime_type: 'image/png' },
        });
      }
      anchorMutations.push({
        kind: 'reading_anchor',
        op: 'upsert',
        id,
        base_op_id: null,
        data: pickAllowedSyncFields('reading_anchor', createdAnchor as unknown as Record<string, unknown>),
      });
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, anchorMutations, nowMs);
      return createdAnchor;
    });
  }

  public getActiveAnchor(): (ReadingAnchorRow & { document_title: string; file_ext: string }) | null {
    const ptr = this.db
      .prepare(`SELECT value_json FROM local_state WHERE key = 'active_anchor_id'`)
      .get() as { value_json: string } | undefined;
    if (!ptr) return null;
    const anchorId = JSON.parse(ptr.value_json) as string | null;
    if (!anchorId) return null;
    const row = this.db
      .prepare(
        `SELECT a.*, d.title AS document_title, d.file_ext
         FROM reading_anchors a
         JOIN documents d ON d.id = a.document_id
         WHERE a.id = ? AND a.deleted_at IS NULL AND d.deleted_at IS NULL`,
      )
      .get(anchorId) as unknown as (ReadingAnchorRow & { document_title: string; file_ext: string }) | undefined;
    return row ?? null;
  }

  public clearActiveAnchor(): void {
    this.db.prepare(`DELETE FROM local_state WHERE key = 'active_anchor_id'`).run();
  }

  public listAnchors(documentId?: string, pageNumber?: number): ReadingAnchorRow[] {
    if (documentId && pageNumber !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM reading_anchors WHERE document_id = ? AND page_number = ? AND deleted_at IS NULL ORDER BY created_at DESC`,
        )
        .all(documentId, pageNumber) as unknown as ReadingAnchorRow[];
    }
    if (documentId) {
      return this.db
        .prepare(`SELECT * FROM reading_anchors WHERE document_id = ? AND deleted_at IS NULL ORDER BY created_at DESC`)
        .all(documentId) as unknown as ReadingAnchorRow[];
    }
    return this.db
      .prepare(`SELECT * FROM reading_anchors WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 50`)
      .all() as unknown as ReadingAnchorRow[];
  }

  // ==================== Nodes & Links ====================

  private getOrCreateFsrsConfigForNode(nodeType: 'item' | 'exercise', trackId: string): AlgorithmConfigSnapshot {
    const base = nodeType === 'item' ? DEFAULT_ITEM_FSRS_CONFIG : DEFAULT_EXERCISE_FSRS_CONFIG;
    const track = this.db
      .prepare('SELECT fsrs_retention FROM tracks WHERE id = ?')
      .get(trackId) as { fsrs_retention: number | null } | undefined;
    const retention = track?.fsrs_retention ?? base.params.request_retention;
    if (Math.abs(retention - base.params.request_retention) < 1e-6) {
      return base;
    }
    const rTag = Math.round(retention * 100);
    const cfgId = `fsrs6-${nodeType}-r${rTag}-v1`;
    const cfg: AlgorithmConfigSnapshot = {
      id: cfgId,
      library_version: LOCKED_FSRS_LIBRARY_VERSION,
      params: {
        ...base.params,
        request_retention: retention,
        w: LOCKED_FSRS6_WEIGHTS,
        enable_fuzz: false,
      },
    };
    this.db
      .prepare(`INSERT OR IGNORE INTO algorithm_configs(id, library_version, params_json) VALUES (?, ?, ?)`)
      .run(cfg.id, cfg.library_version, JSON.stringify(cfg.params));
    return cfg;
  }

  private reevaluateLockedExerciseInTx(exerciseId: string, nowMs: number): boolean {
    const ex = this.db
      .prepare(`SELECT id, type, status, fsrs_json, created_at FROM nodes WHERE id = ? AND deleted_at IS NULL`)
      .get(exerciseId) as
      | { id: string; type: NodeType; status: ExerciseStatus; fsrs_json: string | null; created_at: number }
      | undefined;
    if (!ex || ex.type !== 'exercise' || ex.status !== 'locked') return false;

    const prereqRows = this.db
      .prepare(
        `SELECT l.from_node_id AS topic_id, n.status, n.deleted_at
         FROM node_links l
         JOIN nodes n ON n.id = l.from_node_id
         WHERE l.to_node_id = ? AND l.relation = 'prerequisite' AND l.deleted_at IS NULL`,
      )
      .all(exerciseId) as Array<{ topic_id: string; status: TopicStatus; deleted_at: number | null }>;

    const evalRes = evaluateExerciseUnlock(
      ex.status,
      prereqRows.map((p) => ({
        topicId: p.topic_id,
        status: p.status,
        deleted: p.deleted_at !== null,
      })),
    );
    if (!evalRes.unlocked) return false;

    const fsrsJson = ex.fsrs_json ?? JSON.stringify(createInitialFsrsCard(ex.created_at));
    this.db
      .prepare(`UPDATE nodes SET status = 'active', fsrs_json = ?, due_at = COALESCE(due_at, ?) WHERE id = ?`)
      .run(fsrsJson, nowMs, exerciseId);
    return true;
  }

  public createNode(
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
  ): CommandOutcome<NodeRow> {
    return runIdempotentCommand(this.db, opId, 'node.create', input, () => {
      const title = input.title.trim();
      if (!title) throw new DomainValidationError('Node title cannot be empty');

      const track = this.db
        .prepare('SELECT id, default_priority FROM tracks WHERE id = ? AND deleted_at IS NULL')
        .get(input.trackId) as { id: string; default_priority: number } | undefined;
      if (!track) throw new DomainNotFoundError(`Track '${input.trackId}' not found`);

      if (input.chapterId) {
        const ch = this.db
          .prepare('SELECT track_id FROM chapters WHERE id = ? AND deleted_at IS NULL')
          .get(input.chapterId) as { track_id: string } | undefined;
        if (!ch || ch.track_id !== input.trackId) {
          throw new DomainValidationError('chapterId must belong to the same track');
        }
      }

      let inheritedPriority = track.default_priority;
      if (input.parentId) {
        const parent = this.db
          .prepare('SELECT track_id, priority FROM nodes WHERE id = ? AND deleted_at IS NULL')
          .get(input.parentId) as { track_id: string; priority: number } | undefined;
        if (!parent || parent.track_id !== input.trackId) {
          throw new DomainValidationError('parentId must belong to the same track');
        }
        inheritedPriority = parent.priority;
      }

      const id = input.id ?? `nod_${ulid()}`;
      const priority = input.priority ?? inheritedPriority;
      const tagsJson = JSON.stringify(input.tags ?? []);

      // Validate prerequisite topics if exercise
      const prereqIds = Array.from(new Set(input.prerequisiteTopicIds ?? []));
      let status: NodeStatus;
      let fsrsJson: string | null = null;
      let dueAt: number | null = nowMs;

      if (input.type === 'topic') {
        status = 'active';
      } else if (input.type === 'item') {
        if (input.asDraft) {
          status = 'draft';
          dueAt = null;
        } else {
          status = 'active';
          fsrsJson = JSON.stringify(createInitialFsrsCard(nowMs));
        }
      } else {
        // Exercise
        const prereqItems: Array<{ topicId: string; status: TopicStatus; deleted: boolean }> = [];
        for (const tid of prereqIds) {
          const tRow = this.db
            .prepare(`SELECT id, type, track_id, status, deleted_at FROM nodes WHERE id = ?`)
            .get(tid) as
            | { id: string; type: NodeType; track_id: string; status: TopicStatus; deleted_at: number | null }
            | undefined;
          if (!tRow || tRow.deleted_at !== null || tRow.type !== 'topic' || tRow.track_id !== input.trackId) {
            throw new DomainValidationError(
              `Prerequisite '${tid}' must be a live Topic in the same track '${input.trackId}'`,
            );
          }
          prereqItems.push({ topicId: tRow.id, status: tRow.status, deleted: false });
        }
        const evalUnlock = evaluateExerciseUnlock('locked', prereqItems);
        status = evalUnlock.nextStatus;
        if (status === 'active') {
          fsrsJson = JSON.stringify(createInitialFsrsCard(nowMs));
          dueAt = nowMs;
        } else {
          dueAt = null;
        }
      }

      this.db
        .prepare(
          `INSERT INTO nodes(
            id, type, track_id, chapter_id, parent_id, document_id, origin_anchor_id,
            title, content_md, answer_md, card_subtype, source_url, source_code_ref,
            tags_json, priority, status, due_at, fsrs_json, ai_audit_note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.type,
          input.trackId,
          input.chapterId ?? null,
          input.parentId ?? null,
          input.documentId ?? null,
          input.originAnchorId ?? null,
          title,
          input.contentMd ?? '',
          input.answerMd ?? '',
          input.cardSubtype ?? (input.type === 'item' ? 'qa' : null),
          input.sourceUrl ?? null,
          input.sourceCodeRef ?? null,
          tagsJson,
          priority,
          status,
          dueAt,
          fsrsJson,
          input.aiAuditNote ?? '',
          nowMs,
        );

      // Insert prerequisite links for exercise
      const createdLinks: NodeLinkRow[] = [];
      if (input.type === 'exercise' && prereqIds.length > 0) {
        const insLink = this.db.prepare(
          `INSERT INTO node_links(id, from_node_id, to_node_id, relation, note) VALUES (?, ?, ?, 'prerequisite', '')`,
        );
        for (const tid of prereqIds) {
          const lid = `lnk_${ulid()}`;
          insLink.run(lid, tid, id);
          createdLinks.push(this.db.prepare('SELECT * FROM node_links WHERE id = ?').get(lid) as unknown as NodeLinkRow);
        }
      }

      // Record extract activity (+1) if confirmed saved extract/anchor沉淀
      let createdActivity: Record<string, unknown> | null = null;
      if (input.isExtract) {
        const settings = this.getSettings();
        const studyDayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
        const actId = `act_${ulid()}`;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO activity_events(
               id, source_command_id, event_type, node_id, track_id, device_id,
               created_at, study_day_key, study_tz, score, duration_sec
             ) VALUES (?, ?, 'extract_or_anchor', ?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(
            actId,
            opId,
            id,
            input.trackId,
            this.deviceId,
            nowMs,
            studyDayKey,
            settings.studyTz,
            settings.activityWeights.extract_or_anchor,
          );
        createdActivity =
          (this.db.prepare('SELECT * FROM activity_events WHERE id = ?').get(actId) as Record<string, unknown> | undefined) ??
          null;
      }

      const createdNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as unknown as NodeRow;
      const nodeMutations: SyncMutation[] = [
        {
          kind: 'node',
          op: 'upsert',
          id,
          base_op_id: null,
          data: pickAllowedSyncFields('node', createdNode as unknown as Record<string, unknown>),
        },
        ...createdLinks.map(
          (lnk): SyncMutation => ({
            kind: 'node_link',
            op: 'upsert',
            id: lnk.id,
            base_op_id: null,
            data: pickAllowedSyncFields('node_link', lnk as unknown as Record<string, unknown>),
          }),
        ),
      ];
      if (createdActivity) {
        nodeMutations.push({
          kind: 'activity_event',
          op: 'append',
          id: String(createdActivity.id),
          data: createdActivity,
        });
      }
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, nodeMutations, nowMs);

      return createdNode;
    });
  }

  public listNodes(filters: {
    trackId?: string;
    chapterId?: string;
    type?: NodeType;
    status?: NodeStatus;
    leechOnly?: boolean;
    limit?: number;
  } = {}): NodeRow[] {
    const clauses: string[] = ['deleted_at IS NULL'];
    const args: Array<string | number> = [];

    if (filters.trackId) {
      clauses.push('track_id = ?');
      args.push(filters.trackId);
    }
    if (filters.chapterId) {
      clauses.push('chapter_id = ?');
      args.push(filters.chapterId);
    }
    if (filters.type) {
      clauses.push('type = ?');
      args.push(filters.type);
    }
    if (filters.status) {
      clauses.push('status = ?');
      args.push(filters.status);
    }
    if (filters.leechOnly) {
      clauses.push('is_leech = 1');
    }
    const limit = Math.max(1, Math.min(filters.limit ?? 200, 1000));
    args.push(limit);

    const sql = `SELECT * FROM nodes WHERE ${clauses.join(' AND ')} ORDER BY priority DESC, created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args) as unknown as NodeRow[];
  }

  public getNodeDetail(id: string) {
    const node = this.db
      .prepare('SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL')
      .get(id) as unknown as NodeRow | undefined;
    if (!node) return null;

    const prerequisites = this.db
      .prepare(
        `SELECT l.id AS link_id, n.id, n.title, n.status, n.chapter_id, n.document_id
         FROM node_links l
         JOIN nodes n ON n.id = l.from_node_id
         WHERE l.to_node_id = ? AND l.relation = 'prerequisite' AND l.deleted_at IS NULL AND n.deleted_at IS NULL`,
      )
      .all(id);

    const unlocksExercises = this.db
      .prepare(
        `SELECT l.id AS link_id, n.id, n.title, n.status, n.source_code_ref
         FROM node_links l
         JOIN nodes n ON n.id = l.to_node_id
         WHERE l.from_node_id = ? AND l.relation = 'prerequisite' AND l.deleted_at IS NULL AND n.deleted_at IS NULL`,
      )
      .all(id);

    const wrongCauses = this.db
      .prepare(
        `SELECT l.id AS link_id, l.note, n.id AS topic_id, n.title AS topic_title, n.status AS topic_status
         FROM node_links l
         JOIN nodes n ON n.id = l.to_node_id
         WHERE l.from_node_id = ? AND l.relation = 'wrong_cause' AND l.deleted_at IS NULL AND n.deleted_at IS NULL`,
      )
      .all(id);

    const anchor = node.origin_anchor_id
      ? (this.db
          .prepare('SELECT * FROM reading_anchors WHERE id = ? AND deleted_at IS NULL')
          .get(node.origin_anchor_id) as unknown as ReadingAnchorRow | undefined) ?? null
      : null;

    return {
      ...node,
      prerequisites,
      unlocksExercises,
      wrongCauses,
      originAnchor: anchor,
    };
  }

  public updateNode(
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
  ): CommandOutcome<NodeRow> {
    return runIdempotentCommand(this.db, opId, 'node.update', { id, patch }, () => {
      const existing = this.db
        .prepare('SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(id) as unknown as NodeRow | undefined;
      if (!existing) throw new DomainNotFoundError(`Node '${id}' not found`);

      if (patch.chapterId) {
        const ch = this.db
          .prepare('SELECT track_id FROM chapters WHERE id = ? AND deleted_at IS NULL')
          .get(patch.chapterId) as { track_id: string } | undefined;
        if (!ch || ch.track_id !== existing.track_id) {
          throw new DomainValidationError('chapterId must belong to the same track');
        }
      }

      const nextStatus = patch.status ?? existing.status;
      let nextFsrs = existing.fsrs_json;
      let nextDue = existing.due_at;
      if ((existing.type === 'item' || existing.type === 'exercise') && nextStatus === 'active') {
        if (!nextFsrs) nextFsrs = JSON.stringify(createInitialFsrsCard(existing.created_at));
        if (nextDue === null) nextDue = nowMs;
      }

      this.db
        .prepare(
          `UPDATE nodes
           SET title = ?, content_md = ?, answer_md = ?, chapter_id = ?, priority = ?,
               status = ?, card_subtype = ?, source_url = ?, source_code_ref = ?,
               tags_json = ?, a_factor = ?, ai_audit_note = ?, fsrs_json = ?, due_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.title?.trim() ?? existing.title,
          patch.contentMd ?? existing.content_md,
          patch.answerMd ?? existing.answer_md,
          patch.chapterId !== undefined ? patch.chapterId : existing.chapter_id,
          patch.priority ?? existing.priority,
          nextStatus,
          patch.cardSubtype !== undefined ? patch.cardSubtype : existing.card_subtype,
          patch.sourceUrl !== undefined ? patch.sourceUrl : existing.source_url,
          patch.sourceCodeRef !== undefined ? patch.sourceCodeRef : existing.source_code_ref,
          patch.tags ? JSON.stringify(patch.tags) : existing.tags_json,
          patch.aFactor ?? existing.a_factor,
          patch.aiAuditNote ?? existing.ai_audit_note,
          nextFsrs,
          nextDue,
          id,
        );

      const updatedNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as unknown as NodeRow;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node',
            op: 'upsert',
            id,
            base_op_id: getLocalBaseOpId(this.db, 'node', id),
            data: pickAllowedSyncFields('node', updatedNode as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return updatedNode;
    });
  }

  public deleteNode(opId: string, id: string, nowMs: number = Date.now()): CommandOutcome<{ deleted: true; id: string }> {
    return runIdempotentCommand(this.db, opId, 'node.delete', { id }, () => {
      const existing = this.db
        .prepare('SELECT id, type FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(id) as { id: string; type: NodeType } | undefined;
      if (!existing) throw new DomainNotFoundError(`Node '${id}' not found`);

      this.db.prepare('UPDATE nodes SET deleted_at = ? WHERE id = ?').run(nowMs, id);

      // If a prerequisite Topic was deleted, re-evaluate downstream locked exercises
      if (existing.type === 'topic') {
        const downstream = this.db
          .prepare(
            `SELECT to_node_id FROM node_links WHERE from_node_id = ? AND relation = 'prerequisite' AND deleted_at IS NULL`,
          )
          .all(id) as Array<{ to_node_id: string }>;
        for (const d of downstream) {
          this.reevaluateLockedExerciseInTx(d.to_node_id, nowMs);
        }
      }
      const deletedNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Record<string, unknown>;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node',
            op: 'delete',
            id,
            base_op_id: getLocalBaseOpId(this.db, 'node', id),
            data: pickAllowedSyncFields('node', deletedNode),
          },
        ],
        nowMs,
      );
      return { deleted: true, id };
    });
  }

  public restoreNode(opId: string, id: string, nowMs: number = Date.now()): CommandOutcome<NodeRow> {
    return runIdempotentCommand(this.db, opId, 'node.restore', { id }, () => {
      const existing = this.db
        .prepare('SELECT * FROM nodes WHERE id = ?')
        .get(id) as unknown as NodeRow | undefined;
      if (!existing) throw new DomainNotFoundError(`Node '${id}' not found`);
      if (existing.deleted_at === null) {
        return existing;
      }
      this.db.prepare('UPDATE nodes SET deleted_at = NULL WHERE id = ?').run(id);
      const restored = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as unknown as NodeRow;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node',
            op: 'restore',
            id,
            base_op_id: getLocalBaseOpId(this.db, 'node', id),
            data: pickAllowedSyncFields('node', restored as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return restored;
    });
  }

  public addNodeLink(
    opId: string,
    input: { fromNodeId: string; toNodeId: string; relation: LinkRelation; note?: string },
    nowMs: number = Date.now(),
  ): CommandOutcome<{ link: NodeLinkRow; unlockedExercise: boolean }> {
    return runIdempotentCommand(this.db, opId, 'link.add', input, () => {
      const from = this.db
        .prepare('SELECT id, type, track_id, status FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(input.fromNodeId) as { id: string; type: NodeType; track_id: string; status: NodeStatus } | undefined;
      const to = this.db
        .prepare('SELECT id, type, track_id, status FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(input.toNodeId) as { id: string; type: NodeType; track_id: string; status: NodeStatus } | undefined;
      if (!from || !to) throw new DomainNotFoundError('Source or target node not found');

      if (input.relation === 'prerequisite') {
        if (from.type !== 'topic' || to.type !== 'exercise' || from.track_id !== to.track_id) {
          throw new DomainValidationError('prerequisite link must be same-track Topic -> Exercise');
        }
      } else if (input.relation === 'wrong_cause') {
        if (from.type !== 'exercise' || to.type !== 'topic') {
          throw new DomainValidationError('wrong_cause link must be Exercise -> Topic');
        }
      }

      const id = `lnk_${ulid()}`;
      this.db
        .prepare(
          `INSERT INTO node_links(id, from_node_id, to_node_id, relation, note) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, input.fromNodeId, input.toNodeId, input.relation, input.note ?? '');

      const unlockedExercise =
        input.relation === 'prerequisite' ? this.reevaluateLockedExerciseInTx(input.toNodeId, nowMs) : false;

      const link = this.db.prepare('SELECT * FROM node_links WHERE id = ?').get(id) as unknown as NodeLinkRow;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node_link',
            op: 'upsert',
            id: link.id,
            base_op_id: null,
            data: pickAllowedSyncFields('node_link', link as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return { link, unlockedExercise };
    });
  }

  public manualUnlockExercise(
    opId: string,
    exerciseId: string,
    nowMs: number = Date.now(),
  ): CommandOutcome<NodeRow> {
    return runIdempotentCommand(this.db, opId, 'exercise.manual_unlock', { exerciseId }, () => {
      const ex = this.db
        .prepare('SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(exerciseId) as unknown as NodeRow | undefined;
      if (!ex || ex.type !== 'exercise') {
        throw new DomainNotFoundError(`Exercise '${exerciseId}' not found`);
      }
      if (ex.status === 'locked') {
        const fsrsJson = ex.fsrs_json ?? JSON.stringify(createInitialFsrsCard(ex.created_at));
        this.db
          .prepare(`UPDATE nodes SET status = 'active', fsrs_json = ?, due_at = COALESCE(due_at, ?) WHERE id = ?`)
          .run(fsrsJson, nowMs, exerciseId);
      }
      const updatedEx = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(exerciseId) as unknown as NodeRow;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node',
            op: 'upsert',
            id: exerciseId,
            base_op_id: getLocalBaseOpId(this.db, 'node', exerciseId),
            data: pickAllowedSyncFields('node', updatedEx as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return updatedEx;
    });
  }

  // ==================== Queue, Reviews & Backtrack ====================

  private getProcessedTodaySets(studyDayKey: string): {
    processedNodeIds: Set<string>;
    processedCountByType: { item: number; topic: number; exercise: number };
  } {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.node_id, n.type
         FROM review_logs r
         JOIN nodes n ON n.id = r.node_id
         WHERE r.study_day_key = ?`,
      )
      .all(studyDayKey) as Array<{ node_id: string; type: NodeType }>;

    const processedNodeIds = new Set<string>();
    const counts = { item: 0, topic: 0, exercise: 0 };
    for (const r of rows) {
      processedNodeIds.add(r.node_id);
      counts[r.type] += 1;
    }
    return { processedNodeIds, processedCountByType: counts };
  }

  private getExtraBudgetForDay(studyDayKey: string): Partial<DailyBudgetConfig> {
    const row = this.db
      .prepare('SELECT value_json FROM local_state WHERE key = ?')
      .get(`extra_budget::${studyDayKey}`) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as Partial<DailyBudgetConfig>) : {};
  }

  public addExtraDailyBudget(
    opId: string,
    nodeType: NodeType,
    delta: number,
    nowMs: number = Date.now(),
  ): CommandOutcome<Partial<DailyBudgetConfig>> {
    return runIdempotentCommand(this.db, opId, 'queue.extra_budget', { nodeType, delta }, () => {
      if (!Number.isInteger(delta) || delta < 1 || delta > 100) {
        throw new DomainValidationError('Extra budget delta must be integer 1..100');
      }
      const settings = this.getSettings();
      const dayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
      const current = this.getExtraBudgetForDay(dayKey);
      const updated = { ...current, [nodeType]: (current[nodeType] ?? 0) + delta };
      this.db
        .prepare(
          `INSERT INTO local_state(key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(`extra_budget::${dayKey}`, JSON.stringify(updated));
      return updated;
    });
  }

  private loadAllQueueCandidates(): QueueNodeCandidate[] {
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE deleted_at IS NULL`)
      .all() as unknown as NodeRow[];
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      track_id: r.track_id,
      chapter_id: r.chapter_id,
      title: r.title,
      priority: r.priority,
      priority_boost: r.priority_boost,
      boost_expires_at: r.boost_expires_at,
      status: r.status,
      due_at: r.due_at,
      postpone_until: r.postpone_until,
      fsrs: r.fsrs_json ? (JSON.parse(r.fsrs_json) as FsrsCardSnapshot) : null,
      deleted_at: r.deleted_at,
    }));
  }

  public getTodayQueue(options: {
    mode?: QueueMode;
    trackId?: string;
    currentChapterId?: string | null;
    nowMs?: number;
  } = {}): ComposedDailyQueue & {
    hydratedNodes: Record<string, ReturnType<MemoFlowStore['getNodeDetail']>>;
    draftsCount: number;
    leechCount: number;
  } {
    const nowMs = options.nowMs ?? Date.now();
    const settings = this.getSettings();
    const todayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
    const { processedNodeIds, processedCountByType } = this.getProcessedTodaySets(todayKey);
    const extraBudget = this.getExtraBudgetForDay(todayKey);

    let candidates = this.loadAllQueueCandidates();
    if (options.trackId) {
      candidates = candidates.filter((c) => c.track_id === options.trackId);
    }

    // Determine next chapter for continuity boost if currentChapterId is set
    let nextChapterId: string | null = null;
    if (options.currentChapterId) {
      const curCh = this.db
        .prepare('SELECT track_id, sort_order FROM chapters WHERE id = ? AND deleted_at IS NULL')
        .get(options.currentChapterId) as { track_id: string; sort_order: number } | undefined;
      if (curCh) {
        const nxt = this.db
          .prepare(
            `SELECT id FROM chapters WHERE track_id = ? AND sort_order > ? AND deleted_at IS NULL ORDER BY sort_order ASC LIMIT 1`,
          )
          .get(curCh.track_id, curCh.sort_order) as { id: string } | undefined;
        nextChapterId = nxt?.id ?? null;
      }
    }

    const composed = composeDailyQueue({
      nodes: candidates,
      nowMs,
      timeZone: settings.studyTz,
      cutoffHour: settings.cutoffHour,
      mode: options.mode ?? 'mixed',
      budget: settings.dailyBudget,
      extraBudget,
      processedNodeIdsToday: processedNodeIds,
      processedCountByTypeToday: processedCountByType,
      currentChapterId: options.currentChapterId ?? null,
      nextChapterId,
      fsrsConfigByNodeType: {
        item: DEFAULT_ITEM_FSRS_CONFIG,
        exercise: DEFAULT_EXERCISE_FSRS_CONFIG,
      },
    });

    const hydratedNodes: Record<string, ReturnType<MemoFlowStore['getNodeDetail']>> = {};
    for (const q of composed.queue) {
      hydratedNodes[q.nodeId] = this.getNodeDetail(q.nodeId);
    }

    const draftsCount = (
      this.db
        .prepare(`SELECT count(*) AS c FROM nodes WHERE type = 'item' AND status = 'draft' AND deleted_at IS NULL`)
        .get() as { c: number }
    ).c;
    const leechCount = (
      this.db
        .prepare(`SELECT count(*) AS c FROM nodes WHERE is_leech = 1 AND status = 'active' AND deleted_at IS NULL`)
        .get() as { c: number }
    ).c;

    return {
      ...composed,
      hydratedNodes,
      draftsCount: Number(draftsCount),
      leechCount: Number(leechCount),
    };
  }

  public submitReview(
    opId: string,
    input: {
      nodeId: string;
      action: 'fsrs_rate' | TopicReviewAction;
      rating?: FsrsRatingValue;
      effortMode?: 'solo' | 'guided';
      elapsedMs?: number;
    },
    nowMs: number = Date.now(),
  ): CommandOutcome<{
    node: NodeRow;
    reviewLogId: string;
    unlockedExerciseIds: string[];
    activityScoreEarned: number;
  }> {
    return runIdempotentCommand(this.db, opId, 'queue.review', input, () => {
      const node = this.db
        .prepare('SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(input.nodeId) as unknown as NodeRow | undefined;
      if (!node) throw new DomainNotFoundError(`Node '${input.nodeId}' not found`);

      const settings = this.getSettings();
      const studyDayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
      const elapsedMs = Math.max(0, Math.round(input.elapsedMs ?? 0));
      const reviewLogId = `rev_${ulid()}`;
      const unlockedExerciseIds: string[] = [];
      let activityScoreEarned = 0;
      const syncMutations: SyncMutation[] = [];

      if (input.action === 'fsrs_rate') {
        if (node.type !== 'item' && node.type !== 'exercise') {
          throw new DomainValidationError('fsrs_rate is only valid for Item or Exercise nodes');
        }
        if (node.status !== 'active') {
          throw new DomainValidationError(`Cannot review ${node.type} in status '${node.status}'`);
        }
        if (!input.rating || ![1, 2, 3, 4].includes(input.rating)) {
          throw new DomainValidationError('rating must be 1..4');
        }

        const cfg = this.getOrCreateFsrsConfigForNode(node.type, node.track_id);
        syncMutations.push({
          kind: 'algorithm_config',
          op: 'append',
          id: cfg.id,
          data: {
            id: cfg.id,
            library_version: cfg.library_version,
            params_json: JSON.stringify(cfg.params),
          },
        });
        const currentCard = node.fsrs_json
          ? (JSON.parse(node.fsrs_json) as FsrsCardSnapshot)
          : createInitialFsrsCard(node.created_at);
        const wasRelearning = currentCard.state === 3;
        const stepped = rateFsrsCard(currentCard, nowMs, input.rating, cfg);
        const leechFlag = isCardLeech(stepped.card) ? 1 : 0;

        this.db
          .prepare(
            `INSERT INTO review_logs(
               id, node_id, device_id, reviewed_at, study_day_key, study_tz,
               action, rating, elapsed_ms, algorithm_config_id, inputs_json
             ) VALUES (?, ?, ?, ?, ?, ?, 'fsrs_rate', ?, ?, ?, ?)`,
          )
          .run(
            reviewLogId,
            node.id,
            this.deviceId,
            nowMs,
            studyDayKey,
            settings.studyTz,
            input.rating,
            elapsedMs,
            cfg.id,
            JSON.stringify({ effortMode: input.effortMode ?? 'solo', wasRelearning }),
          );

        const revRow = this.db
          .prepare('SELECT * FROM review_logs WHERE id = ?')
          .get(reviewLogId) as Record<string, unknown>;
        syncMutations.push({
          kind: 'review_log',
          op: 'append',
          id: reviewLogId,
          data: revRow,
        });

        this.db
          .prepare(
            `UPDATE nodes
             SET fsrs_json = ?, due_at = ?, postpone_until = NULL, reps = ?, lapses = ?, is_leech = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(stepped.card),
            stepped.card.due_ms,
            stepped.card.reps,
            stepped.card.lapses,
            leechFlag,
            node.id,
          );

        // Mutually exclusive activity event per Section 3.3
        let eventType: ActivityEventType | null = null;
        if (node.type === 'item') {
          if (input.rating >= 3) {
            eventType = wasRelearning ? 'review_item_recover' : 'review_item_pass';
          }
        } else {
          // Exercise: guided review counts as solve_exercise_guided (+3); solo pass (>=3) counts as solve_exercise_solo (+5)
          if (input.effortMode === 'guided') {
            eventType = 'solve_exercise_guided';
          } else if (input.rating >= 3) {
            eventType = 'solve_exercise_solo';
          }
        }

        if (eventType) {
          activityScoreEarned = settings.activityWeights[eventType];
          const actId = `act_${ulid()}`;
          this.db
            .prepare(
              `INSERT OR IGNORE INTO activity_events(
                 id, source_command_id, event_type, node_id, track_id, device_id,
                 created_at, study_day_key, study_tz, score, duration_sec
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              actId,
              opId,
              eventType,
              node.id,
              node.track_id,
              this.deviceId,
              nowMs,
              studyDayKey,
              settings.studyTz,
              activityScoreEarned,
              Math.round(elapsedMs / 1000),
            );
          const actRow = this.db
            .prepare('SELECT * FROM activity_events WHERE id = ?')
            .get(actId) as Record<string, unknown> | undefined;
          if (actRow) {
            syncMutations.push({
              kind: 'activity_event',
              op: 'append',
              id: actId,
              data: actRow,
            });
          }
        }
      } else {
        // Topic reading action
        if (node.type !== 'topic') {
          throw new DomainValidationError(`Action '${input.action}' is only valid for Topic nodes`);
        }
        if (node.status === 'suspended' || node.status === 'digested') {
          throw new DomainValidationError(`Cannot review Topic in status '${node.status}'`);
        }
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

        this.db
          .prepare(
            `INSERT INTO review_logs(
               id, node_id, device_id, reviewed_at, study_day_key, study_tz,
               action, rating, elapsed_ms, algorithm_config_id, inputs_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, '{}')`,
          )
          .run(reviewLogId, node.id, this.deviceId, nowMs, studyDayKey, settings.studyTz, input.action, elapsedMs);

        const revRow = this.db
          .prepare('SELECT * FROM review_logs WHERE id = ?')
          .get(reviewLogId) as Record<string, unknown>;
        syncMutations.push({
          kind: 'review_log',
          op: 'append',
          id: reviewLogId,
          data: revRow,
        });

        this.db
          .prepare(
            `UPDATE nodes
             SET status = ?, interval_days = ?, due_at = ?, postpone_until = NULL, reps = reps + 1
             WHERE id = ?`,
          )
          .run(topicRes.status, topicRes.interval_days, topicRes.due_at, node.id);

        if (topicRes.earnsAdvanceScore) {
          activityScoreEarned = settings.activityWeights.advance_topic;
          const actId = `act_${ulid()}`;
          this.db
            .prepare(
              `INSERT OR IGNORE INTO activity_events(
                 id, source_command_id, event_type, node_id, track_id, device_id,
                 created_at, study_day_key, study_tz, score, duration_sec
               ) VALUES (?, ?, 'advance_topic', ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              actId,
              opId,
              node.id,
              node.track_id,
              this.deviceId,
              nowMs,
              studyDayKey,
              settings.studyTz,
              activityScoreEarned,
              Math.round(elapsedMs / 1000),
            );
          const actRow = this.db
            .prepare('SELECT * FROM activity_events WHERE id = ?')
            .get(actId) as Record<string, unknown> | undefined;
          if (actRow) {
            syncMutations.push({
              kind: 'activity_event',
              op: 'append',
              id: actId,
              data: actRow,
            });
          }
        }

        if (topicRes.shouldCheckDownstreamUnlock) {
          const downstream = this.db
            .prepare(
              `SELECT to_node_id FROM node_links WHERE from_node_id = ? AND relation = 'prerequisite' AND deleted_at IS NULL`,
            )
            .all(node.id) as Array<{ to_node_id: string }>;
          for (const d of downstream) {
            if (this.reevaluateLockedExerciseInTx(d.to_node_id, nowMs)) {
              unlockedExerciseIds.push(d.to_node_id);
            }
          }
        }
      }

      // Append-only sync envelope: never carries CAS node content mutation so text conflicts never block reviews
      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, syncMutations, nowMs);

      const updatedNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(node.id) as unknown as NodeRow;
      return {
        node: updatedNode,
        reviewLogId,
        unlockedExerciseIds,
        activityScoreEarned,
      };
    });
  }

  public backtrackExercise(
    opId: string,
    input: {
      exerciseId: string;
      topicIds: string[];
      wrongCauseNote?: string;
      draftCard?: { title: string; contentMd: string; answerMd: string; cardSubtype?: CardSubtype } | null;
    },
    nowMs: number = Date.now(),
  ): CommandOutcome<{ boostedTopicIds: string[]; draftNodeId: string | null }> {
    return runIdempotentCommand(this.db, opId, 'exercise.backtrack', input, () => {
      const ex = this.db
        .prepare('SELECT id, type, track_id, chapter_id FROM nodes WHERE id = ? AND deleted_at IS NULL')
        .get(input.exerciseId) as
        | { id: string; type: NodeType; track_id: string; chapter_id: string | null }
        | undefined;
      if (!ex || ex.type !== 'exercise') {
        throw new DomainNotFoundError(`Exercise '${input.exerciseId}' not found`);
      }

      const boostExpiresAt = nowMs + 7 * 86_400_000;
      const boostedTopicIds: string[] = [];
      const backtrackMutations: SyncMutation[] = [];

      for (const tid of Array.from(new Set(input.topicIds))) {
        const topic = this.db
          .prepare('SELECT id, type FROM nodes WHERE id = ? AND deleted_at IS NULL')
          .get(tid) as { id: string; type: NodeType } | undefined;
        if (!topic || topic.type !== 'topic') continue;

        // Refresh boost to 15 (does NOT stack) and pull Topic back to active due now
        this.db
          .prepare(
            `UPDATE nodes
             SET status = 'active', postpone_until = NULL, due_at = ?, priority_boost = 15, boost_expires_at = ?
             WHERE id = ?`,
          )
          .run(nowMs, boostExpiresAt, tid);

        const updatedTopic = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(tid) as Record<string, unknown>;
        backtrackMutations.push({
          kind: 'node',
          op: 'upsert',
          id: tid,
          base_op_id: getLocalBaseOpId(this.db, 'node', tid),
          data: pickAllowedSyncFields('node', updatedTopic),
        });

        const existingLink = this.db
          .prepare(
            `SELECT id FROM node_links WHERE from_node_id = ? AND to_node_id = ? AND relation = 'wrong_cause' AND deleted_at IS NULL`,
          )
          .get(ex.id, tid) as { id: string } | undefined;

        this.db
          .prepare(
            `INSERT INTO node_links(id, from_node_id, to_node_id, relation, note)
             VALUES (?, ?, ?, 'wrong_cause', ?)
             ON CONFLICT(from_node_id, to_node_id, relation) WHERE deleted_at IS NULL
             DO UPDATE SET note = excluded.note`,
          )
          .run(`lnk_${ulid()}`, ex.id, tid, input.wrongCauseNote ?? '');

        const savedLink = this.db
          .prepare(
            `SELECT * FROM node_links WHERE from_node_id = ? AND to_node_id = ? AND relation = 'wrong_cause' AND deleted_at IS NULL`,
          )
          .get(ex.id, tid) as Record<string, unknown>;
        backtrackMutations.push({
          kind: 'node_link',
          op: 'upsert',
          id: String(savedLink.id),
          base_op_id: existingLink ? getLocalBaseOpId(this.db, 'node_link', existingLink.id) : null,
          data: pickAllowedSyncFields('node_link', savedLink),
        });

        boostedTopicIds.push(tid);
      }

      let draftNodeId: string | null = null;
      if (input.draftCard && input.draftCard.title.trim()) {
        draftNodeId = `nod_${ulid()}`;
        this.db
          .prepare(
            `INSERT INTO nodes(
               id, type, track_id, chapter_id, parent_id, title, content_md, answer_md,
               card_subtype, priority, status, ai_audit_note, created_at
             ) VALUES (?, 'item', ?, ?, ?, ?, ?, ?, ?, 85, 'draft', ?, ?)`,
          )
          .run(
            draftNodeId,
            ex.track_id,
            ex.chapter_id,
            ex.id,
            input.draftCard.title.trim(),
            input.draftCard.contentMd,
            input.draftCard.answerMd,
            input.draftCard.cardSubtype ?? 'qa',
            input.wrongCauseNote ? `错题反溯: ${input.wrongCauseNote}` : '错题反溯草稿卡',
            nowMs,
          );
        const draftRow = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(draftNodeId) as Record<string, unknown>;
        backtrackMutations.push({
          kind: 'node',
          op: 'upsert',
          id: draftNodeId,
          base_op_id: null,
          data: pickAllowedSyncFields('node', draftRow),
        });
      }

      enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, backtrackMutations, nowMs);

      return { boostedTopicIds, draftNodeId };
    });
  }

  // ==================== Draft Tray ====================

  public listDrafts(): NodeRow[] {
    return this.db
      .prepare(`SELECT * FROM nodes WHERE type = 'item' AND status = 'draft' AND deleted_at IS NULL ORDER BY created_at DESC`)
      .all() as unknown as NodeRow[];
  }

  public approveDraft(
    opId: string,
    nodeId: string,
    edits?: { title?: string; contentMd?: string; answerMd?: string; priority?: number; cardSubtype?: CardSubtype },
    nowMs: number = Date.now(),
  ): CommandOutcome<NodeRow> {
    return runIdempotentCommand(this.db, opId, 'draft.approve', { nodeId, edits }, () => {
      const draft = this.db
        .prepare(`SELECT * FROM nodes WHERE id = ? AND type = 'item' AND status = 'draft' AND deleted_at IS NULL`)
        .get(nodeId) as unknown as NodeRow | undefined;
      if (!draft) throw new DomainNotFoundError(`Draft item '${nodeId}' not found`);

      const initialFsrs = JSON.stringify(createInitialFsrsCard(draft.created_at));
      this.db
        .prepare(
          `UPDATE nodes
           SET title = ?, content_md = ?, answer_md = ?, priority = ?, card_subtype = ?,
               status = 'active', due_at = ?, fsrs_json = ?
           WHERE id = ?`,
        )
        .run(
          edits?.title?.trim() ?? draft.title,
          edits?.contentMd ?? draft.content_md,
          edits?.answerMd ?? draft.answer_md,
          edits?.priority ?? draft.priority,
          edits?.cardSubtype ?? draft.card_subtype,
          nowMs,
          initialFsrs,
          nodeId,
        );
      const approved = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId) as unknown as NodeRow;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node',
            op: 'upsert',
            id: nodeId,
            base_op_id: getLocalBaseOpId(this.db, 'node', nodeId),
            data: pickAllowedSyncFields('node', approved as unknown as Record<string, unknown>),
          },
        ],
        nowMs,
      );
      return approved;
    });
  }

  public discardDraft(opId: string, nodeId: string, nowMs: number = Date.now()): CommandOutcome<{ discarded: true; id: string }> {
    return runIdempotentCommand(this.db, opId, 'draft.discard', { nodeId }, () => {
      const draft = this.db
        .prepare(`SELECT id FROM nodes WHERE id = ? AND type = 'item' AND status = 'draft' AND deleted_at IS NULL`)
        .get(nodeId);
      if (!draft) throw new DomainNotFoundError(`Draft item '${nodeId}' not found`);
      this.db.prepare(`UPDATE nodes SET deleted_at = ? WHERE id = ?`).run(nowMs, nodeId);
      const discardedRow = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId) as Record<string, unknown>;
      enqueueOutboxEnvelopeInTx(
        this.db,
        this.deviceId,
        opId,
        [
          {
            kind: 'node',
            op: 'delete',
            id: nodeId,
            base_op_id: getLocalBaseOpId(this.db, 'node', nodeId),
            data: pickAllowedSyncFields('node', discardedRow),
          },
        ],
        nowMs,
      );
      return { discarded: true, id: nodeId };
    });
  }

  // ==================== Gentle Postpone Preview / Apply / Undo ====================

  private getLastReviewId(nodeId: string): string | null {
    const row = this.db
      .prepare(`SELECT id FROM review_logs WHERE node_id = ? ORDER BY reviewed_at DESC, id DESC LIMIT 1`)
      .get(nodeId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  public previewPostpone(nowMs: number = Date.now()): PostponePreviewStored {
    const settings = this.getSettings();
    const todayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
    const { processedNodeIds, processedCountByType } = this.getProcessedTodaySets(todayKey);
    const extra = this.getExtraBudgetForDay(todayKey);

    const remainingBudgetByType: Record<NodeType, number> = {
      item: Math.max(0, settings.dailyBudget.item + (extra.item ?? 0) - processedCountByType.item),
      topic: Math.max(0, settings.dailyBudget.topic + (extra.topic ?? 0) - processedCountByType.topic),
      exercise: Math.max(0, settings.dailyBudget.exercise + (extra.exercise ?? 0) - processedCountByType.exercise),
    };

    const preview = buildPostponePreview({
      nodes: this.loadAllQueueCandidates(),
      nowMs,
      timeZone: settings.studyTz,
      cutoffHour: settings.cutoffHour,
      remainingBudgetByType,
      processedNodeIdsToday: processedNodeIds,
    });

    const guards: PostponePreviewStored['guards'] = {};
    for (const mv of preview.moves) {
      guards[mv.nodeId] = {
        lastReviewId: this.getLastReviewId(mv.nodeId),
        oldPostponeUntil: mv.oldPostponeUntil,
      };
    }

    const stored: PostponePreviewStored = {
      previewId: `ppv_${ulid()}`,
      preview,
      guards,
    };

    // Preview does NOT mutate any business rows — only stores ephemeral local preview record
    this.db
      .prepare(
        `INSERT INTO local_state(key, value_json) VALUES ('postpone_preview_latest', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(JSON.stringify(stored));
    return stored;
  }

  public applyPostpone(
    opId: string,
    previewId: string,
    nowMs: number = Date.now(),
  ): CommandOutcome<{ batchId: string; appliedCount: number; skippedNodeIds: string[] }> {
    return runIdempotentCommand(this.db, opId, 'postpone.apply', { previewId }, () => {
      const row = this.db
        .prepare(`SELECT value_json FROM local_state WHERE key = 'postpone_preview_latest'`)
        .get() as { value_json: string } | undefined;
      if (!row) throw new DomainNotFoundError('No active postpone preview found');
      const stored = JSON.parse(row.value_json) as PostponePreviewStored;
      if (stored.previewId !== previewId) {
        throw new DomainConflictError('Postpone preview ID mismatch — please generate a fresh preview.');
      }
      if (nowMs > stored.preview.expiresAtMs) {
        throw new DomainConflictError('Postpone preview expired — please generate a fresh preview.');
      }

      const appliedMoves: PostponeBatchRecord['moves'] = [];
      const skippedNodeIds: string[] = [];

      for (const mv of stored.preview.moves) {
        const guard = stored.guards[mv.nodeId];
        const curNode = this.db
          .prepare('SELECT postpone_until, deleted_at FROM nodes WHERE id = ?')
          .get(mv.nodeId) as { postpone_until: number | null; deleted_at: number | null } | undefined;
        const curLastReview = this.getLastReviewId(mv.nodeId);

        if (
          !curNode ||
          curNode.deleted_at !== null ||
          !guard ||
          curLastReview !== guard.lastReviewId ||
          curNode.postpone_until !== guard.oldPostponeUntil
        ) {
          skippedNodeIds.push(mv.nodeId);
          continue;
        }

        // ONLY updates postpone_until — NEVER due_at, FSRS state, or activity_events!
        this.db.prepare('UPDATE nodes SET postpone_until = ? WHERE id = ?').run(mv.newPostponeUntil, mv.nodeId);
        appliedMoves.push({
          nodeId: mv.nodeId,
          oldPostponeUntil: mv.oldPostponeUntil,
          newPostponeUntil: mv.newPostponeUntil,
          lastReviewIdAtApply: curLastReview,
        });
      }

      const batchId = `ppb_${ulid()}`;
      const record: PostponeBatchRecord = {
        batchId,
        appliedAt: nowMs,
        moves: appliedMoves,
      };
      this.db
        .prepare(
          `INSERT INTO local_state(key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(`postpone_batch::${batchId}`, JSON.stringify(record));

      if (appliedMoves.length > 0) {
        const mutations: SyncMutation[] = appliedMoves.map((mv) => {
          const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(mv.nodeId) as Record<string, unknown>;
          return {
            kind: 'node',
            op: 'upsert',
            id: mv.nodeId,
            base_op_id: getLocalBaseOpId(this.db, 'node', mv.nodeId),
            data: pickAllowedSyncFields('node', row),
          };
        });
        enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, mutations, nowMs);
      }

      return { batchId, appliedCount: appliedMoves.length, skippedNodeIds };
    });
  }

  public undoPostpone(
    opId: string,
    batchId: string,
  ): CommandOutcome<{ batchId: string; restoredCount: number; skippedNodeIds: string[] }> {
    return runIdempotentCommand(this.db, opId, 'postpone.undo', { batchId }, () => {
      const row = this.db
        .prepare('SELECT value_json FROM local_state WHERE key = ?')
        .get(`postpone_batch::${batchId}`) as { value_json: string } | undefined;
      if (!row) throw new DomainNotFoundError(`Postpone batch '${batchId}' not found`);
      const batch = JSON.parse(row.value_json) as PostponeBatchRecord;

      let restoredCount = 0;
      const skippedNodeIds: string[] = [];

      const restoredIds: string[] = [];
      for (const mv of batch.moves) {
        const curNode = this.db
          .prepare('SELECT postpone_until, deleted_at FROM nodes WHERE id = ?')
          .get(mv.nodeId) as { postpone_until: number | null; deleted_at: number | null } | undefined;
        const curLastReview = this.getLastReviewId(mv.nodeId);

        if (
          !curNode ||
          curNode.deleted_at !== null ||
          curLastReview !== mv.lastReviewIdAtApply ||
          curNode.postpone_until !== mv.newPostponeUntil
        ) {
          skippedNodeIds.push(mv.nodeId);
          continue;
        }

        this.db.prepare('UPDATE nodes SET postpone_until = ? WHERE id = ?').run(mv.oldPostponeUntil, mv.nodeId);
        restoredCount += 1;
        restoredIds.push(mv.nodeId);
      }

      if (restoredIds.length > 0) {
        const mutations: SyncMutation[] = restoredIds.map((nid) => {
          const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(nid) as Record<string, unknown>;
          return {
            kind: 'node',
            op: 'upsert',
            id: nid,
            base_op_id: getLocalBaseOpId(this.db, 'node', nid),
            data: pickAllowedSyncFields('node', row),
          };
        });
        enqueueOutboxEnvelopeInTx(this.db, this.deviceId, opId, mutations);
      }

      return { batchId, restoredCount, skippedNodeIds };
    });
  }

  // ==================== Focus Chunks & Heatmap ====================

  public recordFocusChunk(
    opId: string,
    input: { sessionId: string; chunkIndex: number; trackId?: string | null; durationSec?: number },
    nowMs: number = Date.now(),
  ): CommandOutcome<{ recorded: boolean; score: number }> {
    const dedupSourceId = `focus::${input.sessionId}::${input.chunkIndex}`;
    return runIdempotentCommand(this.db, opId, 'focus.chunk', input, () => {
      const settings = this.getSettings();
      const studyDayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);
      const durationSec = Math.max(60, Math.min(input.durationSec ?? 900, 3600));
      const score = settings.activityWeights.focus_chunk;
      const actId = `act_${ulid()}`;
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO activity_events(
             id, source_command_id, event_type, node_id, track_id, device_id,
             created_at, study_day_key, study_tz, score, duration_sec
           ) VALUES (?, ?, 'focus_chunk', NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          actId,
          dedupSourceId,
          input.trackId ?? null,
          this.deviceId,
          nowMs,
          studyDayKey,
          settings.studyTz,
          score,
          durationSec,
        );
      if (Number(res.changes) > 0) {
        const actRow = this.db.prepare('SELECT * FROM activity_events WHERE id = ?').get(actId) as Record<string, unknown>;
        enqueueOutboxEnvelopeInTx(
          this.db,
          this.deviceId,
          opId,
          [{ kind: 'activity_event', op: 'append', id: actId, data: actRow }],
          nowMs,
        );
      }
      return { recorded: Number(res.changes) > 0, score: Number(res.changes) > 0 ? score : 0 };
    });
  }

  public getHeatmap(options: { trackId?: string | null; days?: number; nowMs?: number } = {}): HeatmapSummary {
    const nowMs = options.nowMs ?? Date.now();
    const settings = this.getSettings();
    const todayKey = computeStudyDayKey(nowMs, settings.studyTz, settings.cutoffHour);

    const events = this.db
      .prepare(
        `SELECT id, source_command_id, event_type, node_id, track_id, created_at, study_day_key, score, duration_sec
         FROM activity_events
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as RawActivityEvent[];

    return buildHeatmapSummary({
      allEvents: events,
      todayKey,
      numDays: options.days ?? 365,
      filterTrackId: options.trackId ?? null,
      dailyTarget: settings.dailyStreakTarget,
    });
  }

  // ==================== Export Bundle ====================

  public exportReadableBundle() {
    const tracks = this.listTracks();
    const chapters = this.db
      .prepare('SELECT * FROM chapters WHERE deleted_at IS NULL ORDER BY track_id, sort_order')
      .all();
    const documents = this.listDocuments();
    const nodes = this.db
      .prepare('SELECT * FROM nodes WHERE deleted_at IS NULL ORDER BY track_id, type, created_at')
      .all();
    const links = this.db.prepare('SELECT * FROM node_links WHERE deleted_at IS NULL').all();
    const reviewLogs = this.db.prepare('SELECT * FROM review_logs ORDER BY reviewed_at ASC').all();
    const activityEvents = this.db.prepare('SELECT * FROM activity_events ORDER BY created_at ASC').all();
    return {
      exportedAt: Date.now(),
      settings: this.getSettings(),
      tracks,
      chapters,
      documents,
      nodes,
      links,
      reviewLogs,
      activityEvents,
    };
  }
}
