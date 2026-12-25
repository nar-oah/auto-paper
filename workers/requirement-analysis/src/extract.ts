import { Buffer } from "node:buffer";
import WordExtractor from "word-extractor";

// The 1.0.4 getters support filterUnicode, which @types/word-extractor omits.
// The default filter rewrites quotation marks and dashes in verbatim titles.
const options = { filterUnicode: false, includeFooters: false, includeBody: true };
type WordDocument = Record<keyof WordExtractor.Document, (opts: typeof options) => string>;

export async function extractText(bytes: ArrayBuffer): Promise<string> {
	const buffer = Buffer.from(bytes);
	// Validate allocation sizes before the OLE reader allocates based on the header.
	if (buffer.readUInt16BE(0) === 0xd0_cf) {
		const shift = buffer.readUInt16LE(30);
		const sectors = buffer.length / 2 ** shift;
		if (
			(shift !== 9 && shift !== 12) ||
			buffer.readUInt16LE(32) !== 6 ||
			buffer.readUInt32LE(44) > sectors ||
			buffer.readUInt32LE(72) > sectors
		) {
			throw new Error("INVALID_OLE_HEADER");
		}
	}
	const document: WordDocument = await new WordExtractor().extract(buffer);
	const text = [
		document.getHeaders(options),
		document.getBody(options),
		document.getTextboxes(options),
		document.getFootnotes(options),
		document.getEndnotes(options),
		document.getAnnotations(options),
		document.getFooters(options),
	]
		.flatMap((part) => part.trim() || [])
		.join("\n");
	if (!text) {
		throw new Error("EMPTY_DOCUMENT");
	}
	return text;
}
