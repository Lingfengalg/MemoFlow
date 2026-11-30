-- 003_sync.sql: MemoFlow Phase 3 sync outbox, server change log, CAS entity heads, conflict backups, and revocable sync tokens
CREATE TABLE IF NOT EXISTS sync_outbox (
  local_order INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'acked', 'blocked_conflict')),
  blocked_by_op_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS sync_outbox_status_order ON sync_outbox(status, local_order);

CREATE TABLE IF NOT EXISTS change_log (
  server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
  applied_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS entity_heads (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  head_op_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  PRIMARY KEY (kind, id)
) STRICT;

CREATE TABLE IF NOT EXISTS conflict_backups (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  proposed_json TEXT NOT NULL CHECK (json_valid(proposed_json)),
  current_json TEXT NOT NULL CHECK (json_valid(current_json)),
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS conflict_backups_unresolved ON conflict_backups(resolved, created_at DESC);

CREATE TABLE IF NOT EXISTS sync_tokens (
  token_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  token_sha256 TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

ALTER TABLE local_blob_cache ADD COLUMN remote_vault_id TEXT;
ALTER TABLE local_blob_cache ADD COLUMN remote_epoch INTEGER;
