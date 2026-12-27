import { expect, it } from "vite-plus/test";
import { academicTerm, renderCover } from "../src/cover";

it.each([
	["2025-12-31T16:00:00Z", "2025-2026学年第1学期"],
	["2026-01-31T15:59:59Z", "2025-2026学年第1学期"],
	["2026-01-31T16:00:00Z", "2025-2026学年第2学期"],
	["2026-08-31T15:59:59Z", "2025-2026学年第2学期"],
	["2026-08-31T16:00:00Z", "2026-2027学年第1学期"],
])("uses the Beijing academic calendar at %s", (instant, expected) => {
	expect(academicTerm(new Date(instant))).toBe(expected);
});

it("embeds the school logo and escapes both user-controlled cover fields", () => {
	const html = renderCover("A&B</div>", '<img src="https://example.com">', new Date("2026-12-01"));
	expect(html).toContain('src="data:image/png;base64,');
	expect(html).toContain("A&amp;B&lt;/div&gt;");
	expect(html).toContain("&lt;img src=&quot;https://example.com&quot;&gt;");
	expect(html.match(/<img /g)).toHaveLength(1);
	expect(html).toContain("2026-2027学年第1学期");
	expect(html).toContain("金融国际231");
});
