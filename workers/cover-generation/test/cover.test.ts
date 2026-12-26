import PizZip from "pizzip";
import { expect, it } from "vite-plus/test";
import { renderCover } from "../src/cover";
import templateUrl from "../src/templates/cover.docx?url&inline";

it("changes only the four text runs and preserves every other DOCX part", () => {
	const template = new PizZip(templateUrl.split(",")[1], { base64: true });
	const bytes = renderCover(
		"金融 & 经济 <专题>",
		"研究 \"引号\" 'A' 📖 {{course_name}}",
		new Date("2026-01-31T16:00:00Z"),
	);
	const cover = new PizZip(bytes);
	const document = "word/document.xml";
	const expected = template
		.file(document)!
		.asText()
		.replace("{{course_name}}", "金融 &amp; 经济 &lt;专题&gt;")
		.replace("{{academic_year}}", "2025-2026")
		.replace("{{semester}}", "2")
		.replace("{{paper_title}}", "研究 &quot;引号&quot; &apos;A&apos; 📖 {{course_name}}");
	// Docxtemplater marks filled runs to preserve whitespace in Word.
	const xml = cover.file(document)!.asText().replaceAll(' xml:space="preserve"', "");
	expect(xml).toBe(expected);

	const parts = template.file(/./);
	expect(cover.file(/./)).toHaveLength(parts.length);
	for (const part of parts) {
		if (part.name !== document) {
			expect(cover.file(part.name)?.asUint8Array()).toEqual(part.asUint8Array());
		}
	}
});
