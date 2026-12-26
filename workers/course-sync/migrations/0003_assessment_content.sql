-- IDs are scoped to a tab. Keep existing Word originals and their analysis hashes.
CREATE TABLE materials_new (
  course_id INTEGER NOT NULL REFERENCES courses(id),
  node_id INTEGER NOT NULL,
  node_name TEXT NOT NULL,
  id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'material' CHECK (kind IN ('material', 'exam', 'work')),
  name TEXT NOT NULL,
  file_name TEXT,
  upload_path TEXT,
  extension TEXT CHECK (extension IN ('doc', 'docx')),
  r2_key TEXT,
  content TEXT,
  sha256 TEXT,
  size INTEGER,
  status TEXT NOT NULL CHECK (status IN ('downloaded', 'failed')),
  last_run_id TEXT NOT NULL REFERENCES sync_runs(id),
  synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, node_id, kind, id),
  CHECK (CASE WHEN kind = 'material' THEN extension IS NOT NULL AND content IS NULL
              ELSE extension IS NULL AND r2_key IS NULL AND (status = 'failed' OR coalesce(length(content), 0) > 0) END)
);

INSERT INTO materials_new (course_id, node_id, node_name, id, name, file_name, upload_path, extension,
  r2_key, sha256, size, status, last_run_id, synced_at)
SELECT course_id, node_id, node_name, id, name, file_name, upload_path, extension,
  r2_key, sha256, size, status, last_run_id, synced_at FROM materials;

DROP TABLE materials;
ALTER TABLE materials_new RENAME TO materials;
CREATE INDEX materials_by_hash ON materials(sha256) WHERE status = 'downloaded';

ALTER TABLE sync_errors ADD COLUMN kind TEXT;
DROP INDEX unique_error;
CREATE UNIQUE INDEX unique_error ON sync_errors(task_id, IFNULL(node_id, 0), IFNULL(kind, 'material'), IFNULL(material_id, 0), code);
