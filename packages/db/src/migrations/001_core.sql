-- 001_core.sql: MemoFlow core domain tables, receipts, and local state (STRICT tables)
CREATE TABLE IF NOT EXISTS tracks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#30a14e',
  description TEXT NOT NULL DEFAULT '',
  default_priority INTEGER NOT NULL DEFAULT 75 CHECK (default_priority BETWEEN 0 AND 100),
  fsrs_retention REAL CHECK (fsrs_retention > 0 AND fsrs_retention < 1),
  sort_order INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS tracks_slug_live ON tracks(slug) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS blobs (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  mime_type TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  track_id TEXT REFERENCES tracks(id),
  title TEXT NOT NULL,
  file_ext TEXT NOT NULL CHECK (file_ext IN ('pdf', 'md', 'txt', 'c', 'h', 'cpp')),
  blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  total_pages INTEGER NOT NULL DEFAULT 1 CHECK (total_pages >= 1),
  outline_json TEXT CHECK (json_valid(outline_json)),
  deleted_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  track_id TEXT NOT NULL REFERENCES tracks(id),
  title TEXT NOT NULL,
  parent_chapter_id TEXT REFERENCES chapters(id),
  sort_order INTEGER NOT NULL DEFAULT 0,
  document_id TEXT REFERENCES documents(id),
  page_start INTEGER,
  page_end INTEGER,
  deleted_at INTEGER,
  CHECK (
    (page_start IS NULL AND page_end IS NULL) OR
    (document_id IS NOT NULL AND page_start IS NOT NULL AND page_end IS NOT NULL AND page_start >= 1 AND page_end >= page_start)
  ),
  CHECK (parent_chapter_id IS NULL OR parent_chapter_id <> id)
) STRICT;
CREATE INDEX IF NOT EXISTS chapters_tree ON chapters(track_id, parent_chapter_id, sort_order);

CREATE TABLE IF NOT EXISTS reading_anchors (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  page_number INTEGER CHECK (page_number >= 1),
  rect_json TEXT CHECK (json_valid(rect_json)),
  selected_text TEXT NOT NULL DEFAULT '',
  surrounding_text TEXT NOT NULL DEFAULT '',
  crop_blob_sha256 TEXT REFERENCES blobs(sha256),
  user_question TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS nodes (
  rid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('topic', 'exercise', 'item')),
  track_id TEXT NOT NULL REFERENCES tracks(id),
  chapter_id TEXT REFERENCES chapters(id),
  parent_id TEXT REFERENCES nodes(id),
  document_id TEXT REFERENCES documents(id),
  origin_anchor_id TEXT REFERENCES reading_anchors(id),
  title TEXT NOT NULL,
  content_md TEXT NOT NULL DEFAULT '',
  answer_md TEXT NOT NULL DEFAULT '',
  card_subtype TEXT CHECK (card_subtype IN ('qa', 'cloze', 'code_debug')),
  source_url TEXT,
  source_code_ref TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
  priority INTEGER NOT NULL DEFAULT 75 CHECK (priority BETWEEN 0 AND 100),
  priority_boost INTEGER NOT NULL DEFAULT 0 CHECK (priority_boost BETWEEN 0 AND 100),
  boost_expires_at INTEGER,
  status TEXT NOT NULL,
  a_factor REAL NOT NULL DEFAULT 1.6 CHECK (a_factor BETWEEN 1.15 AND 2.5),
  interval_days INTEGER NOT NULL DEFAULT 1 CHECK (interval_days >= 1),
  due_at INTEGER,
  postpone_until INTEGER,
  fsrs_json TEXT CHECK (json_valid(fsrs_json)),
  reps INTEGER NOT NULL DEFAULT 0 CHECK (reps >= 0),
  lapses INTEGER NOT NULL DEFAULT 0 CHECK (lapses >= 0),
  is_leech INTEGER NOT NULL DEFAULT 0 CHECK (is_leech IN (0, 1)),
  ai_audit_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  CHECK (
    (type = 'topic' AND status IN ('active', 'understood', 'digested', 'suspended')) OR
    (type = 'exercise' AND status IN ('locked', 'active', 'suspended')) OR
    (type = 'item' AND status IN ('draft', 'active', 'suspended'))
  )
) STRICT;
CREATE INDEX IF NOT EXISTS nodes_queue ON nodes(type, status, due_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS nodes_chapter ON nodes(track_id, chapter_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS node_links (
  id TEXT PRIMARY KEY,
  from_node_id TEXT NOT NULL REFERENCES nodes(id),
  to_node_id TEXT NOT NULL REFERENCES nodes(id),
  relation TEXT NOT NULL CHECK (relation IN ('prerequisite', 'related', 'wrong_cause')),
  note TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  CHECK (from_node_id <> to_node_id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS links_live ON node_links(from_node_id, to_node_id, relation) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS links_inbound ON node_links(to_node_id, relation) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS algorithm_configs (
  id TEXT PRIMARY KEY,
  library_version TEXT NOT NULL,
  params_json TEXT NOT NULL CHECK (json_valid(params_json))
) STRICT;

CREATE TABLE IF NOT EXISTS review_logs (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  device_id TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  study_day_key TEXT NOT NULL,
  study_tz TEXT NOT NULL,
  action TEXT NOT NULL,
  rating INTEGER,
  elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0),
  algorithm_config_id TEXT REFERENCES algorithm_configs(id),
  inputs_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(inputs_json)),
  CHECK (
    (action = 'fsrs_rate' AND rating IS NOT NULL AND rating BETWEEN 1 AND 4 AND algorithm_config_id IS NOT NULL) OR
    (action IN ('topic_snooze', 'topic_advance', 'topic_understood', 'topic_digest') AND rating IS NULL)
  )
) STRICT;
CREATE INDEX IF NOT EXISTS review_order ON review_logs(node_id, reviewed_at, device_id, id);

CREATE TABLE IF NOT EXISTS activity_events (
  id TEXT PRIMARY KEY,
  source_command_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  node_id TEXT REFERENCES nodes(id),
  track_id TEXT REFERENCES tracks(id),
  device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  study_day_key TEXT NOT NULL,
  study_tz TEXT NOT NULL,
  score REAL NOT NULL CHECK (score >= 0),
  duration_sec INTEGER NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  UNIQUE (source_command_id, event_type)
) STRICT;
CREATE INDEX IF NOT EXISTS events_day ON activity_events(study_day_key, track_id);

CREATE TABLE IF NOT EXISTS local_blob_cache (
  sha256 TEXT PRIMARY KEY REFERENCES blobs(sha256),
  local_present INTEGER NOT NULL DEFAULT 0 CHECK (local_present IN (0, 1)),
  remote_verified_at INTEGER,
  last_accessed_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS local_reader (
  document_id TEXT PRIMARY KEY REFERENCES documents(id),
  last_page INTEGER NOT NULL DEFAULT 1 CHECK (last_page >= 1)
) STRICT;

CREATE TABLE IF NOT EXISTS local_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json))
) STRICT;

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json))
) STRICT;

CREATE TABLE IF NOT EXISTS command_receipts (
  op_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json))
) STRICT;
