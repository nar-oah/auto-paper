ALTER TABLE courses ADD COLUMN submitted INTEGER NOT NULL DEFAULT 0 CHECK (submitted IN (0, 1));
ALTER TABLE courses ADD COLUMN submitted_at TEXT;

CREATE TABLE papers (
  course_id INTEGER PRIMARY KEY REFERENCES courses(id),
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  markdown_key TEXT NOT NULL,
  assets TEXT NOT NULL CHECK (json_valid(assets) AND json_type(assets) = 'object'),
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
