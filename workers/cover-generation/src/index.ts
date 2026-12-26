import { z } from "zod";
import { renderCover } from "./cover";
import { paperTitle, PaperTitleTooLongError } from "./fields";

const contentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// XML 1.0 Char production, including supplementary Unicode characters.
const xmlText = z
	.string()
	.trim()
	.regex(/^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]+$/u);
const coverRequest = z.object({
	paperId: z.string().regex(/^(?!\.{1,2}$)[^\s/\\\p{Cc}\p{Cs}]+$/u),
	courseName: xmlText,
	markdown: z.string().regex(/\S/),
});

function failure(status: number, code: string, allow?: string) {
	const headers = new Headers({ "Cache-Control": "no-store" });
	if (allow) {
		headers.set("Allow", allow);
	}
	return Response.json({ ok: false, error: { code } }, { status, headers });
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (new URL(request.url).pathname !== "/covers") {
			return failure(404, "NOT_FOUND");
		}
		if (request.method !== "POST") {
			return failure(405, "METHOD_NOT_ALLOWED", "POST");
		}

		const parsed = coverRequest.safeParse(await request.json().catch(() => null));
		if (!parsed.success) {
			return failure(400, "INVALID_PARAMETER");
		}
		const { paperId, courseName, markdown } = parsed.data;
		const key = `papers/${paperId}/cover.docx`;
		if (new TextEncoder().encode(key).byteLength > 1024) {
			return failure(400, "INVALID_PARAMETER");
		}

		let cover: ArrayBuffer;
		try {
			const title = paperTitle(markdown);
			if (!title) {
				return failure(400, "MISSING_PAPER_TITLE");
			}
			if (!xmlText.safeParse(title).success) {
				return failure(400, "INVALID_PARAMETER");
			}
			cover = renderCover(courseName, title, new Date());
		} catch (error) {
			if (error instanceof PaperTitleTooLongError) {
				return failure(400, "PAPER_TITLE_TOO_LONG");
			}
			return failure(500, "TEMPLATE_RENDER_FAILED");
		}

		try {
			const stored = await env.FILES.put(key, cover, { httpMetadata: { contentType } });
			if (!stored) {
				return failure(503, "R2_WRITE");
			}
		} catch {
			return failure(503, "R2_WRITE");
		}
		return Response.json({ ok: true, data: { key } }, { headers: { "Cache-Control": "no-store" } });
	},
} satisfies ExportedHandler<Env>;
