import puppeteer from "@cloudflare/puppeteer";
import type { HTTPRequest, Page } from "@cloudflare/puppeteer";
import { GenerationError } from "./error";
import { printPaper } from "./print";

// Miniflare currently implements HTTP/CDP sessions but not outboundByHost RPC.
// Serialize local responses so large font bodies don't pile up in the isolate.
async function localResources(page: Page, resources: Fetcher) {
	await page.setRequestInterception(true);
	async function serve(request: HTTPRequest) {
		if (request.url().startsWith("data:")) {
			return request.continue();
		}
		if (new URL(request.url()).origin !== "http://paper.internal") {
			return request.abort();
		}
		const response = await resources.fetch(request.url());
		await request.respond({
			status: response.status,
			headers: Object.fromEntries(response.headers),
			body: new Uint8Array(await response.arrayBuffer()),
		});
	}
	let pending = Promise.resolve();
	page.on("request", (request) => {
		pending = pending
			.then(() => serve(request))
			.catch(() => request.abort().catch(() => undefined));
	});
}

export async function renderPdf(binding: BrowserRun, resources: Fetcher, html: string) {
	try {
		const browser = await puppeteer.launch(
			binding,
			import.meta.env.DEV
				? {}
				: {
						outboundByHost: { "paper.internal": resources },
						guardrails: { allowedDomains: [] },
					},
		);
		try {
			const page = await browser.newPage();
			if (import.meta.env.DEV) {
				await localResources(page, resources);
			}
			return await printPaper(page, html);
		} finally {
			await browser.close();
		}
	} catch (error) {
		if (error instanceof GenerationError) {
			throw error;
		}
		if (import.meta.env.DEV) console.error(error);
		if (error instanceof Error && /\b429\b|rate limit|browser time limit/i.test(error.message)) {
			throw new GenerationError(
				"BROWSER_LIMIT",
				"Browser Run 启动过于频繁或额度已用完，请稍后重试。",
				429,
			);
		}
		throw new GenerationError(
			"BROWSER_FAILED",
			"浏览器渲染失败，请检查 Browser Run 绑定和用量后重试。",
			503,
		);
	}
}
