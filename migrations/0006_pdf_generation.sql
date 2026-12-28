-- An interrupted render must not block retries or a replacement paper indefinitely.
ALTER TABLE papers ADD COLUMN generating_version TEXT;
ALTER TABLE papers ADD COLUMN generating_until INTEGER;
