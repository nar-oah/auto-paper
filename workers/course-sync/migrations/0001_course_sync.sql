CREATE TABLE sync_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  catalog_ready INTEGER NOT NULL DEFAULT 0,
  total_courses INTEGER NOT NULL DEFAULT 0,
  processed_courses INTEGER NOT NULL DEFAULT 0,
  succeeded_courses INTEGER NOT NULL DEFAULT 0,
  failed_courses INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  touched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  session TEXT,
  error TEXT
);

CREATE UNIQUE INDEX one_active_sync ON sync_runs(status) WHERE status = 'running';

CREATE TABLE courses (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  last_run_id TEXT NOT NULL REFERENCES sync_runs(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX current_courses ON courses(last_run_id);

CREATE TABLE sync_tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES sync_runs(id),
  course_id INTEGER REFERENCES courses(id),
  type TEXT NOT NULL CHECK (type IN ('discover', 'course')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  cursor TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  retries INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  UNIQUE(run_id, course_id)
);

CREATE TABLE materials (
  course_id INTEGER NOT NULL REFERENCES courses(id),
  node_id INTEGER NOT NULL,
  node_name TEXT NOT NULL,
  id INTEGER NOT NULL,
  name TEXT NOT NULL,
  file_name TEXT NOT NULL,
  upload_path TEXT NOT NULL,
  extension TEXT NOT NULL CHECK (extension IN ('doc', 'docx')),
  r2_key TEXT,
  sha256 TEXT,
  size INTEGER,
  status TEXT NOT NULL CHECK (status IN ('downloaded', 'failed')),
  last_run_id TEXT NOT NULL REFERENCES sync_runs(id),
  synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, node_id, id)
);

CREATE TABLE sync_errors (
  run_id TEXT NOT NULL REFERENCES sync_runs(id),
  task_id TEXT NOT NULL REFERENCES sync_tasks(id),
  course_id INTEGER,
  node_id INTEGER,
  material_id INTEGER,
  code TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX run_errors ON sync_errors(run_id);
CREATE UNIQUE INDEX unique_error ON sync_errors(task_id, IFNULL(node_id, 0), IFNULL(material_id, 0), code);
