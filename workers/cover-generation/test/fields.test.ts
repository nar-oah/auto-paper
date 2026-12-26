import { describe, expect, it } from "vite-plus/test";
import { academicTerm, paperTitle, paperTitleLines } from "../src/fields";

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

describe("cover title lines", () => {
	it.each(["题".repeat(15), "AI2026".repeat(5), "题".repeat(12) + "AI2026"])(
		"keeps a full single line for %s",
		(title) => {
			expect(paperTitleLines(title)).toEqual({ paper_title_line1: title, paper_title_line2: "" });
		},
	);

	it.each([
		["中央银行数字货币", "", "对金融市场的影响"],
		["金融市场风险分析：", "", "股票与债券研究"],
		["金融市场风险分析", "", "（股票与债券研究）"],
		["国内资本市场研究", "", "——兼论制度性风险"],
		["数字金融与OpenBanking", "", "创新模式研究"],
		["Research on China's", " ", "Foreign Policy"],
		["Global Models of", " ", "Cross-Country Analysis"],
		["甲".repeat(15), "", "乙".repeat(15)],
		["A".repeat(30), " ", "B".repeat(30)],
		["1".repeat(30), "", "2".repeat(30)],
	])("balances the title across two lines after %s", (first, space, second) => {
		expect(paperTitleLines(first + space + second)).toEqual({
			paper_title_line1: first,
			paper_title_line2: second,
		});
	});
});
