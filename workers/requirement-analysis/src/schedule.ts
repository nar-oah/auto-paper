// Shared with the course-sync producer. Bump when extraction or interpretation changes.
export const ANALYSIS_VERSION = 1;

export const downloaded = `
	FROM materials m JOIN courses c ON c.id = m.course_id AND c.last_run_id = m.last_run_id
	WHERE c.last_run_id = (SELECT id FROM sync_runs WHERE catalog_ready = 1 ORDER BY rowid DESC LIMIT 1)
		AND m.status = 'downloaded' AND m.sha256 IS NOT NULL AND m.r2_key IS NOT NULL`;

type Producer = Pick<Env, "DB" | "ANALYSIS_QUEUE">;
type Selection =
	| { source: "sync" | "backfill" | "retry"; hashes: Array<string> }
	| { source: "manual"; ids: [number, number, number] };

// Resolve the exact attachment inside the write. Another file may still reference its old hash.
function candidates(selection: Selection) {
	if (selection.source === "manual") {
		return {
			sql: `SELECT m.sha256, ?, ?, 'queued' ${downloaded}
				AND m.course_id = ? AND m.node_id = ? AND m.id = ?`,
			args: [crypto.randomUUID(), ...selection.ids],
		};
	}
	const jobs = Array.from(new Set(selection.hashes), (sha256) => ({
		sha256,
		taskId: crypto.randomUUID(),
	}));
	return {
		sql: `SELECT value->>'sha256', ?, value->>'taskId', 'queued' FROM json_each(?)
			WHERE EXISTS (SELECT 1 ${downloaded} AND m.sha256 = value->>'sha256')`,
		args: [JSON.stringify(jobs)],
	};
}

export async function schedule(env: Producer, selection: Selection) {
	const { sql, args } = candidates(selection);
	const { source } = selection;
	// A crashed producer can leave an unpublished row. The serial sync producer can
	// resume immediately. Give concurrent backfills a minute to finish publishing.
	const { results } = await env.DB.prepare(
		`INSERT INTO document_analyses (sha256, version, task_id, status)
		${sql}
		ON CONFLICT (sha256, version) DO UPDATE SET
			task_id = excluded.task_id, status = 'queued', updated_at = CURRENT_TIMESTAMP,
			error = NULL, attempts = 0, published_at = NULL, model = NULL, result = NULL
		WHERE ? = 'manual' OR (status = 'failed' AND (? = 'retry' OR error = 'QUEUE_SEND'))
			OR (status = 'queued' AND attempts = 0 AND published_at IS NULL
				AND (? = 'sync' OR updated_at < datetime('now', '-1 minute')))
			OR (status IN ('queued', 'running') AND updated_at < datetime('now', '-24 hours'))
		RETURNING task_id AS taskId`,
	)
		.bind(ANALYSIS_VERSION, ...args, source, source, source)
		.all<{ taskId: string }>();
	if (results.length === 0) {
		return 0;
	}
	const pending = `WHERE status = 'queued' AND attempts = 0 AND task_id IN (SELECT value->>'taskId' FROM json_each(?))`;
	const ids = JSON.stringify(results);
	try {
		await env.ANALYSIS_QUEUE.sendBatch(results.map((body) => ({ body })));
	} catch {
		// A send can fail after delivery. Never roll back a task already claimed.
		await env.DB.prepare(
			`UPDATE document_analyses SET status = 'failed', error = 'QUEUE_SEND', updated_at = CURRENT_TIMESTAMP ${pending}`,
		)
			.bind(ids)
			.run();
		throw new Error("QUEUE_SEND");
	}
	await env.DB.prepare(`UPDATE document_analyses SET published_at = CURRENT_TIMESTAMP ${pending}`)
		.bind(ids)
		.run();
	return results.length;
}
