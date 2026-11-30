export type NodeType = 'topic' | 'exercise' | 'item';

export type TopicStatus = 'active' | 'understood' | 'digested' | 'suspended';
export type ExerciseStatus = 'locked' | 'active' | 'suspended';
export type ItemStatus = 'draft' | 'active' | 'suspended';
export type NodeStatus = TopicStatus | ExerciseStatus | ItemStatus;

export type CardSubtype = 'qa' | 'cloze' | 'code_debug';
export type LinkRelation = 'prerequisite' | 'related' | 'wrong_cause';
export type DocumentExt = 'pdf' | 'md' | 'txt' | 'c' | 'h' | 'cpp';

export type FsrsRatingValue = 1 | 2 | 3 | 4;
export type FsrsStateValue = 0 | 1 | 2 | 3; // 0=New, 1=Learning, 2=Review, 3=Relearning

export type ReviewAction =
  | 'fsrs_rate'
  | 'topic_snooze'
  | 'topic_advance'
  | 'topic_understood'
  | 'topic_digest';

export interface FsrsParamsConfig {
  request_retention: number;
  maximum_interval: number;
  w: readonly number[];
  enable_fuzz: false;
  enable_short_term: boolean;
  learning_steps: readonly string[];
  relearning_steps: readonly string[];
}

export interface AlgorithmConfigSnapshot {
  id: string;
  library_version: string;
  params: FsrsParamsConfig;
}

export interface FsrsCardSnapshot {
  due_ms: number;
  stability: number;
  difficulty: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: FsrsStateValue;
  last_review_ms: number | null;
}

export interface FsrsReviewEvent {
  id: string;
  node_id: string;
  device_id: string;
  reviewed_at: number; // UTC Unix ms
  rating: FsrsRatingValue;
  algorithm_config_id: string;
}

export interface FsrsReplayResult {
  card: FsrsCardSnapshot;
  due_at: number;
  reps: number;
  lapses: number;
  is_leech: boolean;
  applied_event_ids: string[];
}

export interface ProtocolVersionInfo {
  protocol_version: string;
  schema_version: number;
  engine_version: string;
}

export const MEMOFLOW_PROTOCOL_VERSION = '1.0.0-phase0';
export const MEMOFLOW_SCHEMA_VERSION = 2;
export const MEMOFLOW_ENGINE_VERSION = '0.1.0';
export const DEFAULT_STUDY_TZ = 'Asia/Shanghai';
export const DEFAULT_STUDY_CUTOFF_HOUR = 4;
