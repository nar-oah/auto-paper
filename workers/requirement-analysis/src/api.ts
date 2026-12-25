import { z } from "zod";
import { documentAnalysis } from "./analysis";
import { ANALYSIS_VERSION, downloaded, schedule } from "./schedule";

const id = z
	.string()
	.regex(/^[1-9]\d*$/)
	.transform(Number)
	.pipe(z.int().positive());
const fileIds = z.tuple([id, id, id]);
const current = `FROM (SELECT m.course_id AS courseId, m.node_id AS nodeId, m.id AS materialId, m.sha256
	${downloaded}) d LEFT JOIN document_analyses a ON a.sha256 = d.sha256 AND a.version = ?`;
const pageSize = 100;

function success(data: unknown, status = 200) {
	return Response.json({ ok: true, data }, { status, headers: { "Cache-Control": "no-store" } });
}

function failure(status: number, code: string, allow?: string) {
	const headers = new Headers({ "Cache-Control": "no-store" });
	if (allow) {
		headers.set("Allow", allow);
	}
	return Response.json({ ok: false, error: { code } }, { status, headers });
}

async function list(db: D1Database) {
	const { results } = await db
		.prepare(
			`SELECT d.*, COALESCE(a.status, 'unanalyzed') AS status, a.error, a.attempts, a.updated_at AS updatedAt, a.result
		${current} ORDER BY d.courseId, d.nodeId, d.materialId`,
		)
		.bind(ANALYSIS_VERSION)
		.all<{ status: string; result: string | null }>();
	return success(
		results.map(({ result, ...file }) => ({
			...file,
			requirement:
				file.status === "succeeded" && result
					? documentAnalysis.parse(JSON.parse(result)).requirement
					: null,
		})),
	);
}

async function enqueuePage(env: Env, retry: boolean, after: string | null) {
	if (after !== null && !/^[0-9a-f]{64}$/.test(after)) {
		return failure(400, "INVALID_CURSOR");
	}
	const filter = retry
		? "a.status = 'failed'"
		: `(a.task_id IS NULL OR a.error = 'QUEUE_SEND'
			OR (a.status IN ('queued', 'running') AND a.updated_at < datetime('now', '-24 hours')))`;
	const { results } = await env.DB.prepare(
		`SELECT DISTINCT d.sha256 ${current} WHERE d.sha256 > ? AND ${filter} ORDER BY d.sha256 LIMIT ?`,
	)
		.bind(ANALYSIS_VERSION, after ?? "", pageSize + 1)
		.all<{ sha256: string }>();
	const hashes = results.slice(0, pageSize).map(({ sha256 }) => sha256);
	const queued = await schedule(env, hashes, retry ? "retry" : "missing");
	return success({ queued, nextCursor: results.length > pageSize ? hashes.at(-1) : null }, 202);
}

async function reanalyze(env: Env, ids: Array<string>) {
	const parsed = fileIds.safeParse(ids);
	if (!parsed.success) {
		return failure(400, "INVALID_FILE_ID");
	}
	const hash = await env.DB.prepare(
		`SELECT m.sha256 ${downloaded} AND m.course_id = ? AND m.node_id = ? AND m.id = ?`,
	)
		.bind(...parsed.data)
		.first<string>("sha256");
	if (!hash) {
		return failure(404, "FILE_NOT_FOUND");
	}
	const queued = await schedule(env, [hash], "force");
	return queued ? success({ queued }, 202) : failure(409, "FILE_CHANGED");
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
	try {
		const { pathname, searchParams } = new URL(request.url);
		if (pathname === "/analyses") {
			return request.method === "GET"
				? await list(env.DB)
				: failure(405, "METHOD_NOT_ALLOWED", "GET");
		}
		const file = /^\/courses\/([^/]+)\/materials\/([^/]+)\/([^/]+)\/reanalyze$/.exec(pathname);
		if (!file && pathname !== "/analyses/backfill" && pathname !== "/analyses/retry") {
			return failure(404, "NOT_FOUND");
		}
		if (request.method !== "POST") {
			return failure(405, "METHOD_NOT_ALLOWED", "POST");
		}
		return file
			? await reanalyze(env, file.slice(1))
			: await enqueuePage(env, pathname === "/analyses/retry", searchParams.get("after"));
	} catch (error) {
		return error instanceof Error && error.message === "QUEUE_SEND"
			? failure(503, "QUEUE_SEND")
			: failure(500, "INTERNAL_ERROR");
	}
}
