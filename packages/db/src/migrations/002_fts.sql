-- 002_fts.sql: FTS5 trigram search index with automatic triggers (short-query fallback handled in query layer)
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  title,
  content_md,
  answer_md,
  source_code_ref,
  tokenize = 'trigram'
);

DELETE FROM nodes_fts;
INSERT INTO nodes_fts(rowid, title, content_md, answer_md, source_code_ref)
  SELECT rid, title, content_md, answer_md, source_code_ref
  FROM nodes
  WHERE deleted_at IS NULL;

CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes WHEN new.deleted_at IS NULL BEGIN
  INSERT INTO nodes_fts(rowid, title, content_md, answer_md, source_code_ref)
  VALUES (new.rid, new.title, new.content_md, new.answer_md, new.source_code_ref);
END;

CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE OF title, content_md, answer_md, source_code_ref, deleted_at ON nodes BEGIN
  DELETE FROM nodes_fts WHERE rowid = old.rid;
  INSERT INTO nodes_fts(rowid, title, content_md, answer_md, source_code_ref)
  SELECT new.rid, new.title, new.content_md, new.answer_md, new.source_code_ref
  WHERE new.deleted_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
  DELETE FROM nodes_fts WHERE rowid = old.rid;
END;
