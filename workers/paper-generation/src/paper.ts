import { currentCatalog } from "@auto-paper/analysis-schedule/current";
import { parseMarkdown, pdfKey, safeName } from "@auto-paper/paper-source";
import { z } from "zod";
import { renderPdf } from "./browser";
import { GenerationError } from "./error";
import { renderHtml } from "./html";

type Paper = {
	courseName: string;
	submitted: number;
	generatingUntil: number | null;
	version: string;
	fileName: string;
	markdownKey: string;
	assets: string;
};

function conflict() {
	return new GenerationError("PAPER_CONFLICT", "课程或论文版本已变化，请刷新后重试。", 409);
}

async function current(db: D1Database, courseId: number) {
	return db
		.prepare(`SELECT c.name AS courseName, c.submitted, p.generating_until AS generatingUntil,
		p.version, p.file_name AS fileName,
		p.markdown_key AS markdownKey, p.assets FROM courses c JOIN papers p ON p.course_id = c.id
		WHERE c.id = ? AND c.last_run_id = ${currentCatalog}`)
		.bind(courseId)
		.first<Paper>();
}

const assetMap = z.record(z.string(), z.object({ key: z.string() }));

function readFailed(): never {
	throw new GenerationError("R2_READ", "读取论文文件失败，请稍后重试。", 503);
}

async function readPaper(bucket: R2Bucket, courseId: number, paper: Paper) {
	const prefix = `papers/${courseId}/${paper.version}/`;
	const directory = paper.fileName.slice(0, -3);
	const assets = assetMap.safeParse(JSON.parse(paper.assets));
	if (
		!assets.success ||
		!safeName(paper.fileName) ||
		!safeName(directory) ||
		!/\.md$/i.test(paper.fileName) ||
		paper.markdownKey !== prefix + paper.fileName
	) {
		throw new GenerationError("INVALID_PAPER", "论文源文件记录无效，请重新上传。");
	}
	const file = await bucket.get(paper.markdownKey).catch(readFailed);
	if (!file || file.size > 1024 * 1024) {
		throw new GenerationError(
			"FILE_NOT_FOUND",
			"论文 Markdown 源文件缺失或过大，请重新上传。",
			404,
		);
	}
	const source = parseMarkdown(await file.arrayBuffer().catch(readFailed), directory);
	const images = Array.from(source.paths, (path) => {
		if (assets.data[path]?.key !== prefix + path) {
			throw new GenerationError("MISSING_IMAGE", "缺少论文引用的图片：" + path);
		}
		return prefix + path;
	});
	return { images, html: renderHtml(paper.courseName, source, new Date()) };
}

export async function handlePaper(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	courseId: number,
) {
	const paper = await current(env.DB, courseId);
	if (!paper) {
		throw new GenerationError("PAPER_NOT_FOUND", "当前课程没有论文，请先上传。", 404);
	}
	const expected = request.headers.get("X-Confirm-Paper");
	if (expected !== null && expected !== paper.version) {
		throw conflict();
	}
	const batch = request.headers.get("X-Paper-Batch") === "1";
	const checkSubmission = (currentPaper: Paper) => {
		if (batch && currentPaper.submitted) {
			throw new GenerationError("COURSE_SUBMITTED", "课程已提交，已跳过。", 409);
		}
	};
	checkSubmission(paper);
	const key = pdfKey(courseId, paper.version);
	let lease: number | null = null;
	let published = false;
	const checkVersion = async (expectedLease?: number) => {
		// A concurrent upload can retire the source during a read, print or R2 write.
		const latest = await current(env.DB, courseId);
		if (latest?.version !== paper.version || latest.courseName !== paper.courseName) {
			if (published) {
				await env.FILES.delete(key).catch(() => undefined);
			}
			throw conflict();
		}
		if (expectedLease !== undefined && latest.generatingUntil !== expectedLease) {
			throw conflict();
		}
		if (!published) {
			checkSubmission(latest);
		}
	};
	try {
		if (request.method === "GET") {
			const pdf = await env.FILES.get(key).catch(readFailed);
			if (!pdf) {
				throw new GenerationError("PDF_NOT_FOUND", "当前论文还没有 PDF，请先生成。", 404);
			}
			return new Response(pdf.body, {
				headers: {
					"Content-Type": "application/pdf",
					"Content-Disposition": `attachment; filename="paper-${courseId}.pdf"`,
					"Cache-Control": "private, no-store",
					"X-Content-Type-Options": "nosniff",
					"X-Paper-Version": paper.version,
				},
			});
		}
		// A per-version lease covers both individual and batch renders across tabs and isolates.
		lease =
			await env.DB.prepare(`UPDATE papers SET generating_version = version, generating_until = unixepoch() + 600
			WHERE course_id = ? AND version = ? AND (generating_version IS NOT version OR generating_until <= unixepoch())
			RETURNING generating_until`)
				.bind(courseId, paper.version)
				.first<number>("generating_until");
		if (lease === null) {
			throw new GenerationError("PDF_IN_PROGRESS", "正在生成这份 PDF，请稍后刷新。", 409);
		}
		if (batch && (await env.FILES.head(key).catch(readFailed))) {
			throw new GenerationError("PDF_EXISTS", "当前版本已有 PDF，已跳过。", 409);
		}
		const { images, html } = await readPaper(env.FILES, courseId, paper);
		const resources = ctx.exports.PaperResources({ props: { images } });
		const bytes = await renderPdf(env.BROWSER, resources, html);
		await checkVersion(lease);
		const saved = await env.FILES.put(key, bytes, {
			httpMetadata: { contentType: "application/pdf" },
		}).catch(() => null);
		if (!saved) {
			throw new GenerationError("R2_WRITE", "保存论文 PDF 失败，请稍后重试。", 503);
		}
		published = true;
		return Response.json(
			{ ok: true, data: { courseId, version: paper.version } },
			{ headers: { "Cache-Control": "no-store" } },
		);
	} finally {
		if (lease !== null) {
			await env.DB.prepare(`UPDATE papers SET generating_version = NULL, generating_until = NULL
				WHERE course_id = ? AND generating_version = ? AND generating_until = ?`)
				.bind(courseId, paper.version, lease)
				.run();
		}
		await checkVersion();
	}
}
