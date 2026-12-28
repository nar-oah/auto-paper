import { currentCatalog } from "@auto-paper/analysis-schedule/current";
import { z } from "zod";
import { addManualCourse } from "./manual";
import { expireStaleSync, startSync } from "./sync";

const runId = z.uuid().toLowerCase();
const platformId = z
	.string()
	.regex(/^[1-9]\d*$/)
	.transform(Number)
	.pipe(z.int().positive());
const fileIds = z.tuple([platformId, platformId, platformId]);
const runSummary = `SELECT id, status, total_courses AS totalCourses, processed_courses AS processedCourses,
	succeeded_courses AS succeededCourses, failed_courses AS failedCourses, started_at AS startedAt,
	finished_at AS finishedAt, error FROM sync_runs`;
const currentMaterials = `FROM materials m JOIN courses c ON c.id = m.course_id AND c.last_run_id = m.last_run_id
	WHERE c.last_run_id = ${currentCatalog} AND c.id = ?`;

function success(data: unknown, status = 200) {
	return Response.json({ ok: true, data }, { status, headers: { "Cache-Control": "no-store" } });
}

function failure(status: number, code: string, details: { id?: string } = {}, allow?: string) {
	const headers = new Headers({ "Cache-Control": "no-store" });
	if (allow) {
		headers.set("Allow", allow);
	}
	return Response.json({ ok: false, error: { code, ...details } }, { status, headers });
}

async function syncStatus(db: D1Database, id: string, errors: boolean) {
	const latest = id === "latest" && !errors;
	const parsed = runId.safeParse(id);
	if (latest) {
		await expireStaleSync(db);
	} else if (!parsed.success) {
		return failure(400, "INVALID_RUN_ID");
	}
	const query = latest
		? db.prepare(`${runSummary} WHERE id != 'manual' ORDER BY rowid DESC LIMIT 1`)
		: db.prepare(`${runSummary} WHERE id = ?`).bind(parsed.data);
	const run = await query.first<{ id: string; error: string | null }>();
	if (!run) {
		return failure(404, "RUN_NOT_FOUND");
	}
	if (!errors) {
		if (!run.error) {
			return success({ ...run, platformErrors: [] });
		}
		const { results } = await db
			.prepare(`
			SELECT source, code FROM sync_errors WHERE run_id = ? AND source IS NOT NULL AND node_id IS NULL
			GROUP BY source, code ORDER BY min(rowid)
		`)
			.bind(run.id)
			.all();
		return success({ ...run, platformErrors: results });
	}

	const rows = await db
		.prepare(`SELECT task_id AS taskId, course_id AS courseId, source, node_id AS nodeId,
		material_id AS materialId, kind, code, created_at AS createdAt FROM sync_errors WHERE run_id = ? ORDER BY rowid`)
		.bind(run.id)
		.all();
	return success(rows.results);
}

async function courses(db: D1Database) {
	const rows = await db
		.prepare(`SELECT c.id, c.name, c.source, c.last_run_id AS lastRunId, c.updated_at AS updatedAt,
		CASE WHEN c.source = 'manual' THEN 'succeeded' ELSE t.status END AS syncStatus, (SELECT count(*) FROM materials m
			WHERE m.course_id = c.id AND m.last_run_id = c.last_run_id) AS candidateCount
		FROM courses c LEFT JOIN sync_tasks t ON t.course_id = c.id AND t.run_id = c.last_run_id AND t.type = 'course'
		WHERE c.last_run_id = ${currentCatalog} ORDER BY c.id`)
		.all();
	return success(rows.results);
}

async function materials(db: D1Database, id: string) {
	const parsed = platformId.safeParse(id);
	if (!parsed.success) {
		return failure(400, "INVALID_COURSE_ID");
	}
	const [course, rows] = await db.batch([
		db
			.prepare(`SELECT id FROM courses WHERE id = ? AND last_run_id = ${currentCatalog}`)
			.bind(parsed.data),
		db
			.prepare(`SELECT m.id, m.course_id AS courseId, m.node_id AS nodeId, m.node_name AS nodeName,
			m.name, m.kind, m.file_name AS fileName, m.extension, m.content, m.sha256, m.size, m.status, m.synced_at AS syncedAt
			${currentMaterials} ORDER BY m.node_id, m.id, m.kind`)
			.bind(parsed.data),
	]);
	return course.results.length ? success(rows.results) : failure(404, "COURSE_NOT_FOUND");
}

async function download(env: Env, ids: Array<string>) {
	const parsed = fileIds.safeParse(ids);
	if (!parsed.success) {
		return failure(400, "INVALID_FILE_ID");
	}
	const file = await env.DB.prepare(`SELECT m.file_name, m.extension, m.r2_key ${currentMaterials}
		AND m.node_id = ? AND m.id = ? AND m.kind = 'material' AND m.status = 'downloaded'`)
		.bind(...parsed.data)
		.first<{ file_name: string; extension: "doc" | "docx"; r2_key: string }>();
	if (!file?.r2_key) {
		return failure(404, "FILE_NOT_FOUND");
	}
	const object = await env.FILES.get(file.r2_key);
	if (!object) {
		return failure(404, "FILE_NOT_FOUND");
	}

	const fallback = `material-${parsed.data[2]}.${file.extension}`;
	let name =
		file.file_name
			.split(/[\\/]/)
			.pop()
			// oxlint-disable-next-line no-control-regex -- Strip control characters from download names.
			?.replaceAll(/[\u0000-\u001f\u007f]/g, "")
			.trim() || fallback;
	if (!name.toLowerCase().endsWith(`.${file.extension}`)) {
		name += `.${file.extension}`;
	}
	const encoded = encodeURIComponent(name.toWellFormed()).replaceAll(
		/['()*]/g,
		(c) => "%" + c.charCodeAt(0).toString(16),
	);
	return new Response(object.body, {
		headers: {
			"Content-Type":
				file.extension === "doc"
					? "application/msword"
					: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			"Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
			"Content-Length": String(object.size),
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
	try {
		const path = new URL(request.url).pathname;
		if (path === "/sync") {
			if (request.method !== "POST") {
				return failure(405, "METHOD_NOT_ALLOWED", {}, "POST");
			}
			const { id, created } = await startSync(env);
			return created ? success({ id }, 202) : failure(409, "SYNC_IN_PROGRESS", { id });
		}

		const sync = /^\/sync\/([^/]+)(\/errors)?$/.exec(path);
		const course = /^\/courses\/([^/]+)\/materials(?:\/([^/]+)\/([^/]+)\/file)?$/.exec(path);
		if (!sync && !course && path !== "/courses") {
			return failure(404, "NOT_FOUND");
		}
		if (path === "/courses" && request.method === "POST") {
			return await addManualCourse(request, env);
		}
		if (request.method !== "GET") {
			return failure(405, "METHOD_NOT_ALLOWED", {}, path === "/courses" ? "GET, POST" : "GET");
		}

		if (sync) {
			return await syncStatus(env.DB, sync[1], !!sync[2]);
		}
		if (!course) {
			return await courses(env.DB);
		}
		if (!course[2]) {
			return await materials(env.DB, course[1]);
		}
		return await download(env, course.slice(1));
	} catch {
		return failure(500, "INTERNAL_ERROR");
	}
}
