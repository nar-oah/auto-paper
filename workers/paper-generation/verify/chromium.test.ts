import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { env, memoryUsage, threadCpuUsage } from "node:process";
import { parseMarkdown } from "@auto-paper/paper-source";
import puppeteer from "puppeteer-core";
import type { Page, Browser, HTTPRequest } from "puppeteer-core";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { renderHtml } from "../src/html";
import { printPaper } from "../src/print";
import { verifyPages } from "./pages";

let browser: Browser;
let chart: Buffer;
const fonts = env.FONT_DIR || resolve("../../.cloudflare/fonts");
const output = resolve("../../.cloudflare/pdf-check");

beforeAll(async () => {
	if (!env.CHROMIUM_PATH) {
		throw new Error("请设置 CHROMIUM_PATH 为本机 Chromium 可执行文件路径。");
	}
	browser = await puppeteer.launch({ executablePath: env.CHROMIUM_PATH, headless: true });
	const page = await browser.newPage();
	chart = Buffer.from(
		await page.evaluate(() => {
			const canvas = document.createElement("canvas");
			canvas.width = 1200;
			canvas.height = 800;
			const pen = canvas.getContext("2d")!;
			pen.fillStyle = "#185486";
			for (let i = 0; i < 5; i++) {
				pen.fillRect(50 + 230 * i, 700 - i * 150, 160, 100 + i * 150);
			}
			return canvas.toDataURL().split(",")[1];
		}),
		"base64",
	);
	await page.close();
});

afterAll(async () => browser?.close());

async function newPage(fault?: "missing" | "swapped" | "image") {
	const page = await browser.newPage();
	await page.setRequestInterception(true);
	async function serve(request: HTTPRequest) {
		const url = new URL(request.url());
		if (url.protocol === "data:") {
			return request.continue();
		}
		if (url.origin !== "http://paper.internal") {
			return request.abort();
		}
		if (url.pathname === "/images/0") {
			return request.respond({
				contentType: "image/png",
				body: fault === "image" ? "invalid" : chart,
			});
		}
		const file = /^\/fonts\/(simsun\.ttc|simhei\.ttf|times(?:bd)?\.ttf)$/.exec(url.pathname)?.[1];
		if (!file || fault === "missing") {
			return request.respond({ status: 404 });
		}
		const name = fault === "swapped" && file === "simsun.ttc" ? "simhei.ttf" : file;
		const body = await readFile(join(fonts, name)).catch(() => null);
		return request.respond({
			status: body ? 200 : 404,
			contentType: name.endsWith(".ttc") ? "font/collection" : "font/ttf",
			headers: { "Access-Control-Allow-Origin": "null" },
			body: body ?? "",
		});
	}
	page.on("request", (request) => {
		void serve(request);
	});
	return page;
}

async function print(page: Page, title: string, report = false) {
	const paragraphs = "用于验证边界处的图题和来源。\n\n".repeat(28);
	const rows = Array.from({ length: 90 }, (_, n) => `| R${n + 1} | 跨页演示 | ${n + 1} |`).join(
		"\n",
	);
	const text = `# ${title}

摘要：此页用于验证 PDF 的实际排版。

关键词：测试；排版

## 排版测试

正文引用[1]。

${paragraphs}![跨页示意](示例/chart.png)

资料来源：测试绘图

表：分页数据

| 行序号 | 测试列 | 样本数 |
| --- | --- | --- |
${rows}

资料来源：排版测试

## 结论

打印结束。

## 参考文献

[1] Knuth D E. The TeXbook[M]. Addison-Wesley, 1984.`;
	const before = memoryUsage().heapUsed;
	const cpu = threadCpuUsage();
	const paper = parseMarkdown(new TextEncoder().encode(text).buffer, "示例");
	const html = renderHtml("国际金融", paper, new Date("2026-12-01"));
	const { user, system } = threadCpuUsage(cpu);
	const heapDelta = memoryUsage().heapUsed - before;
	const started = performance.now();
	const pdf = await printPaper(page, html);
	if (report) {
		const metrics = {
			localParseAndHtmlCpuMs: (user + system) / 1000,
			localParseAndHtmlHeapDeltaBytes: heapDelta,
			localPrintWallMs: Math.round(performance.now() - started),
			htmlBytes: Buffer.byteLength(html),
			pdfBytes: pdf.byteLength,
		};
		await mkdir(output, { recursive: true });
		await writeFile(join(output, title + ".json"), JSON.stringify(metrics, null, 2));
	}
	return pdf;
}

it("rejects missing fonts even when the host has locally installed fonts", async () => {
	const page = await newPage("missing");
	await expect(print(page, "字体缺失")).rejects.toMatchObject({ code: "FONT_LOAD_FAILED" });
	await page.close();
});

it.each(["swapped", "image"] as const)(
	"rejects corrupt or mismatched resources (%s)",
	async (fault) => {
		const page = await newPage(fault);
		await expect(print(page, "资源验证")).rejects.toMatchObject({
			code: fault === "swapped" ? "FONT_LOAD_FAILED" : "INVALID_IMAGE",
		});
		await page.close();
	},
);

it("detects per-glyph fallback even when all four fonts have loaded", async () => {
	const page = await newPage();
	await expect(print(page, "市场分析📈")).rejects.toMatchObject({ code: "UNSUPPORTED_GLYPH" });
	await page.close();
});

it("measures mixed-width titles and rejects a third line", async () => {
	const page = await newPage();
	for (const [title, lines] of [
		["i".repeat(20), 1],
		["W".repeat(20), 2],
		["甲".repeat(32), 2],
	] as const) {
		await print(page, title);
		const actual = await page.$$eval(".cover-title-line", (nodes) =>
			nodes.map((node) => node.textContent),
		);
		expect(actual).toHaveLength(lines);
		expect(actual.join("")).toBe(title);
	}
	await expect(print(page, "甲".repeat(33))).rejects.toMatchObject({
		code: "PAPER_TITLE_TOO_LONG",
	});
	await page.close();
});

it.each(["国际资本流动与汇率", "国际资本流动对人民币汇率动态变化的影响及其传导机制"])(
	"prints a complete paper with %s",
	async (title) => {
		const page = await newPage();
		const bytes = await print(page, title, true);
		const lines = await page.$$eval(".cover-title-line", (nodes) => nodes.length);
		expect(lines).toBe(title.length > 16 ? 2 : 1);
		const sizes = await page.$eval("figure img", (image) => [
			image.naturalWidth,
			image.width,
			image.height,
		]);
		expect(sizes[1]).toBeLessThan(sizes[0]);
		expect(sizes[1] / sizes[2]).toBeCloseTo(1.5, 2);
		await writeFile(join(output, `paper-${lines}.pdf`), bytes);
		await verifyPages(bytes, title);
		await page.close();
	},
);
