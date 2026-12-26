-- The current material's hash selects its result, even when a platform ID is reused.
CREATE INDEX materials_by_hash ON materials(sha256) WHERE status = 'downloaded';

CREATE TABLE document_analyses (
  sha256 TEXT NOT NULL,
  version INTEGER NOT NULL,
  task_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  model TEXT,
  result TEXT,
  error TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (sha256, version),
  CHECK ((status = 'succeeded') = (result IS NOT NULL)),
  CHECK (result IS NULL OR json_valid(result))
);
