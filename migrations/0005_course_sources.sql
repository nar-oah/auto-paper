-- Preserve all existing primary keys, paper versions, file paths and analysis hashes.
ALTER TABLE courses ADD COLUMN source TEXT NOT NULL DEFAULT 'online'
  CHECK (source IN ('online', 'labor', 'publicWelfare', 'manual'));
ALTER TABLE courses ADD COLUMN remote_id INTEGER;
ALTER TABLE courses ADD COLUMN previous_run_id TEXT REFERENCES sync_runs(id);
UPDATE courses SET remote_id = id;
CREATE UNIQUE INDEX remote_course ON courses(source, remote_id);

-- Only platforms whose catalogs were fetched successfully advance to the new run.
ALTER TABLE sync_runs ADD COLUMN catalog_sources TEXT NOT NULL DEFAULT '["online"]';
INSERT INTO sync_runs (id, status, finished_at, catalog_sources)
  VALUES ('manual', 'succeeded', CURRENT_TIMESTAMP, '[]');

ALTER TABLE sync_errors ADD COLUMN source TEXT;
DROP INDEX unique_error;
CREATE UNIQUE INDEX unique_error ON sync_errors(task_id, IFNULL(source, ''), IFNULL(node_id, 0),
  IFNULL(kind, 'material'), IFNULL(material_id, 0), code);
