import { UploadError } from "@auto-paper/paper-source";
import { GenerationError } from "./error";
import { handlePaper } from "./paper";
export { PaperResources } from "./resources";

function failure(status: number, code: string, message?: string) {
	return Response.json(
		{ ok: false, error: { code, message } },
		{ status, headers: { "Cache-Control": "no-store" } },
	);
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const match = /^\/courses\/([^/]+)\/(generate|pdf)$/.exec(new URL(request.url).pathname);
		if (!match) {
			return failure(404, "NOT_FOUND");
		}
		const courseId = Number(match[1]);
		if (!/^[1-9]\d*$/.test(match[1]) || !Number.isSafeInteger(courseId)) {
			return failure(400, "INVALID_COURSE_ID", "课程 ID 无效。");
		}
		const method = match[2] === "pdf" ? "GET" : "POST";
		if (request.method !== method) {
			const response = failure(405, "METHOD_NOT_ALLOWED");
			response.headers.set("Allow", method);
			return response;
		}
		try {
			return await handlePaper(request, env, ctx, courseId);
		} catch (error) {
			if (error instanceof UploadError || error instanceof GenerationError) {
				return failure(error.status === 400 ? 422 : error.status, error.code, error.message);
			}
			if (error instanceof Error && /no such table: (?:main\.)?papers\b/i.test(error.message)) {
				return failure(503, "PAPER_SCHEMA_MISSING", "论文数据表尚未初始化，请先应用数据库迁移。");
			}
			return failure(500, "INTERNAL_ERROR", "论文生成服务请求失败，请稍后重试。");
		}
	},
} satisfies ExportedHandler<Env>;
