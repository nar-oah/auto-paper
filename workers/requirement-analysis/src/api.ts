import { z } from "zod";
import { documentAnalysis } from "./analysis";
import {
	ANALYSIS_VERSION,
	downloaded,
	rescheduleWhen,
	schedule,
} from "@auto-paper/analysis-schedule";
import type { Candidate } from "@auto-paper/analysis-schedule";

const id = z
	.string()
	.regex(/^[1-9]\d*$/)
	.transform(Number)
	.pipe(z.int().positive());
const fileIds = z.tuple([id, id, id]);
const kind = z.enum(["material", "exam", "work"]);
const current = `FROM (SELECT m.course_id AS courseId, m.node_id AS nodeId, m.id AS materialId, m.kind, m.sha256
	${downloaded}) d LEFT JOIN document_analyses a ON a.sha256 = d.sha256 AND a.version = ?`;
const pageSize = 100;
const pages = new Map<string, keyof typeof rescheduleWhen>([
	["/analyses/reanalyze", "reanalyze"],
	["/analyses/backfill", "backfill"],
	["/analyses/retry", "retry"],
]);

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

type AnalysisRow = {
	courseId: number;
	nodeId: number;
	materialId: number;
	kind: z.infer<typeof kind>;
	sha256: string;
	status: string;
	error: string | null;
	attempts: number | null;
	updatedAt: string | null;
	result: string | null;
};

function readResult({ result, ...file }: AnalysisRow) {
	if (file.status !== "succeeded") {
		return { ...file, requirement: null };
	}
	try {
		const { requirement } = documentAnalysis.parse(JSON.parse(result ?? "null"));
		return { ...file, requirement };
	} catch {
		// Never log the stored JSON or the validation error, which can include document text.
		const { courseId, nodeId, materialId } = file;
		console.error("Invalid analysis result", { courseId, nodeId, materialId });
		return { ...file, status: "unavailable", error: "INVALID_RESULT", requirement: null };
	}
}

async function list(db: D1Database) {
	const { results } = await db
		.prepare(
			`SELECT d.*, COALESCE(a.status, 'unanalyzed') AS status, a.error, a.attempts, a.updated_at AS updatedAt, a.result
		${current} ORDER BY d.courseId, d.nodeId, d.materialId, d.kind`,
		)
		.bind(ANALYSIS_VERSION)
		.all<AnalysisRow>();
	return success(results.map(readResult));
}

async function enqueuePage(env: Env, source: keyof typeof rescheduleWhen, params: URLSearchParams) {
	const after = params.get("after");
	if (params.getAll("after").length > 1 || (after !== null && !/^[0-9a-f]{64}$/.test(after))) {
		return failure(400, "INVALID_CURSOR");
	}
	const course = id.nullable().safeParse(params.get("courseId"));
	if (
		!course.success ||
		params.getAll("courseId").length > 1 ||
		(source !== "reanalyze" && course.data !== null)
	) {
		return failure(400, "INVALID_COURSE_ID");
	}
	if (Array.from(params.keys()).some((key) => key !== "after" && key !== "courseId")) {
		return failure(400, "INVALID_PARAMETER");
	}
	const courseId = course.data;
	const missing = source === "retry" ? "" : "a.task_id IS NULL OR";
	const { results } = await env.DB.prepare(
		`SELECT DISTINCT d.sha256, a.task_id AS previousTaskId ${current}
		WHERE d.sha256 > ? AND (? IS NULL OR d.courseId = ?) AND (${missing} ${rescheduleWhen[source]})
		ORDER BY d.sha256 LIMIT ?`,
	)
		.bind(ANALYSIS_VERSION, after ?? "", courseId, courseId, pageSize + 1)
		.all<Candidate>();
	const files = results.slice(0, pageSize);
	const queued = files.length ? await schedule(env, { files, source, courseId }) : 0;
	return success(
		{ queued, nextCursor: results.length > pageSize ? files.at(-1)?.sha256 : null },
		202,
	);
}

async function reanalyzeFile(env: Env, ids: Array<string>, params: URLSearchParams) {
	const parsed = fileIds.safeParse(ids);
	if (!parsed.success) {
		return failure(400, "INVALID_FILE_ID");
	}
	const source = kind.safeParse(params.get("kind") ?? "material");
	if (!source.success || params.getAll("kind").length > 1) {
		return failure(400, "INVALID_PARAMETER");
	}
	const queued = await schedule(env, { source: "manual", ids: parsed.data, kind: source.data });
	return queued ? success({ queued }, 202) : failure(404, "FILE_NOT_FOUND");
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
	const { pathname, searchParams } = new URL(request.url);
	try {
		if (pathname === "/analyses") {
			return request.method === "GET"
				? await list(env.DB)
				: failure(405, "METHOD_NOT_ALLOWED", "GET");
		}
		const file = /^\/courses\/([^/]+)\/materials\/([^/]+)\/([^/]+)\/reanalyze$/.exec(pathname);
		const source = pages.get(pathname);
		if ((file || source) && request.method !== "POST") {
			return failure(405, "METHOD_NOT_ALLOWED", "POST");
		}
		if (file) {
			return await reanalyzeFile(env, file.slice(1), searchParams);
		}
		return source ? await enqueuePage(env, source, searchParams) : failure(404, "NOT_FOUND");
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const missing = /no such table: (?:main\.)?document_analyses\b/i.test(message);
		const code = missing
			? "ANALYSIS_SCHEMA_MISSING"
			: message === "QUEUE_SEND"
				? "QUEUE_SEND"
				: "INTERNAL_ERROR";
		console.error("Analysis request failed", {
			method: request.method,
			pathname,
			code,
			migration: missing ? "0002_requirement_analysis.sql" : undefined,
			cause:
				message.match(/\b(?:D1|SQLITE)_[A-Z_]+\b/g) ??
				(error instanceof Error ? error.name : undefined),
		});
		return failure(code === "INTERNAL_ERROR" ? 500 : 503, code);
	}
}
