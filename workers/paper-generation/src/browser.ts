import puppeteer from "@cloudflare/puppeteer";
import { GenerationError } from "./error";
import { printPaper } from "./print";

export async function renderPdf(binding: BrowserRun, resources: Fetcher, html: string) {
	try {
		const browser = await puppeteer.launch(binding, {
			outboundByHost: { "paper.internal": resources },
			guardrails: { allowedDomains: [] },
		});
		try {
			return await printPaper(await browser.newPage(), html);
		} finally {
			await browser.close();
		}
	} catch (error) {
		if (error instanceof GenerationError) {
			throw error;
		}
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
