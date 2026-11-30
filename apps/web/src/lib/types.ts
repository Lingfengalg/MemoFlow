import type {
  ActivityEventType,
  CardSubtype,
  ComposedDailyQueue,
  DailyBudgetConfig,
  DocumentExt,
  HeatmapSummary,
  NodeStatus,
  NodeType,
  PostponePlanPreview,
  QueueMode,
  SyncConflictBackupRecord,
  SyncStatusSnapshot,
} from '@memoflow/core';

export type { SyncConflictBackupRecord, SyncStatusSnapshot };

export interface EngineStatus {
  instanceId: string;
  protocolVersion: string;
  schemaVersion: number;
  engineVersion: string;
  searchBackend: string;
  sqliteVersion: string;
  activeLeases: number;
  mode: string;
}

export interface AppSettings {
  studyTz: string;
  cutoffHour: number;
  dailyBudget: DailyBudgetConfig;
  dailyStreakTarget: number;
  activityWeights: Record<ActivityEventType, number>;
}

export interface TrackItem {
  id: string;
  name: string;
  slug: string;
  color: string;
  description: string;
  default_priority: number;
  fsrs_retention: number | null;
  sort_order: number;
  stats: {
    topicsTotal: number;
    topicsDone: number;
    exercisesActive: number;
    exercisesLocked: number;
    itemsActive: number;
    itemsDraft: number;
    documentsCount: number;
  };
}

export interface ChapterItem {
  id: string;
  track_id: string;
  title: string;
  parent_chapter_id: string | null;
  sort_order: number;
  document_id: string | null;
  page_start: number | null;
  page_end: number | null;
  stats: {
    topicsTotal: number;
    topicsUnderstood: number;
    exercisesActive: number;
    exercisesLocked: number;
    itemsActive: number;
  };
}

export interface DocumentItem {
  id: string;
  track_id: string | null;
  title: string;
  file_ext: DocumentExt;
  blob_sha256: string;
  total_pages: number;
  outline_json: string | null;
  size_bytes?: number;
  mime_type?: string;
  last_page: number;
  local_present: number;
}

export interface ReadingAnchorItem {
  id: string;
  document_id: string;
  page_number: number | null;
  rect_json: string | null;
  selected_text: string;
  surrounding_text: string;
  crop_blob_sha256: string | null;
  user_question: string;
  created_at: number;
  document_title?: string;
  file_ext?: string;
}

export interface NodeItem {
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
  prerequisites?: Array<{ link_id: string; id: string; title: string; status: NodeStatus; chapter_id: string | null; document_id: string | null }>;
  unlocksExercises?: Array<{ link_id: string; id: string; title: string; status: NodeStatus; source_code_ref: string | null }>;
  wrongCauses?: Array<{ link_id: string; note: string; topic_id: string; topic_title: string; topic_status: NodeStatus }>;
  originAnchor?: ReadingAnchorItem | null;
}

export interface TodayQueuePayload extends ComposedDailyQueue {
  hydratedNodes: Record<string, NodeItem | null>;
  draftsCount: number;
  leechCount: number;
}

export interface PostponePreviewResponse {
  previewId: string;
  preview: PostponePlanPreview;
}

export interface SearchHit {
  id: string;
  type: NodeType;
  track_id: string;
  title: string;
  source_code_ref: string | null;
  status: NodeStatus;
  priority: number;
}

export type { HeatmapSummary, QueueMode, NodeType, NodeStatus, CardSubtype };
