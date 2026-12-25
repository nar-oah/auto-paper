import { expect, it } from "vite-plus/test";
import { extractText } from "../src/extract";
import { doc, docx } from "./fixtures/word";

const paragraphs = [
	"课程论文要求：“城市更新”与公共空间",
	"一、《社区治理——以东街为例》",
	"二、东街与西街的比较（任选 1 题）",
	"字数：3,000–5,000 字，查重率≤15%。",
];

it("preserves every paragraph, punctuation mark and digit in a binary Chinese DOC", async () => {
	expect(await extractText(doc)).toBe(
		[...paragraphs, "提交：2026年12月31日 18:30 前交至教务处，收件人：李老师。"].join("\n"),
	);
});

it("preserves Chinese across DOCX chunk boundaries and includes table cells and footnotes", async () => {
	expect(await extractText(docx)).toBe(
		[
			...paragraphs,
			"提交时间\t2026年12月31日 18:30 前\t",
			"地点与收件人\t教务处，李老师",
			"参考文献至少 8 篇。",
		].join("\n"),
	);
});

it("rejects missing, unsupported, and corrupt Word data", async () => {
	for (const bytes of [
		new ArrayBuffer(0),
		new TextEncoder().encode("not Word").buffer,
		docx.slice(0, 64),
	]) {
		await expect(extractText(bytes)).rejects.toThrow();
	}
});
