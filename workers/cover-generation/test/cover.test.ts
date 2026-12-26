import PizZip from "pizzip";
import { expect, it } from "vite-plus/test";
import { renderCover } from "../src/cover";
import templateUrl from "../src/templates/cover.docx?url&inline";

it.each([
	{
		title: `"引号" 'A' 📖 {{course_name}}`,
		line1: "&quot;引号&quot; &apos;A&apos; 📖 {{course_name}}",
		line2: "",
	},
	{
		title: "城市更新背景下的公共空间治理机制与政策效果的研究",
		line1: "城市更新背景下的公共空间",
		line2: "治理机制与政策效果的研究",
	},
])("preserves fixed XML and every other DOCX part for $title", ({ title, line1, line2 }) => {
	const template = new PizZip(templateUrl.split(",")[1], { base64: true });
	const bytes = renderCover("金融 & 经济 <专题>", title, new Date("2026-01-31T16:00:00Z"));
	const cover = new PizZip(bytes);
	const document = "word/document.xml";
	const xml = template.file(document)!.asText();
	const paragraphs = xml.match(/<w:p>.*?<\/w:p>/gs)!;
	const open = paragraphs.findIndex((p) => p.includes("{{#paper_title_line2}}"));
	const close = paragraphs.findIndex((p) => p.includes("{{/paper_title_line2}}"));
	// Only a two-line title keeps the spacer and second bordered paragraph between the tags.
	const expected = xml
		.replace(
			paragraphs.slice(open, close + 1).join(""),
			line2 ? paragraphs.slice(open + 1, close).join("") : "",
		)
		.replaceAll("<w:t>{{", '<w:t xml:space="preserve">{{')
		.replace("{{course_name}}", "金融 &amp; 经济 &lt;专题&gt;")
		.replace("{{academic_year}}", "2025-2026")
		.replace("{{semester}}", "2")
		.replace("{{paper_title_line1}}", line1)
		.replace("{{paper_title_line2}}", line2);
	expect(cover.file(document)!.asText()).toBe(expected);

	const parts = template.file(/./);
	expect(cover.file(/./)).toHaveLength(parts.length);
	for (const part of parts) {
		if (part.name !== document) {
			expect(cover.file(part.name)?.asUint8Array()).toEqual(part.asUint8Array());
		}
	}
});
