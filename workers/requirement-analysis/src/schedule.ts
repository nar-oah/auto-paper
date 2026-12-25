// Shared with the course-sync producer. Bump when extraction or interpretation changes.
export const ANALYSIS_VERSION = 1;

export const downloaded = `
	FROM materials m JOIN courses c ON c.id = m.course_id AND c.last_run_id = m.last_run_id
	WHERE c.last_run_id = (SELECT id FROM sync_runs WHERE catalog_ready = 1 ORDER BY rowid DESC LIMIT 1)
		AND m.status = 'downloaded' AND m.sha256 IS NOT NULL AND m.r2_key IS NOT NULL`;

type Producer = Pick<Env, "DB" | "ANALYSIS_QUEUE">;

// One conditional write elects a producer even for concurrent syncs and backfills.
// Each manual replacement invalidates both pending deliveries and in-flight writes.
export async function schedule(
	env: Producer,
	hashes: Array<string>,
	mode: "missing" | "retry" | "force" = "missing",
) {
	const jobs = Array.from(new Set(hashes), (sha256) => ({ sha256, taskId: crypto.randomUUID() }));
	const { results } = await env.DB.prepare(
		`INSERT INTO document_analyses (sha256, version, task_id, status)
		SELECT value->>'sha256', ?, value->>'taskId', 'queued' FROM json_each(?)
		WHERE EXISTS (SELECT 1 ${downloaded} AND m.sha256 = value->>'sha256')
		ON CONFLICT (sha256, version) DO UPDATE SET
			task_id = excluded.task_id, status = 'queued', updated_at = CURRENT_TIMESTAMP,
			error = NULL, attempts = 0, model = NULL, result = NULL
		WHERE ? = 'force' OR (status = 'failed' AND (? = 'retry' OR error = 'QUEUE_SEND'))
			OR (status IN ('queued', 'running') AND updated_at < datetime('now', '-24 hours'))
		RETURNING task_id AS taskId`,
	)
		.bind(ANALYSIS_VERSION, JSON.stringify(jobs), mode, mode)
		.all<{ taskId: string }>();
	if (results.length === 0) {
		return 0;
	}
	try {
		await env.ANALYSIS_QUEUE.sendBatch(results.map((body) => ({ body })));
	} catch {
		// A send can fail after delivery. Never roll back a task already claimed.
		await env.DB.prepare(
			`UPDATE document_analyses SET status = 'failed', error = 'QUEUE_SEND', updated_at = CURRENT_TIMESTAMP
			WHERE status = 'queued' AND attempts = 0 AND task_id IN (SELECT value->>'taskId' FROM json_each(?))`,
		)
			.bind(JSON.stringify(results))
			.run();
		throw new Error("QUEUE_SEND");
	}
	return results.length;
}
