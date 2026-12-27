import type { PaperBlock } from "@auto-paper/paper-source";
import { coverCss, renderCover } from "./cover";
import { escapeHtml } from "./escape";
import css from "./paper.css?raw";

function tableRow(cells: Array<string>, tag: "th" | "td") {
	return "<tr>" + cells.map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join("") + "</tr>";
}

function renderBlock(block: PaperBlock, paths: Array<string>) {
	switch (block.kind) {
		case "heading": {
			const h = "h" + (block.level + 1);
			return `<${h}>${escapeHtml(block.text)}</${h}>`;
		}
		case "references":
			return `<h2>${escapeHtml(block.text)}</h2>`;
		case "image": {
			const caption = escapeHtml(block.caption);
			const src = "http://paper.internal/images/" + paths.indexOf(block.path);
			return `<figure><img src="${src}" alt="${caption}"><figcaption>${caption}</figcaption></figure>`;
		}
		case "table":
			return `<table><caption>${escapeHtml(block.caption)}</caption>
				<thead>${tableRow(block.header, "th")}</thead>
				<tbody>${block.rows.map((row) => tableRow(row, "td")).join("")}</tbody></table>`;
		default:
			return `<p class="${block.kind}">${escapeHtml(block.text)}</p>`;
	}
}

export function renderHtml(
	courseName: string,
	paper: { title: string; blocks: Array<PaperBlock>; paths: Set<string> },
	date: Date,
) {
	const paths = Array.from(paper.paths);
	const title = escapeHtml(paper.title);
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data: http://paper.internal; font-src http://paper.internal">
		<title>${title}</title><style>${css}\n${coverCss}</style></head><body>
		${renderCover(courseName, paper.title, date)}
		<main><h1>${title}</h1>${paper.blocks.map((block) => renderBlock(block, paths)).join("")}</main>
		</body></html>`;
}
