import { Buffer } from "node:buffer";
import WordExtractor from "word-extractor";

// The 1.0.4 getters support filterUnicode, which @types/word-extractor omits.
// The default filter rewrites quotation marks and dashes in verbatim titles.
const options = { filterUnicode: false, includeFooters: false, includeBody: true };
type WordDocument = Record<keyof WordExtractor.Document, (opts: typeof options) => string>;

export async function extractText(bytes: ArrayBuffer): Promise<string> {
	const document: WordDocument = await new WordExtractor().extract(Buffer.from(bytes));
	const text = [
		document.getHeaders(options),
		document.getBody(options),
		document.getTextboxes(options),
		document.getFootnotes(options),
		document.getEndnotes(options),
		document.getAnnotations(options),
		document.getFooters(options),
	]
		.map((part) => part.trim())
		.filter(Boolean)
		.join("\n");
	if (!text) throw new Error("EMPTY_DOCUMENT");
	return text;
}
