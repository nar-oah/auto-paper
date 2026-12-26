// Shared with the course-sync producer. Bump when extraction or interpretation changes.
export const ANALYSIS_VERSION = 1;

export const downloaded = `
	FROM materials m JOIN courses c ON c.id = m.course_id AND c.last_run_id = m.last_run_id
	WHERE c.last_run_id = (SELECT id FROM sync_runs WHERE catalog_ready = 1 ORDER BY rowid DESC LIMIT 1)
		AND m.status = 'downloaded' AND m.sha256 IS NOT NULL
		AND (m.r2_key IS NOT NULL OR m.content IS NOT NULL)`;

// A fresh reservation may belong to a different producer still inside sendBatch.
// Only explicit send failures can be recovered immediately by sync or backfill.
const recover = `(status = 'failed' AND error = 'QUEUE_SEND')
	OR (status = 'queued' AND attempts = 0 AND published_at IS NULL AND updated_at < datetime('now', '-1 minute'))
	OR (status IN ('queued', 'running') AND updated_at < datetime('now', '-24 hours'))`;

// These predicates apply both when reading a page and when replacing an existing task.
export const rescheduleWhen = {
	backfill: recover,
	retry: "status = 'failed'",
	reanalyze: `status = 'failed' OR (status = 'succeeded'
		AND json_type(result, '$.requirement') = 'null' AND json_remove(result, '$.requirement') = '{}')`,
};

type Producer = Pick<Env, "DB" | "ANALYSIS_QUEUE">;
export type Candidate = { sha256: string; previousTaskId: string | null };
type Selection =
	| { source: "sync"; hashes: Array<string> }
	| { source: keyof typeof rescheduleWhen; files: Array<Candidate>; courseId: number | null }
	| { source: "manual"; ids: [number, number, number]; kind: "material" | "exam" | "work" };

function candidates(selection: Selection) {
	// Only the explicit single-file operation can force a replacement.
	if (selection.source === "manual") {
		return {
			sql: `SELECT m.sha256, ?, ?, 'queued' ${downloaded}
				AND m.course_id = ? AND m.node_id = ? AND m.id = ? AND m.kind = ?`,
			args: [crypto.randomUUID(), ...selection.ids, selection.kind],
			replace: "1",
		};
	}
	const sync = selection.source === "sync";
	const files = sync
		? Array.from(new Set(selection.hashes), (sha256) => ({ sha256 }))
		: selection.files;
	const jobs = files.map((file) => ({ ...file, taskId: crypto.randomUUID() }));
	const courseId = sync ? null : selection.courseId;
	// Recheck membership inside the write, even if another course still references the hash.
	// A page must not retry a replacement that already finished while this request was waiting.
	return {
		sql: `SELECT value->>'sha256', ?1, value->>'taskId', 'queued' FROM json_each(?2)
			WHERE EXISTS (SELECT 1 ${downloaded} AND m.sha256 = value->>'sha256'
				AND (?3 IS NULL OR m.course_id = ?3))`,
		args: [JSON.stringify(jobs), courseId],
		replace: sync
			? recover
			: `(${rescheduleWhen[selection.source]}) AND task_id IN
				(SELECT value->>'previousTaskId' FROM json_each(?2))`,
	};
}

export async function schedule(env: Producer, selection: Selection) {
	const { sql, args, replace } = candidates(selection);
	const { results } = await env.DB.prepare(
		`INSERT INTO document_analyses (sha256, version, task_id, status)
		${sql}
		ON CONFLICT (sha256, version) DO UPDATE SET
			task_id = excluded.task_id, status = 'queued', updated_at = CURRENT_TIMESTAMP,
			error = NULL, attempts = 0, published_at = NULL, model = NULL, result = NULL
		WHERE ${replace}
		RETURNING task_id AS taskId`,
	)
		.bind(ANALYSIS_VERSION, ...args)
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
