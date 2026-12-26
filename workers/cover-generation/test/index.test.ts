import { reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import worker from "../src/index";

const url = "https://cover-generation/covers";
const input = {
	paperId: "论文-01",
	courseName: "金融 & 经济",
	markdown: "    # 示例\n\n# 市场 < 风险 > 收益\n\n正文\n\n# 另一个标题",
};
const key = "papers/论文-01/cover.docx";

beforeEach(reset);

function request(body: unknown) {
	return new Request(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function expectFailure(response: Response, status: number, code: string) {
	expect(response.status).toBe(status);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({ ok: false, error: { code } });
}

it("stores the cover with DOCX metadata before returning its key over the binding", async () => {
	const response = await exports.default.fetch(request(input));
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({ ok: true, data: { key } });

	const file = await env.FILES.get(key);
	expect(file?.httpMetadata?.contentType).toBe(
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	);
	const zip = new PizZip(await file!.arrayBuffer());
	const xml = zip.file("word/document.xml")?.asText();
	expect(xml).toContain("金融 &amp; 经济");
	expect(xml).toContain("市场 &lt; 风险 &gt; 收益");
	expect(xml).not.toMatch(/示例|正文|另一个标题|\{\{/);
});

it("only serves POST /covers", async () => {
	const response = await exports.default.fetch(url);
	await expectFailure(response, 405, "METHOD_NOT_ALLOWED");
	expect(response.headers.get("Allow")).toBe("POST");
	await expectFailure(await exports.default.fetch(url + "/other"), 404, "NOT_FOUND");
});

it("rejects invalid JSON, missing fields and unsafe R2 keys before writing", async () => {
	const malformed = new Request(url, { method: "POST", body: "{" });
	await expectFailure(await exports.default.fetch(malformed), 400, "INVALID_PARAMETER");
	for (const body of [
		null,
		{},
		{ ...input, paperId: 5 },
		...["", " ", ".", "..", "a/b", String.raw`a\b`, "论文".repeat(170)].map((paperId) => ({
			...input,
			paperId,
		})),
		{ ...input, courseName: " " },
		{ ...input, courseName: "A\u0000B" },
		{ ...input, courseName: "A\uD800" },
		{ ...input, markdown: "# A\uFFFE" },
		{ ...input, markdown: null },
		{ ...input, markdown: "\n" },
	]) {
		await expectFailure(await exports.default.fetch(request(body)), 400, "INVALID_PARAMETER");
	}
	expect((await env.FILES.list()).objects).toEqual([]);
});

it("does not write a cover without an H1", async () => {
	const missing = request({ ...input, markdown: "~~~\n# 示例\n~~~\n## 摘要" });
	await expectFailure(await exports.default.fetch(missing), 400, "MISSING_PAPER_TITLE");
	expect((await env.FILES.list()).objects).toEqual([]);
});

it.each([
	"题".repeat(31),
	"A".repeat(61),
	// No break can fit both lines when the midpoint falls inside a full-width character.
	"A" + "题".repeat(29) + "B",
])("rejects %s instead of storing a truncated title", async (title) => {
	const response = await exports.default.fetch(request({ ...input, markdown: `# ${title}` }));
	await expectFailure(response, 400, "PAPER_TITLE_TOO_LONG");
	expect((await env.FILES.list()).objects).toEqual([]);
});

it("does not write or expose details when rendering fails", async ({ onTestFinished }) => {
	const render = vi.spyOn(Docxtemplater.prototype, "render").mockImplementationOnce(() => {
		throw new Error("private details");
	});
	onTestFinished(() => render.mockRestore());
	await expectFailure(await worker.fetch(request(input), env), 500, "TEMPLATE_RENDER_FAILED");
	expect((await env.FILES.list()).objects).toEqual([]);
});

it("returns a safe failure if R2 rejects the write or returns no object", async () => {
	const put = vi
		.fn()
		.mockRejectedValueOnce(new Error("private details"))
		.mockResolvedValueOnce(null);
	const bindings = { ...env, FILES: Object.assign({}, env.FILES, { put }) };
	await expectFailure(await worker.fetch(request(input), bindings), 503, "R2_WRITE");
	await expectFailure(await worker.fetch(request(input), bindings), 503, "R2_WRITE");
	expect(put).toHaveBeenCalledTimes(2);
});
