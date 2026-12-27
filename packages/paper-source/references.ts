import { UploadError } from "./files";
import type { PaperBlock } from "./markdown";

const type = /\[(?:J|D|M|C|N|R|S|P|A|G|Z|DB|CP|EB|DS|CM)(?:\/(?:OL|CD|MT|DK))?\]/u;

export function checkReference(text: string, number: number) {
	const prefix = "[" + number + "]";
	if (!text.startsWith(prefix) || /\[\d+\]/u.test(text.slice(prefix.length))) {
		throw new UploadError(
			"INVALID_REFERENCE",
			"参考文献须逐条连续编号，下一条应以 " + prefix + " 开头。",
		);
	}
	if (!type.test(text) || !/[\p{L}\p{N}]/u.test(text.slice(prefix.length).replace(type, ""))) {
		throw new UploadError(
			"INVALID_REFERENCE",
			prefix + " 请填写文献信息及真实类型标识，如 [J]、[D] 或 [M]。",
		);
	}
}

function* citationTexts(blocks: Array<PaperBlock>) {
	for (const block of blocks) {
		if (block.kind === "body" || block.kind === "source") {
			yield block.text;
		} else if (block.kind === "image" || block.kind === "table") {
			yield block.caption;
			if (block.kind === "table") {
				yield* block.header;
				for (const row of block.rows) {
					yield* row;
				}
			}
		}
	}
}

export function checkCitations(blocks: Array<PaperBlock>, entries: number) {
	if (!entries) {
		throw new UploadError("INVALID_REFERENCE", "请在文末用 ## 参考文献 列出正文引用的文献。");
	}
	const cited = new Set<number>();
	for (const text of citationTexts(blocks)) {
		for (const [citation] of text.matchAll(/[[［]\s*\d[\d,，、\s\-–]*[\]］]/gu)) {
			if (!/^\[[1-9]\d*\]$/u.test(citation)) {
				throw new UploadError("INVALID_CITATION", "请用 [1] 或 [1][2] 标注正文引用：" + citation);
			}
			const number = Number(citation.slice(1, -1));
			if (number > entries) {
				throw new UploadError("INVALID_CITATION", "正文引用 " + citation + " 没有对应的参考文献。");
			}
			cited.add(number);
		}
	}
	for (let number = 1; number <= entries; number++) {
		if (!cited.has(number)) {
			throw new UploadError("INVALID_CITATION", "参考文献 [" + number + "] 未在正文中引用。");
		}
	}
}
