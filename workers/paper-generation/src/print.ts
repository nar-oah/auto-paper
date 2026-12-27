import type { CDPSession, Page } from "@cloudflare/puppeteer";
import { layoutCoverTitle } from "./cover";
import { GenerationError } from "./error";

type PrintPage = Pick<Page, "emulateMediaType" | "setContent" | "pdf"> & {
	evaluate<T>(callback: () => T): Promise<Awaited<T>>;
	evaluate<T>(callback: (faces: typeof fonts) => T, faces: typeof fonts): Promise<Awaited<T>>;
	createCDPSession(): Promise<Pick<CDPSession, "send" | "detach">>;
};

const fonts = [
	{ family: "SimSun", weight: 400, sample: "论文", file: "simsun.ttc", name: "SimSun" },
	{ family: "SimHei", weight: 400, sample: "标题", file: "simhei.ttf", name: "SimHei" },
	{
		family: "Times New Roman",
		weight: 400,
		sample: "A1",
		file: "times.ttf",
		name: "TimesNewRomanPSMT",
	},
	{
		family: "Times New Roman",
		weight: 700,
		sample: "A1",
		file: "timesbd.ttf",
		name: "TimesNewRomanPS-BoldMT",
	},
];

function badFont(file: string) {
	return new GenerationError(
		"FONT_LOAD_FAILED",
		"字体加载失败或与指定字体不符，请检查 fonts/" + file + " 的内容和格式。",
		503,
	);
}

async function checkResources(page: PrintPage) {
	const failure = await page.evaluate(async (faces) => {
		// Exercise every distinct character, including those that could silently use a system font.
		const characters = Array.from(new Set(document.body.textContent)).join("");
		const latin = characters.replaceAll(/[^\u0020-\u024f]/gu, "");
		const chinese = characters.replaceAll(/[\s\u0020-\u024f]/gu, "");
		const title = document.querySelector("main h1")?.textContent ?? "";
		for (const { family, weight, sample, file } of faces) {
			const probe = document.createElement("span");
			probe.className = "font-probe";
			probe.style.font = `${weight} 12pt "${family}"`;
			const glyphs =
				family === "SimSun"
					? chinese
					: family === "SimHei"
						? title.replaceAll(/[\s\u0020-\u024f]/gu, "")
						: latin;
			probe.textContent = sample + glyphs;
			document.body.insertAdjacentElement("beforeend", probe);
			const loaded = await document.fonts.load(probe.style.font, sample).catch(() => []);
			if (loaded.length !== 1 || loaded[0].status !== "loaded") {
				return { font: file };
			}
		}
		await document.fonts.ready;
		for (const image of document.images) {
			const decoded = await image.decode().then(
				() => true,
				() => false,
			);
			if (!decoded || !image.naturalWidth) {
				return { image: image.alt };
			}
		}
		return null;
	}, fonts);
	if (failure?.font) {
		throw badFont(failure.font);
	}
	if (failure) {
		throw new GenerationError("INVALID_IMAGE", "图片缺失或无法解码：" + failure.image);
	}

	// FontFaceSet alone also succeeds for a renamed font or a fallback from the host.
	const client = await page.createCDPSession();
	await client.send("DOM.enable");
	await client.send("CSS.enable");
	const { root } = await client.send("DOM.getDocument");
	const { nodeIds } = await client.send("DOM.querySelectorAll", {
		nodeId: root.nodeId,
		selector: ".font-probe",
	});
	await Promise.all(
		fonts.map(async ({ file, name }, i) => {
			const { fonts: used } = await client.send("CSS.getPlatformFontsForNode", {
				nodeId: nodeIds[i],
			});
			if (used.some((font) => !font.isCustomFont)) {
				throw new GenerationError(
					"UNSUPPORTED_GLYPH",
					file + " 无法覆盖论文中的部分字符，请检查特殊符号或生僻字。",
				);
			}
			if (used.length !== 1 || used[0].postScriptName !== name) {
				throw badFont(file);
			}
		}),
	);
	await client.detach();
	await page.evaluate(() =>
		document.querySelectorAll(".font-probe").forEach((node) => node.remove()),
	);
}

export async function printPaper(page: PrintPage, html: string) {
	await page.emulateMediaType("print");
	await page.setContent(html, { waitUntil: "load" });
	await checkResources(page);
	const issue = await page.evaluate(layoutCoverTitle);
	if (issue) {
		throw new GenerationError(
			issue,
			issue === "PAPER_TITLE_TOO_LONG"
				? "论文标题超过封面两行，请精简标题后重新上传。"
				: "课程名称超过封面两行。",
		);
	}
	return page.pdf({
		format: "A4",
		preferCSSPageSize: true,
		printBackground: true,
		displayHeaderFooter: false,
		tagged: false,
	});
}
