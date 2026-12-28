import { env, exports } from "cloudflare:workers";
import { strFromU8, unzipSync } from "fflate";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { listPapers } from "../src/catalog";
import { uploadPaper } from "../src/papers";
import { seedCourse } from "./fixtures";

const url = "https://paper-management/courses/1/paper";
const fileName = "管理学原理.md";
const png = Uint8Array.from(
	atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	),
	(char) => char.charCodeAt(0),
);
const figure = new File([png], "模型.png", { type: "image/png" });
const path = "管理学原理/模型.png";
function manuscript(body: string, title = "标题") {
	return [
		"# " + title,
		"摘要：主题。",
		"关键词：管理；实践",
		"## 引言",
		body,
		"## 参考文献",
		"[1] 作者. 题名[J].",
	].join("\n\n");
}

const source =
	"\uFEFF" +
	manuscript(
		[
			"正文[1]。",
			"![模型](./" + path + ")",
			"资料来源：整理。",
			"![复用](" + encodeURI(path) + ")",
			"资料来源：整理。",
		].join("\n\n"),
		"管理 &amp; 实践",
	).replaceAll("\n", "\r\n");

beforeEach(async () => {
	await seedCourse();
});

function form(text: string, images: Array<File> = [], name = fileName) {
	const body = new FormData();
	body.set("markdown", new File([text], name, { type: "text/markdown" }));
	for (const image of images) {
		body.append("images", image);
	}
	return body;
}

const replacement = () => form(manuscript("新正文[1]。", "新论文"));

function request(body: FormData, version?: string) {
	return new Request(url, {
		method: "POST",
		body,
		headers: version ? { "X-Confirm-Paper": version } : {},
	});
}

function remove(version: string) {
	return exports.default.fetch(url, { method: "DELETE", headers: { "X-Confirm-Paper": version } });
}

async function create() {
	const response = await exports.default.fetch(request(form(source, [figure])));
	expect(response.status).toBe(200);
	const { data } = await response.json<{
		data: { title: string; version: string; uploadedAt: string };
	}>();
	expect(data.title).toBe("管理 & 实践");
	expect(data.uploadedAt).toBeTruthy();
	return data.version;
}

function current() {
	return env.DB.prepare("SELECT version FROM papers WHERE course_id = 1").first<string>("version");
}

const list = async () => (await exports.default.fetch("https://paper-management/papers")).json();

async function keys() {
	return (await env.FILES.list()).objects.map((item) => item.key);
}

it("stores the title, immutable keys and checksums, and downloads the original relative source tree", async () => {
	const version = await create();
	const prefix = `papers/1/${version}/`;
	const paper = await env.DB.prepare("SELECT * FROM papers").first<{
		title: string;
		sha256: string;
		markdown_key: string;
		assets: string;
	}>();
	expect(paper?.title).toBe("管理 & 实践");
	expect(paper?.sha256).toMatch(/^[a-f0-9]{64}$/);
	expect(paper?.markdown_key).toBe(prefix + fileName);
	expect(JSON.parse(paper!.assets)).toEqual({
		[path]: { key: prefix + path, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
	});
	expect((await env.FILES.head(prefix + path))?.httpMetadata?.contentType).toBe("image/png");
	const response = await exports.default.fetch(url);
	expect(response.headers.get("Content-Type")).toBe("application/zip");
	const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
	expect(files[fileName]).toEqual(new TextEncoder().encode(source));
	expect(files[path]).toEqual(png);
	expect(JSON.parse(strFromU8(files["manifest.json"]))).toEqual({
		courses: [{ courseId: 1, fileName, title: "管理 & 实践", version }],
	});
	await env.FILES.delete(prefix + path);
	expect((await exports.default.fetch(url)).status).toBe(404);
});

it("requires an exact confirmation, removes retired files, and preserves submission on replacement and deletion", async () => {
	const version = await create();

	for (const invalid of [undefined, "none", "stale"]) {
		expect((await exports.default.fetch(request(replacement(), invalid))).status).toBe(409);
	}
	expect(await current()).toBe(version);
	await env.DB.prepare("UPDATE courses SET submitted = 1, submitted_at = CURRENT_TIMESTAMP").run();
	const response = await exports.default.fetch(request(replacement(), version));
	expect(response.status).toBe(200);
	const latest = await current();
	expect(latest).not.toBe(version);
	expect(await keys()).toEqual([`papers/1/${latest}/${fileName}`]);
	expect((await remove(version)).status).toBe(409);
	expect((await remove(latest!)).status).toBe(200);
	expect(await current()).toBeNull();
	expect(await keys()).toEqual([]);
	expect((await exports.default.fetch(request(replacement()))).status).toBe(409);
	expect((await exports.default.fetch(request(replacement(), "none"))).status).toBe(200);
	expect(await env.DB.prepare("SELECT submitted FROM courses").first("submitted")).toBe(1);
});

it("keeps manual Markdown uploads, downloads and deletion independent of platform catalogs", async () => {
	await env.DB.prepare(
		"UPDATE courses SET source = 'manual', last_run_id = 'manual' WHERE id = 1",
	).run();
	const version = await create();
	await env.DB.prepare(
		"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('next', 'succeeded', 1)",
	).run();
	expect((await exports.default.fetch(url)).status).toBe(200);
	expect((await remove(version)).status).toBe(200);
	expect(await current()).toBeNull();
});

it("rejects an old course even if it still owns a paper", async () => {
	const version = await create();
	await env.DB.prepare(
		"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('next', 'succeeded', 1)",
	).run();
	expect((await exports.default.fetch(request(form(source, [figure]), version))).status).toBe(404);
	expect((await exports.default.fetch(url)).status).toBe(404);
	expect((await remove(version)).status).toBe(404);
	expect(await current()).toBe(version);
});

it("discards a partly written replacement after R2 failure and keeps the current version readable", async () => {
	const version = await create();
	const original = await keys();
	const put = vi
		.fn()
		.mockImplementationOnce((key: string, bytes: ArrayBuffer) => env.FILES.put(key, bytes))
		.mockRejectedValueOnce(new Error("R2 write failed"));
	const bindings = {
		...env,
		FILES: Object.assign({}, env.FILES, { put, delete: env.FILES.delete.bind(env.FILES) }),
	};
	const response = await uploadPaper(request(form(source, [figure]), version), bindings, 1);
	expect(response.status).toBe(503);
	expect(put).toHaveBeenCalledTimes(2);
	expect(await current()).toBe(version);
	expect(await keys()).toEqual(original);
	expect((await exports.default.fetch(url)).status).toBe(200);
});

it("checks submission again before publishing and retries failed cleanup", async () => {
	const put = vi.fn(async (key: string, bytes: ArrayBuffer) => {
		await env.DB.prepare(
			"UPDATE courses SET submitted = 1, submitted_at = CURRENT_TIMESTAMP",
		).run();
		return env.FILES.put(key, bytes);
	});
	const cleanup = vi
		.fn()
		.mockRejectedValueOnce(new Error("R2 delete failed"))
		.mockImplementationOnce((keys: Array<string>) => env.FILES.delete(keys));
	const bindings = { ...env, FILES: Object.assign({}, env.FILES, { put, delete: cleanup }) };
	const response = await uploadPaper(request(replacement()), bindings, 1);
	expect(response.status).toBe(409);
	expect(cleanup).toHaveBeenCalledTimes(2);
	expect(await current()).toBeNull();
	expect(await keys()).toEqual([]);
});

it("rolls back uploaded objects if the database rejects the final version switch", async () => {
	const version = await create();
	const original = await keys();
	await env.DB.prepare(
		"CREATE TRIGGER fail_save BEFORE UPDATE ON papers BEGIN SELECT RAISE(ABORT, 'failed'); END",
	).run();
	const response = await exports.default.fetch(request(form(source, [figure]), version));
	expect(response.status).toBe(503);
	expect(await current()).toBe(version);
	expect(await keys()).toEqual(original);
});

it("only publishes one of two competing uploads and discards the losing version", async () => {
	const version = await create();
	const responses = await Promise.all(
		["甲", "乙"].map((title) =>
			exports.default.fetch(request(form(manuscript("正文[1]。", title)), version)),
		),
	);
	expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);
	expect(await keys()).toEqual([`papers/1/${await current()}/${fileName}`]);
});

it("rejects invalid content, unsafe references and mismatched uploads before any object write", async () => {
	const badEncoding = new FormData();
	badEncoding.set("markdown", new File([new Uint8Array([255, 255])], fileName));
	const duplicate = form(source, [figure]);
	duplicate.append("markdown", new File([source], fileName));
	for (const body of [
		new FormData(),
		badEncoding,
		duplicate,
		form("# 标题\n正文", [], "论文.docx"),
		form("# 标题\n正文", [], "../课程.md"),
		form("## 论文要求\n内容"),
		form("# 标题"),
		form("# <i></i>\n\n正文"),
		form("# ![伪标题](./管理学原理/模型.png)\n\n正文", [figure]),
		form("# 标题\n正文\n\n# 第二个"),
		form("# 标题\n\n> # 第二个\n\n正文"),
		form("# 标题\n\n<img src='https://example.com/a.png'>"),
		form("~~~\n# 伪标题\n~~~"),
		form(source),
		form(source, [figure, figure]),
		form(source, [new File(["fake"], "模型.png")]),
		form(source, [new File([png], "模型.png", { type: "image/jpeg" })]),
		form(source.replaceAll("模型.png", "模型.jpg"), [new File([png], "模型.jpg")]),
		form(manuscript("正文[1]。"), [figure]),
		form(manuscript("正文[1]。"), [new File([png], "a.svg")]),
		...[
			"../模型.png",
			"/" + path,
			"C:/模型.png",
			"./管理学原理/%2e%2e/模型.png",
			"./其他/模型.png",
			"https://example.com/a.png",
			"//example.com/a.png",
			"data:image/png;base64,AAAA",
		].map((ref) => form(manuscript("正文[1]。\n\n![模型](" + ref + ")\n\n资料来源：整理。"))),
		form("# 标题\n\n![图][img]\n\n[img]: https://example.com/fake.jpg"),
	]) {
		const response = await exports.default.fetch(request(body));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			ok: false,
			error: { message: expect.any(String) },
		});
	}
	expect(await keys()).toEqual([]);
	expect(await current()).toBeNull();
});

it("checks Markdown bytes, individual image sizes and file counts", async () => {
	for (const body of [
		form("# 标题\n\n" + "a".repeat(1024 * 1024)),
		form(source, [new File([new Uint8Array(5 * 1024 * 1024 + 1)], "模型.png")]),
		form(
			source,
			Array.from({ length: 21 }, () => figure),
		),
	]) {
		expect((await exports.default.fetch(request(body))).status).toBe(413);
	}
	expect(await keys()).toEqual([]);
});

it("rejects invalid paper structure with a specific error before storing any objects", async () => {
	for (const [body, code] of [
		["&nbsp;", "INVALID_MARKDOWN"],
		["&#8203;", "INVALID_MARKDOWN"],
		["\u200B\u200D", "INVALID_MARKDOWN"],
		["## 小标题", "INVALID_MARKDOWN"],
		["正文[1]。\n\n### （一）手动编号", "INVALID_HEADING"],
		["正文[1]。\n\n![模型](./" + path + ")", "INVALID_SOURCE"],
		["正文[1]。\n\n|列|\n|---|\n|值|", "INVALID_TABLE"],
		["正文[1]。\n\n> 引用", "UNSUPPORTED_MARKDOWN"],
		["正文[1]。\n\n~~~js\nconst value = 1;\n~~~", "UNSUPPORTED_MARKDOWN"],
		["正文[1]。<i>内容</i>", "UNSUPPORTED_MARKDOWN"],
		["正文[2]。", "INVALID_CITATION"],
	]) {
		const response = await exports.default.fetch(request(form(manuscript(body))));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
	}
	expect(await keys()).toEqual([]);
	expect(await current()).toBeNull();
});

it("only reports the current PDF and cleans generated files on replacement and deletion", async () => {
	const version = await create();
	const pdf = `papers/1/${version}/paper.pdf`;
	await env.FILES.put(pdf, "pdf");
	expect(await list()).toMatchObject({ data: [{ paper: { version, pdfReady: true } }] });
	const zip = await exports.default.fetch(url);
	expect(unzipSync(new Uint8Array(await zip.arrayBuffer()))["paper.pdf"]).toBeUndefined();
	expect((await exports.default.fetch(request(replacement(), version))).status).toBe(200);
	expect(await env.FILES.head(pdf)).toBeNull();
	await env.FILES.put(pdf, "stale");
	const latest = await current();
	expect(await list()).toMatchObject({ data: [{ paper: { version: latest, pdfReady: false } }] });
	const nextPdf = `papers/1/${latest}/paper.pdf`;
	await env.FILES.put(nextPdf, "pdf");
	expect((await remove(latest!)).status).toBe(200);
	expect(await env.FILES.head(nextPdf)).toBeNull();
	expect(await keys()).toEqual([pdf]);
});

it("rejects metadata names that collide with the manifest or disappear during import", async () => {
	for (const name of [
		"AGENTS.md",
		"AGENTS.md.md",
		"manifest.JSON.md",
		"__MACOSX.md",
		"._论文.md",
	]) {
		expect((await exports.default.fetch(request(form("# 题\n\n正文", [], name)))).status).toBe(400);
	}
	const hidden = form(
		manuscript("正文[1]。\n\n![模型](./管理学原理/._图.png)\n\n资料来源：整理。"),
		[new File([png], "._图.png")],
	);
	expect((await exports.default.fetch(request(hidden))).status).toBe(400);
});

const image = (file: File) =>
	request(
		form(manuscript("正文[1]。\n\n![模型](./管理学原理/" + file.name + ")\n\n资料来源：整理。"), [
			file,
		]),
	);

it("rejects truncated images, zero dimensions and empty image data, and accepts a complete JPEG", async () => {
	// A 1 × 1 monochrome JPEG with a single scan.
	const jpeg = Uint8Array.from(
		atob(
			"/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=",
		),
		(char) => char.charCodeAt(0),
	);
	for (const file of [
		new File([png.slice(0, 16)], "图.png"),
		new File([png.slice(0, -1)], "图.png"),
		new File([png.slice().fill(0, 16, 20)], "图.png"),
		new File([png.slice(0, 33), png.slice(-12)], "图.png"),
		new File([new Uint8Array([255, 216, 255, 217])], "图.jpg"),
		new File([jpeg.slice(0, -1)], "图.jpg"),
		new File([jpeg.slice().fill(0, 76, 78)], "图.jpg"),
		new File([jpeg.slice(0, -3), jpeg.slice(-2)], "图.jpg"),
	]) {
		const response = await exports.default.fetch(image(file));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code: "INVALID_IMAGE" } });
	}
	const response = await exports.default.fetch(
		image(new File([jpeg], "图.JPEG", { type: "image/jpeg" })),
	);
	expect(response.status).toBe(200);
});

it("recovers a committed replacement if D1 loses the acknowledgement", async () => {
	const previous = await create();
	const lost = vi.fn(async (statement: D1PreparedStatement) => {
		await statement.first();
		throw new Error("Response lost");
	});
	const DB = Object.assign({}, env.DB, {
		prepare(query: string) {
			const statement = env.DB.prepare(query);
			if (!query.includes("INSERT INTO papers")) {
				return statement;
			}
			return {
				bind: (...values: Array<unknown>) => ({ first: () => lost(statement.bind(...values)) }),
			};
		},
	});
	const response = await uploadPaper(request(replacement(), previous), { ...env, DB }, 1);
	expect(lost).toHaveBeenCalledOnce();
	expect(response.status).toBe(200);
	const latest = await current();
	expect(latest).not.toBe(previous);
	expect(await response.json()).toMatchObject({ data: { title: "新论文", version: latest } });
	expect(await keys()).toEqual([`papers/1/${latest}/${fileName}`]);
	expect((await exports.default.fetch(url)).status).toBe(200);
});

it("keeps paper metadata available if a PDF status lookup fails", async () => {
	const version = await create();
	const head = vi.fn().mockRejectedValueOnce(new Error("unavailable"));
	const response = await listPapers(env.DB, Object.assign({}, env.FILES, { head }));
	expect(head).toHaveBeenCalledWith(`papers/1/${version}/paper.pdf`);
	expect(await response.json()).toMatchObject({ data: [{ paper: { version, pdfReady: false } }] });
});
