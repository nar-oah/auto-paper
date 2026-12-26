// Bump when extraction or interpretation changes.
export const ANALYSIS_VERSION = 1;
export const currentCatalog =
	"(SELECT id FROM sync_runs WHERE catalog_ready = 1 ORDER BY rowid DESC LIMIT 1)";
export const availableMaterial = `m.status = 'downloaded' AND m.sha256 IS NOT NULL
	AND (m.r2_key IS NOT NULL OR m.content IS NOT NULL)`;
