import { listPapers, setSubmission } from "./catalog";
import { failure, methodNotAllowed } from "./http";
import { deletePaper, downloadPaper, uploadPaper } from "./papers";
import { downloadRequirements } from "./requirements";

async function handleRequest(request: Request, env: Env) {
	const { pathname } = new URL(request.url);
	const { method } = request;
	if (pathname === "/papers" || pathname === "/requirements.zip") {
		if (method !== "GET") {
			return methodNotAllowed("GET");
		}
		return pathname === "/papers" ? listPapers(env.DB, env.FILES) : downloadRequirements(env.DB);
	}
	const match = /^\/courses\/([^/]+)\/(submission|paper)$/.exec(pathname);
	if (!match) {
		return failure(404, "NOT_FOUND");
	}
	const courseId = Number(match[1]);
	if (!/^[1-9]\d*$/.test(match[1]) || !Number.isSafeInteger(courseId)) {
		return failure(400, "INVALID_COURSE_ID", "课程 ID 无效。");
	}
	if (match[2] === "submission") {
		return method === "POST" ? setSubmission(request, env.DB, courseId) : methodNotAllowed("POST");
	}
	switch (method) {
		case "GET":
			return downloadPaper(env, courseId);
		case "POST":
			return uploadPaper(request, env, courseId);
		case "DELETE":
			return deletePaper(request, env, courseId);
		default:
			return methodNotAllowed("GET, POST, DELETE");
	}
}

export default {
	async fetch(request: Request, env: Env) {
		try {
			return await handleRequest(request, env);
		} catch (error) {
			if (
				error instanceof Error &&
				/no such (table: (?:main\.)?papers|column: (?:c\.)?submitted)\b/i.test(error.message)
			) {
				return failure(503, "PAPER_SCHEMA_MISSING", "论文数据表尚未初始化，请先应用数据库迁移。");
			}
			return failure(500, "INTERNAL_ERROR", "论文服务请求失败，请刷新后重试。");
		}
	},
} satisfies ExportedHandler<Env>;
