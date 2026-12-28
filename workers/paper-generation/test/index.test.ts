import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { GenerationError } from "../src/error";
import { handlePaper } from "../src/paper";

const base = "https://paper-generation/courses/1/";
const prefix = "papers/1/v1/";
const pdfKey = prefix + "paper.pdf";
const sourceKey = prefix + "管理.md";
const image = "管理/模型.png";
const source = [
	"# 论文标题",
	"摘要：介绍研究问题。",
	"关键词：管理；实践",
	"## 引言",
	"正文[1]。",
	"## 参考文献",
	"[1] 德鲁克. 管理的实践[M].",
].join("\n\n");
const illustrated = source.replace(
	"## 参考文献",
	"![模型](./" + image + ")\n\n资料来源：自绘。\n\n## 参考文献",
);
const bytes = new TextEncoder().encode("%PDF-1.7\n%%EOF");
const render = vi.spyOn(await import("../src/browser"), "renderPdf");

beforeEach(() => {
	render.mockReset().mockResolvedValue(bytes);
});

async function seed(markdown = source, assets = {}) {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('run', 'succeeded', 1)",
		),
		env.DB.prepare("INSERT INTO courses (id, name, last_run_id) VALUES (1, '管理学原理', 'run')"),
		env.DB.prepare(`INSERT INTO papers (course_id,title,file_name,markdown_key,assets,version,sha256)
			VALUES (1,'旧标题','管理.md',?,?,'v1',?)`).bind(
			sourceKey,
			JSON.stringify(assets),
			"a".repeat(64),
		),
	]);
	await env.FILES.put(sourceKey, markdown);
}

function request(action: "generate" | "pdf", version = "v1", files?: R2Bucket) {
	const req = new Request(base + action, {
		method: action === "generate" ? "POST" : "GET",
		headers: { "X-Confirm-Paper": version },
	});
	return files
		? handlePaper(req, { ...env, FILES: files }, createExecutionContext(), 1)
		: exports.default.fetch(req);
}

async function failure(response: Response, status: number, code: string) {
	expect(response.status).toBe(status);
	expect(response.headers.get("Cache-Control")).toContain("no-store");
	expect(await response.json()).toMatchObject({ ok: false, error: { code } });
}

it("limits the internal endpoints to positive course IDs and the intended methods", async () => {
	await failure(await exports.default.fetch(base + "format"), 404, "NOT_FOUND");
	for (const id of ["0", "01", "-1", "1e2", "9007199254740992"]) {
		await failure(
			await exports.default.fetch("https://paper-generation/courses/" + id + "/pdf"),
			400,
			"INVALID_COURSE_ID",
		);
	}
	for (const [path, method, allow] of [
		["generate", "GET", "POST"],
		["pdf", "POST", "GET"],
	]) {
		const response = await exports.default.fetch(base + path, { method });
		await failure(response, 405, "METHOD_NOT_ALLOWED");
		expect(response.headers.get("Allow")).toBe(allow);
	}
	expect(render).not.toHaveBeenCalled();
});

it("requires an active paper and never uses a previous version or a retired catalog", async () => {
	await failure(await request("generate"), 404, "PAPER_NOT_FOUND");
	await seed();
	await env.FILES.put("papers/1/v0/paper.pdf", bytes);
	await failure(await request("pdf"), 404, "PDF_NOT_FOUND");
	await failure(await request("pdf", "v0"), 409, "PAPER_CONFLICT");
	await failure(await request("generate", "v0"), 409, "PAPER_CONFLICT");
	await env.DB.prepare(
		"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('new', 'succeeded', 1)",
	).run();
	await failure(await request("generate"), 404, "PAPER_NOT_FOUND");
	await failure(await request("pdf"), 404, "PAPER_NOT_FOUND");
	expect(render).not.toHaveBeenCalled();
});

it("regenerates one PDF from the current Markdown, publishes its version and streams it without caching", async () => {
	await seed(illustrated, { [image]: { key: prefix + image } });
	await env.FILES.put(pdfKey, "previous");
	await env.FILES.put(
		prefix + image,
		Uint8Array.from(
			atob(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			),
			(c) => c.charCodeAt(0),
		),
	);
	const imageStatuses: Array<number> = [];
	render.mockImplementationOnce(async (_, resources) => {
		for (const index of [0, 1]) {
			const response = await resources.fetch("http://paper.internal/images/" + index);
			imageStatuses.push(response.status);
			await response.arrayBuffer();
		}
		return bytes;
	});
	const response = await request("generate");
	expect(await response.json()).toEqual({ ok: true, data: { courseId: 1, version: "v1" } });
	expect(response.headers.get("Cache-Control")).toContain("no-store");
	expect(render).toHaveBeenCalledOnce();
	const [, , html] = render.mock.calls[0];
	expect(html).toContain("管理学原理");
	expect(html).toContain("<h1>论文标题</h1>");
	expect(html).not.toContain("旧标题");
	expect(html).not.toContain(prefix);
	expect(html).toContain("http://paper.internal/images/0");
	expect(imageStatuses).toEqual([200, 404]);
	expect((await env.FILES.head(pdfKey))?.httpMetadata?.contentType).toBe("application/pdf");
	const pdf = await request("pdf");
	expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
	expect(pdf.headers.get("Content-Disposition")).toContain("paper-1.pdf");
	expect(pdf.headers.get("X-Paper-Version")).toBe("v1");
	expect(pdf.headers.get("Cache-Control")).toContain("no-store");
	expect(pdf.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(bytes);
	expect(render).toHaveBeenCalledOnce();
	await env.DB.prepare("UPDATE papers SET version = 'v2'").run();
	await failure(await request("pdf"), 409, "PAPER_CONFLICT");
	await failure(await request("pdf", "v2"), 404, "PDF_NOT_FOUND");
});

it("rejects missing files, invalid Markdown and mismatched R2 keys before launching a browser", async () => {
	await seed(illustrated, { [image]: { key: "papers/2/v1/" + image } });
	await failure(await request("generate"), 422, "MISSING_IMAGE");
	await env.FILES.put(sourceKey, "# 标题\n\n不规范正文");
	await failure(await request("generate"), 422, "INVALID_ABSTRACT");
	await env.FILES.delete(sourceKey);
	await failure(await request("generate"), 404, "FILE_NOT_FOUND");
	await env.DB.prepare("UPDATE papers SET markdown_key = 'fonts/times.ttf'").run();
	await failure(await request("generate"), 422, "INVALID_PAPER");
	expect(render).not.toHaveBeenCalled();
	expect(await env.FILES.head(pdfKey)).toBeNull();
});

it.each([
	["UPDATE papers SET version = 'v2'"],
	["UPDATE courses SET name = '另一门课程'"],
	["DELETE FROM papers"],
])("checks again after a concurrent change while rendering: %s", async (sql) => {
	await seed();
	render.mockImplementationOnce(async () => {
		await env.DB.prepare(sql).run();
		return bytes;
	});
	await failure(await request("generate"), 409, "PAPER_CONFLICT");
	expect(await env.FILES.head(pdfKey)).toBeNull();
});

it("reports a concurrent replacement instead of an image error from the retired paper", async () => {
	await seed();
	render.mockImplementationOnce(async () => {
		await env.DB.prepare("UPDATE papers SET version = 'v2'").run();
		throw new GenerationError("INVALID_IMAGE", "无法解码图片。");
	});
	await failure(await request("generate"), 409, "PAPER_CONFLICT");
});

it("removes only the retired output if a replacement races the final R2 write", async () => {
	await seed();
	const next = "papers/1/v2/paper.pdf";
	const files = Object.assign({}, env.FILES, {
		get: env.FILES.get.bind(env.FILES),
		delete: env.FILES.delete.bind(env.FILES),
		async put(key: string, data: Uint8Array) {
			const saved = await env.FILES.put(key, data);
			await env.DB.prepare("UPDATE papers SET version = 'v2'").run();
			await env.FILES.put(next, bytes);
			return saved;
		},
	});
	await expect(request("generate", "v1", files)).rejects.toMatchObject({
		status: 409,
		code: "PAPER_CONFLICT",
	});
	expect(await env.FILES.head(pdfKey)).toBeNull();
	expect(await env.FILES.head(next)).not.toBeNull();
});

it("does not stream a PDF when the source changes during the R2 read", async () => {
	await seed();
	await env.FILES.put(pdfKey, bytes);
	const files = Object.assign({}, env.FILES, {
		async get(key: string) {
			const pdf = await env.FILES.get(key);
			await env.DB.prepare("DELETE FROM papers").run();
			return pdf;
		},
	});
	await expect(request("pdf", "v1", files)).rejects.toMatchObject({
		status: 409,
		code: "PAPER_CONFLICT",
	});
});

it("preserves the last good PDF on browser and storage errors and redacts unexpected errors", async () => {
	await seed();
	await env.FILES.put(pdfKey, bytes);
	render.mockRejectedValueOnce(new GenerationError("BROWSER_LIMIT", "已达到用量限制。", 429));
	await failure(await request("generate"), 429, "BROWSER_LIMIT");
	render.mockRejectedValueOnce(new Error("internal secret"));
	const response = await request("generate");
	expect(response.status).toBe(500);
	expect(await response.text()).not.toContain("internal secret");
	const files = Object.assign({}, env.FILES, {
		get: env.FILES.get.bind(env.FILES),
		put: vi.fn().mockRejectedValue(new Error("write failed")),
	});
	await expect(request("generate", "v1", files)).rejects.toMatchObject({
		status: 503,
		code: "R2_WRITE",
	});
	expect(new Uint8Array(await (await request("pdf")).arrayBuffer())).toEqual(bytes);
});

it("explains how to recover when the paper migration has not been applied", async () => {
	await env.DB.prepare("DROP TABLE papers").run();
	await failure(await request("generate"), 503, "PAPER_SCHEMA_MISSING");
});

it("distinguishes temporarily unavailable R2 from a missing paper", async () => {
	await seed();
	const files = Object.assign({}, env.FILES, {
		get: vi.fn().mockRejectedValue(new Error("unavailable")),
	});
	for (const action of ["generate", "pdf"] as const) {
		await expect(request(action, "v1", files)).rejects.toMatchObject({
			status: 503,
			code: "R2_READ",
		});
	}
	expect(render).not.toHaveBeenCalled();
});

function batchRequest(action: "generate" | "pdf") {
	return exports.default.fetch(base + action, {
		method: action === "generate" ? "POST" : "GET",
		headers: { "X-Confirm-Paper": "v1", "X-Paper-Batch": "1" },
	});
}

it("allows only one render per version and never regenerates an existing PDF in a batch", async () => {
	await seed();
	render.mockImplementationOnce(async () => {
		await failure(await batchRequest("generate"), 409, "PDF_IN_PROGRESS");
		return bytes;
	});
	expect((await request("generate")).ok).toBe(true);
	await failure(await batchRequest("generate"), 409, "PDF_EXISTS");
	expect(render).toHaveBeenCalledOnce();
	const pdf = await batchRequest("pdf");
	expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(bytes);
	expect((await request("generate")).ok).toBe(true);
	expect(render).toHaveBeenCalledTimes(2);
});

it("recovers from an interrupted or failed render and skips courses submitted during the batch", async () => {
	await seed();
	await env.DB.prepare(
		"UPDATE papers SET generating_version = version, generating_until = unixepoch() - 1",
	).run();
	render.mockImplementationOnce(async () => {
		await env.DB.prepare("UPDATE courses SET submitted = 1").run();
		return bytes;
	});
	await failure(await batchRequest("generate"), 409, "COURSE_SUBMITTED");
	expect(await env.FILES.head(pdfKey)).toBeNull();
	await failure(await batchRequest("generate"), 409, "COURSE_SUBMITTED");
	expect(render).toHaveBeenCalledOnce();
	await env.DB.prepare("UPDATE courses SET submitted = 0").run();
	expect((await batchRequest("generate")).ok).toBe(true);
	await env.DB.prepare("UPDATE courses SET submitted = 1").run();
	await failure(await batchRequest("pdf"), 409, "COURSE_SUBMITTED");
	expect((await request("pdf")).ok).toBe(true);
});

it.each(["manual", "labor", "publicWelfare"])(
	"keeps a %s paper available after only the online catalog advances",
	async (source) => {
		await seed();
		await env.DB.batch([
			env.DB.prepare(
				`UPDATE sync_runs SET catalog_sources = '["labor","publicWelfare"]' WHERE id = 'run'`,
			),
			env.DB.prepare("UPDATE courses SET source = ?, last_run_id = ? WHERE id = 1").bind(
				source,
				source === "manual" ? "manual" : "run",
			),
			env.DB.prepare(
				"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('next', 'partial', 1)",
			),
		]);
		expect((await batchRequest("generate")).ok).toBe(true);
		expect((await batchRequest("pdf")).ok).toBe(true);
	},
);
