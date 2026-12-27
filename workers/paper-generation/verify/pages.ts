import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { expect } from "vite-plus/test";

export async function verifyPages(bytes: Uint8Array, title: string) {
	const task = getDocument({ data: bytes, useSystemFonts: false });
	try {
		const document = await task.promise;
		expect(document.numPages).toBeGreaterThanOrEqual(4);
		let headers = 0;
		let figures = 0;
		for (let i = 1; i <= document.numPages; i++) {
			const page = await document.getPage(i);
			const [, , width, height] = page.view;
			expect(Math.abs(width - 595.28)).toBeLessThan(1);
			expect(Math.abs(height - 841.89)).toBeLessThan(1);
			const { items } = await page.getTextContent();
			const runs = items.filter((item) => "str" in item);
			const text = runs
				.map((item) => item.str)
				.join("")
				.replaceAll(/\s/g, "");
			const footer = runs.filter((item) => item.str.trim() && item.transform[5] < 50);
			if (i === 1) {
				expect(text).toContain(title);
				expect(text).not.toContain("摘要");
				expect(footer).toHaveLength(0);
				continue;
			}
			if (i === 2) {
				expect(text).toContain(title + "摘要");
			}
			expect(footer.map((item) => item.str.trim())).toEqual([String(i - 1)]);
			expect(Math.abs(footer[0].transform[4] + footer[0].width / 2 - width / 2)).toBeLessThan(10);
			const ops = await page.getOperatorList();
			const hasImage = ops.fnArray.includes(OPS.paintImageXObject);
			expect(hasImage).toBe(text.includes("图1跨页示意"));
			if (hasImage) {
				figures++;
				expect(text).toContain("资料来源：测试绘图");
			}
			if (/R\d+/.test(text)) {
				headers++;
				expect(text).toContain("行序号测试列样本数");
			}
		}
		expect(headers).toBeGreaterThan(1);
		expect(figures).toBe(1);
	} finally {
		await task.destroy();
	}
}
