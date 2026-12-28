import type { Course, Source } from "./platform";
import type { PlatformId } from "./platforms";

export interface Task {
	id: string;
	run_id: string;
	course_id: number | null;
	source: PlatformId | null;
	remote_id: number | null;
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
		SELECT t.id, t.run_id, t.course_id, t.type, t.revision, t.cursor, t.error, r.catalog_ready,
			c.source, c.remote_id, CASE WHEN json_valid(r.session) THEN json_extract(r.session, '$.' || c.source) END AS session
		FROM sync_tasks t JOIN sync_runs r ON r.id = t.run_id LEFT JOIN courses c ON c.id = t.course_id
		WHERE t.id = ? AND t.revision = ? AND t.status IN ('queued', 'running') AND r.status = 'running'
	`)
		.bind(id, revision)
		.first<Task>();
}

export type Catalog =
	| { source: PlatformId; courses: Array<Course>; session: string }
	| { source: PlatformId; error: string };

export async function saveCatalog(db: D1Database, task: Task, catalogs: Array<Catalog>) {
	const sessions: Partial<Record<PlatformId, string>> = {};
	const errors: Array<D1PreparedStatement> = [];
	const courses = catalogs.flatMap((catalog) => {
		const { source } = catalog;
		if ("error" in catalog) {
			errors.push(recordError(db, task, catalog.error, null, null, null, source));
			return [];
		}
		sessions[source] = catalog.session;
		return catalog.courses.map((course) => ({ ...course, source, taskId: crypto.randomUUID() }));
	});
	const rows = JSON.stringify(courses);
	const sources = Object.keys(sessions);
	const first = catalogs[0];
	const error =
		!sources.length && "error" in first ? first.error : errors.length ? "PLATFORM_FAILURES" : null;
	// D1 allocates local integer IDs. Only the stable platform + remote ID can update an existing course.
	await db.batch([
		...errors,
		db
			.prepare(`
			INSERT INTO courses (source, remote_id, name, last_run_id)
			SELECT value->>'source', value->>'id', value->>'name', ? FROM json_each(?) WHERE ${activeRevision}
			ON CONFLICT (source, remote_id) DO UPDATE SET name = excluded.name,
				previous_run_id = courses.last_run_id, last_run_id = excluded.last_run_id, updated_at = CURRENT_TIMESTAMP
		`)
			.bind(task.run_id, rows, task.id, task.revision),
		db
			.prepare(`
			INSERT INTO sync_tasks (id, run_id, course_id, type)
			SELECT j.value->>'taskId', ?, c.id, 'course' FROM json_each(?) j
			JOIN courses c ON c.source = j.value->>'source' AND c.remote_id = j.value->>'id'
			WHERE ${activeRevision}
		`)
			.bind(task.run_id, rows, task.id, task.revision),
		db
			.prepare(`
			UPDATE sync_runs SET total_courses = ?, session = ?, catalog_sources = ?, error = ?,
				catalog_ready = 1, touched_at = CURRENT_TIMESTAMP
			WHERE id = ? AND ${activeRevision}
		`)
			.bind(
				courses.length,
				JSON.stringify(sessions),
				JSON.stringify(sources),
				error,
				task.run_id,
				task.id,
				task.revision,
			),
	]);
}

export function recordError(
	db: D1Database,
	task: Task,
	code: string,
	nodeId: number | null = null,
	materialId: number | null = null,
	kind: Source["kind"] | null = null,
	source = task.source,
) {
	return db
		.prepare(`
		INSERT OR IGNORE INTO sync_errors (run_id, task_id, course_id, node_id, material_id, kind, code, source)
		SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${activeRevision}
	`)
		.bind(
			task.run_id,
			task.id,
			task.course_id,
			nodeId,
			materialId,
			kind,
			code,
			source,
			task.id,
			task.revision,
		);
}

// A failed scan must not hide the previous originals and their analysis results.
function retainMaterials(db: D1Database, runId: string) {
	return db
		.prepare(`
		UPDATE materials AS m SET last_run_id = ?1 WHERE m.status = 'downloaded' AND EXISTS (
			SELECT 1 FROM courses c JOIN sync_tasks t ON t.course_id = c.id AND t.run_id = c.last_run_id
			WHERE c.id = m.course_id AND c.last_run_id = ?1 AND c.previous_run_id = m.last_run_id AND t.status = 'failed'
		)
	`)
		.bind(runId);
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
				status = CASE WHEN json_array_length(catalog_sources) = 0 THEN 'failed'
					WHEN failed_courses = 0 AND error IS NULL THEN 'succeeded'
					WHEN failed_courses > 0 AND succeeded_courses = 0 THEN 'failed' ELSE 'partial' END,
				session = NULL, finished_at = CURRENT_TIMESTAMP,
				error = COALESCE(error, CASE WHEN failed_courses > 0 THEN 'COURSE_FAILURES' END)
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
		retainMaterials(db, runId),
	]);
}

export async function abortPlatform(db: D1Database, task: Task, code: string) {
	const pending = `run_id = ? AND status IN ('queued', 'running')
		AND course_id IN (SELECT id FROM courses WHERE source = ?) AND ${activeRevision}`;
	const args = [task.run_id, task.source, task.id, task.revision];
	await db.batch([
		db
			.prepare(`
			INSERT OR IGNORE INTO sync_errors (run_id, task_id, course_id, code, source)
			SELECT run_id, id, course_id, ?, ? FROM sync_tasks WHERE ${pending}
		`)
			.bind(code, task.source, ...args),
		db
			.prepare(`UPDATE sync_runs SET error = ? WHERE id = ? AND ${activeRevision}`)
			.bind(code, task.run_id, task.id, task.revision),
		db
			.prepare(`UPDATE sync_tasks SET status = 'failed', error = ?, cursor = NULL WHERE ${pending}`)
			.bind(code, ...args),
		retainMaterials(db, task.run_id),
		...summarize(db, task.run_id),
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
		...(code ? [retainMaterials(db, task.run_id)] : []),
		...summarize(db, task.run_id),
	]);
}
