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

it("skips a DOC paragraph run with no property record", async () => {
	// The fixture's only PAPX page is in sector 5. A zero property offset means
	// its page header and unused bytes must never be parsed as formatting codes.
	const page = new DataView(doc.slice(0), 6 * 512, 512);
	page.setUint32(0, 1556, true);
	page.setUint8(8, 0);
	page.setUint16(38, 0xc0_00, true);
	expect(await extractText(page.buffer)).toBe(await extractText(doc));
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

it("refuses oversized allocation tables and cycles in binary DOC sector chains", async () => {
	const header = new DataView(doc.slice(0));
	header.setUint32(44, 0xff_ff_ff_ff, true);
	await expect(extractText(header.buffer)).rejects.toThrow("INVALID_OLE_HEADER");

	// Link the fixture's second directory sector back to the first one.
	const cyclic = new DataView(doc.slice(0));
	const fat = (cyclic.getUint32(76, true) + 1) * 512;
	const first = cyclic.getUint32(48, true);
	const second = cyclic.getUint32(fat + 4 * first, true);
	cyclic.setUint32(fat + 4 * second, first, true);
	await expect(extractText(cyclic.buffer)).rejects.toThrow("Invalid Word sector chain");
});

it("rejects excessive ZIP entry counts and oversized XML before inflating it", async () => {
	const archive = new DataView(docx.slice(0));
	const trailer = archive.byteLength - 22;
	archive.setUint16(trailer + 8, 5000, true);
	archive.setUint16(trailer + 10, 5000, true);
	await expect(extractText(archive.buffer)).rejects.toThrow("Too many ZIP entries");

	const large = new DataView(docx.slice(0));
	const central = large.getUint32(trailer + 16, true);
	large.setUint32(central + 24, 9 * 1024 * 1024, true);
	await expect(extractText(large.buffer)).rejects.toThrow("Word XML too large");
});

it("distinguishes an empty body from an analysed document with no requirements", async () => {
	const empty = new DataView(doc.slice(0));
	// Set ccpText in the fixture's WordDocument stream to zero.
	empty.setUint32(512 + 0x4c, 0, true);
	await expect(extractText(empty.buffer)).rejects.toThrow("EMPTY_DOCUMENT");
});
