import type { Course, Source } from "./platform";

export interface Task {
	id: string;
	run_id: string;
	course_id: number | null;
	type: "discover" | "course";
	revision: number;
	cursor: string | null;
	session: string | null;
	catalog_ready: number;
	error: string | null;
}

// The DLQ can close a task while a duplicate on the primary queue is still doing I/O.
export const activeRevision = `EXISTS (
	SELECT 1 FROM sync_tasks t JOIN sync_runs r ON r.id = t.run_id
	WHERE t.id = ? AND t.revision = ? AND t.status IN ('queued', 'running') AND r.status = 'running'
)`;

export function loadTask(db: D1Database, id: string, revision: number) {
	return db
		.prepare(`
		SELECT t.id, t.run_id, t.course_id, t.type, t.revision, t.cursor, t.error, r.session, r.catalog_ready
		FROM sync_tasks t JOIN sync_runs r ON r.id = t.run_id
		WHERE t.id = ? AND t.revision = ? AND t.status IN ('queued', 'running') AND r.status = 'running'
	`)
		.bind(id, revision)
		.first<Task>();
}

export async function saveCatalog(
	db: D1Database,
	task: Task,
	courses: Array<Course>,
	session: string,
) {
	const rows = JSON.stringify(
		courses.map((course) => ({ ...course, taskId: crypto.randomUUID() })),
	);
	// Publish the current course list and all its task IDs in one transaction.
	await db.batch([
		db
			.prepare(`
			INSERT INTO courses (id, name, last_run_id)
			SELECT value->>'id', value->>'name', ? FROM json_each(?) WHERE ${activeRevision}
			ON CONFLICT (id) DO UPDATE SET name = excluded.name, last_run_id = excluded.last_run_id, updated_at = CURRENT_TIMESTAMP
		`)
			.bind(task.run_id, rows, task.id, task.revision),
		db
			.prepare(`
			INSERT INTO sync_tasks (id, run_id, course_id, type)
			SELECT value->>'taskId', ?, value->>'id', 'course' FROM json_each(?) WHERE ${activeRevision}
		`)
			.bind(task.run_id, rows, task.id, task.revision),
		db
			.prepare(`
			UPDATE sync_runs SET total_courses = ?, session = ?, catalog_ready = 1, touched_at = CURRENT_TIMESTAMP
			WHERE id = ? AND ${activeRevision}
		`)
			.bind(courses.length, session, task.run_id, task.id, task.revision),
	]);
}

export function recordError(
	db: D1Database,
	task: Task,
	code: string,
	nodeId: number | null = null,
	materialId: number | null = null,
	kind: Source["kind"] | null = null,
) {
	return db
		.prepare(`
		INSERT OR IGNORE INTO sync_errors (run_id, task_id, course_id, node_id, material_id, kind, code)
		SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${activeRevision}
	`)
		.bind(
			task.run_id,
			task.id,
			task.course_id,
			nodeId,
			materialId,
			kind,
			code,
			task.id,
			task.revision,
		);
}

// Derive counters from final states, so repeated deliveries never increment them twice.
function summarize(db: D1Database, runId: string) {
	return [
		db
			.prepare(`
			UPDATE sync_runs SET (processed_courses, succeeded_courses, failed_courses) = (
				SELECT COUNT(*), COUNT(*) FILTER (WHERE status = 'succeeded'), COUNT(*) FILTER (WHERE status = 'failed')
				FROM sync_tasks WHERE run_id = ? AND type = 'course' AND status IN ('succeeded', 'failed')
			) WHERE id = ? AND status = 'running'
		`)
			.bind(runId, runId),
		db
			.prepare(`
			UPDATE sync_runs SET
				status = CASE WHEN failed_courses = 0 THEN 'succeeded' WHEN succeeded_courses = 0 THEN 'failed' ELSE 'partial' END,
				session = NULL, finished_at = CURRENT_TIMESTAMP,
				error = CASE WHEN failed_courses > 0 THEN 'COURSE_FAILURES' END
			WHERE id = ? AND status = 'running' AND catalog_ready = 1 AND processed_courses = total_courses
				AND EXISTS (SELECT 1 FROM sync_tasks WHERE run_id = ? AND type = 'discover' AND status = 'succeeded')
		`)
			.bind(runId, runId),
	];
}

export async function abortRun(
	db: D1Database,
	runId: string,
	code: string,
	guard?: Task | "stale",
) {
	// Recheck the cause inside the transaction: a heartbeat or a successful retry can race a timeout / DLQ.
	const condition =
		guard === "stale"
			? "touched_at < datetime('now', '-2 hours')"
			: guard
				? activeRevision
				: "true";
	const args = guard && guard !== "stale" ? [guard.id, guard.revision] : [];
	const pending = `run_id = ? AND status IN ('queued', 'running')
		AND EXISTS (SELECT 1 FROM sync_runs WHERE id = run_id AND status = 'failed')`;
	await db.batch([
		db
			.prepare(`
			UPDATE sync_runs SET status = 'failed', session = NULL, error = ?, finished_at = CURRENT_TIMESTAMP,
				processed_courses = total_courses, failed_courses = total_courses - succeeded_courses
			WHERE id = ? AND status = 'running' AND ${condition}
		`)
			.bind(code, runId, ...args),
		db
			.prepare(`
			INSERT OR IGNORE INTO sync_errors (run_id, task_id, course_id, code)
			SELECT run_id, id, course_id, ? FROM sync_tasks WHERE ${pending}
		`)
			.bind(code, runId),
		db
			.prepare(`
			UPDATE sync_tasks SET status = 'failed', error = ?, cursor = NULL WHERE ${pending}
		`)
			.bind(code, runId),
	]);
}

export async function finishTask(
	db: D1Database,
	task: Task,
	code: string | null,
	writes: Array<D1PreparedStatement> = [],
) {
	if (code && task.type === "discover") {
		return abortRun(db, task.run_id, code, task);
	}
	if (code) {
		writes.push(recordError(db, task, code));
	}
	await db.batch([
		...writes,
		db
			.prepare(`
			UPDATE sync_tasks SET status = ?, error = ?, cursor = NULL WHERE id = ? AND revision = ? AND status IN ('queued', 'running')
		`)
			.bind(code ? "failed" : "succeeded", code, task.id, task.revision),
		...summarize(db, task.run_id),
	]);
}
