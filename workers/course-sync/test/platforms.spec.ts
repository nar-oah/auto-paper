import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { discoverPlatforms } from "../src/platforms";

afterEach(() => vi.unstubAllGlobals());

describe("Microlink discovery", () => {
	it("requests all three school links every run and keeps only their origins", async () => {
		const data = {
			online: "https://online.example.com/",
			labor: "https://labor.example.com/login?from=school",
			publicWelfare: "https://Welfare.example.com/#login",
		};
		const http = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "success", data }))
			.mockResolvedValueOnce(
				Response.json({ data: { ...data, online: "https://updated.example.org/" } }),
			);
		vi.stubGlobal("fetch", http);
		expect(await discoverPlatforms()).toEqual({
			online: "https://online.example.com",
			labor: "https://labor.example.com",
			publicWelfare: "https://welfare.example.com",
		});
		expect((await discoverPlatforms()).online).toBe("https://updated.example.org");
		expect(http).toHaveBeenCalledTimes(2);
		const [input, init] = http.mock.calls[0];
		const url = new URL(String(input));
		expect(url.origin + url.pathname).toBe("https://api.microlink.io/");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			url: "https://www.bjbuft.edu.cn/index.htm",
			meta: "false",
			"data.online.selector": 'a:contains("在线课程测评考试平台")',
			"data.online.attr": "href",
			"data.labor.selector": 'a:contains("劳动课程测评考试平台")',
			"data.labor.attr": "href",
			"data.publicWelfare.selector": 'a:contains("公益课程平台")',
			"data.publicWelfare.attr": "href",
		});
		expect(init?.method ?? "GET").toBe("GET");
		expect(init?.signal).toBeInstanceOf(AbortSignal);
		expect(init?.headers).toBeUndefined();
		expect(init?.body).toBeUndefined();
	});

	it.each([
		null,
		123,
		"javascript:void(0)",
		"http://bad.example",
		"https://user@bad.example",
		"https://bad.example:8443",
		"//bad.example",
		"https://localhost",
		"https://app.localhost",
		"https://127.0.0.1",
		"https://[::1]",
	])("skips missing and invalid links independently (%s)", async (labor) => {
		const online = "https://valid.example";
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: { online, labor } })));
		expect(await discoverPlatforms()).toEqual({ online, labor: null, publicWelfare: null });
	});

	it("reads the school's nested link labels when Microlink exhausts its daily limit", async () => {
		const http = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "fail", code: "ERATE" }, { status: 429 }))
			.mockResolvedValueOnce(
				new Response(`
					<a href="https://online.example.org/login"><div><h3>在线课程测评考试平台</h3><p>查看详情</p></div></a>
					<a href="https://labor.example.org/"><h3>劳动课程测评考试平台</h3></a>
					<a href="https://welfare.example.org/?from=home"><h3>公益课程平台</h3></a>
				`),
			);
		vi.stubGlobal("fetch", http);
		expect(await discoverPlatforms()).toEqual({
			online: "https://online.example.org",
			labor: "https://labor.example.org",
			publicWelfare: "https://welfare.example.org",
		});
		const [input, init] = http.mock.calls[1];
		expect(input).toBe("https://www.bjbuft.edu.cn/index.htm");
		expect(init?.redirect).toBe("manual");
		expect(init?.headers).toBeUndefined();
		expect(init?.body).toBeUndefined();
	});

	it("applies the same origin restrictions to the school's HTML", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockRejectedValueOnce(new Error("offline"))
				.mockResolvedValueOnce(
					new Response(`
					<a href="https://valid.example/">在线课程测评考试平台</a>
					<a href="https://user@invalid.example/">劳动课程测评考试平台</a>
					<a href="http://invalid.example/">公益课程平台</a>
				`),
				),
		);
		expect(await discoverPlatforms()).toEqual({
			online: "https://valid.example",
			labor: null,
			publicWelfare: null,
		});
	});

	it("retries only after both discovery requests fail without exposing upstream details", async () => {
		const http = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", http);
		for (const response of [
			new Response("unreachable", { status: 424 }),
			new Response("not json"),
			Response.json({ status: "fail", data: {} }),
			Response.json({ data: null }),
		]) {
			http.mockResolvedValueOnce(response).mockResolvedValueOnce(new Response("no links"));
			await expect(discoverPlatforms()).rejects.toMatchObject({
				message: "PLATFORM_DISCOVERY",
				retryable: true,
			});
		}
		expect(http).toHaveBeenCalledTimes(8);
	});
});
