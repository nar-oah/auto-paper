import { decodeHTMLStrict } from "entities";
import { lexer, Parser } from "marked";
import type { Tokens } from "marked";

const calendar = new Intl.DateTimeFormat("en", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "numeric",
});

export function academicTerm(date: Date) {
	const parts = calendar.formatToParts(date);
	const year = Number(parts.find((part) => part.type === "year")?.value);
	const month = Number(parts.find((part) => part.type === "month")?.value);
	const start = month >= 9 ? year : year - 1;
	return {
		academic_year: `${start}-${start + 1}`,
		semester: month >= 2 && month <= 8 ? "2" : "1",
	};
}

export function paperTitle(markdown: string): string | undefined {
	const heading = lexer(markdown.replace(/^\uFEFF/, "")).find(
		(token): token is Tokens.Heading => token.type === "heading" && token.depth === 1,
	);
	if (!heading) {
		return undefined;
	}
	const parser = new Parser();
	// Decode entities once in ordinary text, leaving escapes and code spans literal.
	parser.textRenderer.text = (token) =>
		token.type === "text" ? decodeHTMLStrict(token.raw) : token.text;
	const title = parser.parseInline(heading.tokens, parser.textRenderer);
	return title.replaceAll("\n", " ").trim() || undefined;
}

// Allow 15 full-width characters per 256.2 pt line at 16 pt, counting in half-width units.
const lineWidth = 30;
const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });

export class PaperTitleTooLongError extends Error {}

export function paperTitleLines(title: string) {
	const breaks = [];
	let width = 0;
	let gap = 0;
	let latestStart = 0;
	for (const { segment, index } of graphemes.segment(title)) {
		const units = segment.charCodeAt(0) < 128 ? 1 : 2;
		// A space between words takes up room only if it stays on the same line.
		if (/^\s/u.test(segment)) {
			gap += units;
			continue;
		}
		if (width <= lineWidth) {
			latestStart = width + gap;
			breaks.push({ index, left: width, rightStart: latestStart });
		}
		width += gap + units;
		gap = 0;
		// Even the latest possible break must leave enough room for the rest.
		if (width - latestStart > lineWidth) {
			throw new PaperTitleTooLongError("Paper title exceeds two lines");
		}
	}
	if (width <= lineWidth) {
		return { paper_title_line1: title, paper_title_line2: "" };
	}

	let split = 0;
	let bestScore = Infinity;
	for (const { index, left, rightStart } of breaks) {
		const right = width - rightStart;
		if (right > lineWidth) {
			continue;
		}
		const before = title.slice(0, index);
		const after = title.slice(index);
		const breaksWord = /[a-z0-9'’-]$/i.test(before) && /^[a-z0-9'’-]/i.test(after);
		const breaksPunctuation =
			/[\p{Ps}\p{Pi}—]\s*$/u.test(before) || /^[\p{Pe}\p{Pf}，。！？、：；…,.!?:;%％]/u.test(after);
		// Prefer a clean break over perfect balance whenever both lines fit.
		const score = Math.abs(left - right) + (breaksWord || breaksPunctuation ? lineWidth : 0);
		if (score <= bestScore) {
			bestScore = score;
			split = index;
		}
	}
	return {
		paper_title_line1: title.slice(0, split).trimEnd(),
		paper_title_line2: title.slice(split),
	};
}
