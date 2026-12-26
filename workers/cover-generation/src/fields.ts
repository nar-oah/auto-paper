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
