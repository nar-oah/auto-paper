import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { storeDocument, wordExtension } from "../src/documents";

const platform = "https://canvards.taiskeji.com";
const origin = "https://s3.taiskeji.com";
const material = {
	id: 3,
	name: "示例",
	fileName: "封面.doc",
	uploadPath: origin + "/upfiles/sample.doc",
};
const save = () => storeDocument(env.FILES, 1, 2, material, "doc", platform);

afterEach(() => vi.unstubAllGlobals());

describe("Word candidates", () => {
	it("skips linked PDFs before checking the Word download host", () => {
		expect(wordExtension("", "http://files.example.org/reading.pdf", platform)).toBeNull();
		expect(() => wordExtension("", "http://files.example.org/reading.doc", platform)).toThrow(
			"UNSAFE_DOWNLOAD_URL",
		);
	});

	it("limits attachments to the storage host of the discovered platform", () => {
		const other = "https://school.new-site.edu.cn";
		expect(wordExtension("a.doc", "https://s3.new-site.edu.cn/a.doc", other)).toBe("doc");
		expect(() => wordExtension("a.doc", origin + "/a.doc", other)).toThrow("UNSAFE_DOWNLOAD_URL");
	});

	it.each([
		["报告.DOC", "/one.DoC", "doc"],
		["封面.docx", "/get?id=42", "docx"],
		["课件", "/sample%2EdOcX?name=foo.pdf", "docx"],
		["课件", "/sample.pdf?name=foo.doc", null],
		["幻灯片.PPT", "/sample.ppt", null],
		["视频", "/sample.mp4", null],
		["讲义.doc.pdf", "/sample.pdf", null],
	])("compares %s with %s", (name, path, expected) => {
		expect(wordExtension(name, origin + path, platform)).toBe(expected);
	});

	it.each([
		["无后缀", "/get?file=one.doc"],
		["封面.doc", "/sample.docx"],
		["课件.pdf", "/sample.doc"],
		["文档.docx", "/sample.mp4"],
	])("reports ambiguous %s with %s", (name, path) => {
		expect(() => wordExtension(name, origin + path, platform)).toThrow("FILE_TYPE_UNKNOWN");
	});

	it.each([
		"http://s3.taiskeji.com/a.doc",
		"https://s3.taiskeji.com.evil.invalid/a.doc",
		"https://s3.taiskeji.com:1234/a.doc",
		"https://user@s3.taiskeji.com/a.doc",
		"https://localhost/a.doc",
		"/a.doc",
		origin + "/bad%zz.doc",
	])("blocks unsafe URL %s", (url) => {
		expect(() => wordExtension("a.doc", url, platform)).toThrow("UNSAFE_DOWNLOAD_URL");
	});
});

describe("private document downloads", () => {
	it("fetches every sync and only stores one object per distinct hash", async () => {
		const get = vi
			.fn()
			.mockResolvedValueOnce(new Response("abc"))
			.mockResolvedValueOnce(new Response("abc"))
			.mockResolvedValueOnce(new Response("new"));
		vi.stubGlobal("fetch", get);
		const first = await save();
		const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
		expect(first).toEqual({ key: `requirements/1/2/3/${sha256}.doc`, sha256, size: 3 });
		const current = await env.FILES.head(first.key);
		expect(current).not.toBeNull();
		expect(await save()).toEqual(first);
		expect((await env.FILES.head(first.key))?.version).toBe(current?.version);
		expect((await save()).key).not.toBe(first.key);
		expect(get).toHaveBeenCalledTimes(3);
		expect((await env.FILES.list({ prefix: "requirements/1/2/3/" })).objects).toHaveLength(2);
		expect(await (await env.FILES.get(first.key))?.text()).toBe("abc");
	});

	it("follows a safe relative redirect without forwarding credentials", async () => {
		const get = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "new.doc" } }))
			.mockResolvedValueOnce(new Response("data"));
		vi.stubGlobal("fetch", get);
		await save();
		expect(get.mock.calls.map(([url]) => url)).toEqual([
			material.uploadPath,
			origin + "/upfiles/new.doc",
		]);
		for (const [, init] of get.mock.calls) {
			expect(init?.redirect).toBe("manual");
			expect(init?.headers).toEqual({ Referer: platform + "/" });
			expect(init?.body).toBeUndefined();
		}
	});

	it.each(["//evil.invalid/file.doc", "//s3.other.org/file.doc", "/other.pdf"])(
		"stops before requesting redirect %s",
		async (location) => {
			const get = vi
				.fn()
				.mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
			vi.stubGlobal("fetch", get);
			await expect(save()).rejects.toMatchObject({ retryable: false });
			expect(get).toHaveBeenCalledTimes(1);
		},
	);

	it("bounds redirect loops", async () => {
		const get = vi
			.fn()
			.mockResolvedValue(new Response(null, { status: 307, headers: { Location: "/loop.doc" } }));
		vi.stubGlobal("fetch", get);
		await expect(save()).rejects.toMatchObject({ code: "DOWNLOAD_REDIRECT" });
		expect(get).toHaveBeenCalledTimes(3);
	});

	it("rejects an oversized body even if the server omits the length", async () => {
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
				controller.close();
			},
		});
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream)));
		await expect(save()).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
	});

	it("classifies network errors without retaining the original response or URL", async () => {
		const get = vi
			.fn()
			.mockRejectedValueOnce(new Error("private detail"))
			.mockResolvedValueOnce(new Response("busy", { status: 503 }))
			.mockResolvedValueOnce(new Response("login", { headers: { "Content-Type": "text/html" } }));
		vi.stubGlobal("fetch", get);
		await expect(save()).rejects.toMatchObject({ message: "DOWNLOAD_NETWORK", retryable: true });
		await expect(save()).rejects.toMatchObject({ code: "DOWNLOAD_UNAVAILABLE", retryable: true });
		await expect(save()).rejects.toMatchObject({ code: "INVALID_FILE", retryable: false });
	});
});
