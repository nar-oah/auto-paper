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

	it("reports retryable discovery errors without exposing upstream details", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockRejectedValueOnce(new Error("private"))
				.mockResolvedValueOnce(new Response("unreachable", { status: 424 }))
				.mockResolvedValueOnce(new Response("not json"))
				.mockResolvedValueOnce(Response.json({ status: "fail", data: {} }))
				.mockResolvedValueOnce(Response.json({ data: null })),
		);
		for (let i = 0; i < 5; i++) {
			await expect(discoverPlatforms()).rejects.toMatchObject({
				message: "PLATFORM_DISCOVERY",
				retryable: true,
			});
		}
	});
});
