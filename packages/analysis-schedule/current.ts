// Bump when extraction or interpretation changes.
export const ANALYSIS_VERSION = 1;
// "source" belongs to the outer courses row. A failed discovery leaves that platform's snapshot intact.
export const currentCatalog = `(CASE WHEN source = 'manual' THEN 'manual' ELSE (
	SELECT id FROM sync_runs WHERE catalog_ready = 1
	AND source IN (SELECT value FROM json_each(catalog_sources))
	ORDER BY rowid DESC LIMIT 1
) END)`;
export const availableMaterial = `m.status = 'downloaded' AND m.sha256 IS NOT NULL
	AND (m.r2_key IS NOT NULL OR m.content IS NOT NULL)`;
