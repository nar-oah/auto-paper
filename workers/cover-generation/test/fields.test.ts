import { describe, expect, it } from "vite-plus/test";
import { academicTerm, paperTitle } from "../src/fields";

it.each([
	["2025-12-31T15:59:59Z", "2025-2026", "1"],
	["2025-12-31T16:00:00Z", "2025-2026", "1"],
	["2026-01-31T15:59:59Z", "2025-2026", "1"],
	["2026-01-31T16:00:00Z", "2025-2026", "2"],
	["2026-08-31T15:59:59Z", "2025-2026", "2"],
	["2026-08-31T16:00:00Z", "2026-2027", "1"],
])("uses the Beijing academic calendar at %s", (instant, year, semester) => {
	expect(academicTerm(new Date(instant))).toEqual({ academic_year: year, semester });
});

describe("paper title", () => {
	it("skips fenced and indented code and selects the first level-one heading", () => {
		const markdown = [
			"````md",
			"```",
			"# 代码示例",
			"````",
			"  ~~~",
			"# 另一示例",
			"  ~~~",
			"",
			"    # 缩进代码",
			"",
			"## 摘要",
			"  #  市场与政策  ###",
			"# 后续章节",
		].join("\r\n");
		expect(paperTitle(markdown)).toBe("市场与政策");
	});

	it("uses inline text and preserves literal special characters", () => {
		expect(paperTitle('\uFEFF# **市场** & [政策](https://example.com) <A> "B" `C++`')).toBe(
			'市场 & 政策 <A> "B" C++',
		);
	});

	it("accepts Setext titles and joins soft line breaks", () => {
		expect(paperTitle("城市更新\n与公共空间\n===\n\n# 后续章节")).toBe("城市更新 与公共空间");
	});

	it("decodes entities in text while preserving literal code and escapes", () => {
		expect(paperTitle("# **A &amp; B** &#x4e00; `&lt;` \\&gt;")).toBe("A & B 一 &lt; &gt;");
	});

	it.each(["## 摘要", "#无空格", "#   ", "正文\n---", "```md\n# 未闭合代码"])(
		"rejects a missing or empty title in %s",
		(markdown) => {
			expect(paperTitle(markdown)).toBeUndefined();
		},
	);
});
