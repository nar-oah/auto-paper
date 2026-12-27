import { parseMarkdown } from "@auto-paper/paper-source";
import { expect, it } from "vite-plus/test";

const parse = (text: string) => parseMarkdown(new TextEncoder().encode(text).buffer, "课程");
const intro = "# 课题 &amp; 实践\n\n摘要：概要。\n\n关键词：数据；Risk Management";
const references = "## 参考文献\n\n[1] 作者. 题名[J].";
const paper = (body: string) => [intro, body, references].join("\n\n");
const image = "![样本](./课程/样%20本.jpg)";
const table = "| 项目 | 数量 |\n| --- | --- |\n| 甲 | 3 |";
const source = "资料来源：整理。";

it("numbers three chapter levels and leaves the conclusion and bibliography unnumbered", () => {
	const text = paper(
		[
			"## 2024 年数据",
			"### 样本",
			"#### 数据",
			"#### 范围",
			"### 结论分析",
			"#### 讨论",
			"## 分析",
			"### 模型",
			"#### 参数",
			"## 结论",
			"结果[1]。",
		].join("\n"),
	);
	const result = parse(text.replace("。\n\n关键词", "。\n关键词"));
	expect(result.title).toBe("课题 & 实践");
	expect(result.blocks.map((block) => "text" in block && block.text)).toEqual([
		"摘要：概要。",
		"关键词：数据；Risk Management",
		"一、2024 年数据",
		"（一）样本",
		"1. 数据",
		"2. 范围",
		"（二）结论分析",
		"1. 讨论",
		"二、分析",
		"（一）模型",
		"1. 参数",
		"结论",
		"结果[1]。",
		"参考文献",
		"[1] 作者. 题名[J].",
	]);
});

it("keeps figure and table numbers independent, resolves encoded paths and extracts adjacent sources", () => {
	const { blocks, paths } = parse(
		paper(
			[
				"正文[1]。",
				image + "\n" + source,
				"表：样本数",
				table + "\n" + source,
				image,
				source,
				"表：总数",
				table,
				source,
			].join("\n\n"),
		),
	);
	expect([...paths]).toEqual(["课程/样 本.jpg"]);
	expect(blocks.slice(3, -2)).toEqual([
		{ kind: "image", path: "课程/样 本.jpg", caption: "图1 样本" },
		{ kind: "source", text: source },
		{ kind: "table", header: ["项目", "数量"], rows: [["甲", "3"]], caption: "表1 样本数" },
		{ kind: "source", text: source },
		{ kind: "image", path: "课程/样 本.jpg", caption: "图2 样本" },
		{ kind: "source", text: source },
		{ kind: "table", header: ["项目", "数量"], rows: [["甲", "3"]], caption: "表2 总数" },
		{ kind: "source", text: source },
	]);
});

it("preserves contiguous original citation numbers and accepts online literature as plain text", () => {
	const text = paper("论述[1][2][3][4]。").replace("数据；Risk Management", "研究");
	const entries = [
		"[2] 作者. 题名[M].",
		"[3] 作者. 题名[D].",
		"[4] 作者. 通告[EB/OL]. https://example.org",
	];
	expect(parse(text + "\n" + entries.join("\n")).blocks.slice(-3)).toEqual(
		entries.map((text) => ({ kind: "reference", text })),
	);
});

it.each([
	["# 课题", "## 课题", "INVALID_TITLE"],
	["课题", "课  题", "INVALID_TITLE"],
	["课题", "课\u200b题", "INVALID_TITLE"],
	["摘要：", "摘要:", "INVALID_ABSTRACT"],
	["摘要：概要。", "## 摘要\n\n概要。", "INVALID_ABSTRACT"],
	["关键词：", "关键字：", "INVALID_KEYWORDS"],
	["；", ";", "INVALID_KEYWORDS"],
	["；", "，", "INVALID_KEYWORDS"],
	["；", "；；", "INVALID_KEYWORDS"],
	["[1] 作者", "[2] 作者", "INVALID_REFERENCE"],
	["[J]", "[XYZ]", "INVALID_REFERENCE"],
	["[J]", "", "INVALID_REFERENCE"],
	["[1]。", "[2]。", "INVALID_CITATION"],
	["[1]。", "[0]。", "INVALID_CITATION"],
	["[1]。", "。", "INVALID_CITATION"],
	["[1]。", "[1,2]。", "INVALID_CITATION"],
])("rejects malformed labels and references %#", (from, to, code) => {
	expect(() => parse(paper("正文[1]。").replace(from, to))).toThrow(
		expect.objectContaining({ code }),
	);
});

it.each([
	"# 第二个标题",
	"## （一）引言",
	"## 三、实验",
	"## 第 1 章 导论",
	"## 1.2分析",
	"## 1. 小结",
	"### 缺失一级标题",
	"## 内容\n##### 不支持的层级",
	"## 内容\n### 结论",
	"## 内容\n### 参考文献",
	"  手动缩进",
	"正文 <iframe src='https://example.com'></iframe>",
	"<!-- 注释 -->",
	"**粗体**",
	"~~删除线~~",
	"[文字](javascript:alert)",
	"段落  \n手动换行",
	"- 列表",
	"---",
	"表：不含表格",
	"表：表3 标题\n\n" + table + "\n\n" + source,
	"表：标题\n\n" + table.replace("甲", "<b>甲</b>") + "\n\n" + source,
	"表：标题\n\n" + table + "额外列 |\n\n" + source,
	"表：标题\n\n" + table + "\n\n来源：整理。",
	image.replace("样本", "图1 样本") + "\n\n" + source,
	image.replace("样本", "") + "\n\n" + source,
	image.replace("样本", "图题：名称") + "\n\n" + source,
	image.replace("样本", "图１ 样本") + "\n\n" + source,
	image.replace("./课程/", "https://example.com/") + "\n\n" + source,
	image + "\n\n数据来源：样本。",
	image + "\n\n资料来源：",
	source,
])("rejects unsupported structure %#", (block) => {
	expect(() => parse(paper("正文[1]。\n\n" + block))).toThrow(
		expect.objectContaining({ status: 400 }),
	);
});

it("validates citations in figure sources and retains escaped table cell separators", () => {
	const text = paper(
		[
			"结果。",
			image,
			"资料来源：见[1]。",
			"表：数据",
			table.replace("甲", String.raw`甲\|乙`),
			source,
		].join("\n\n"),
	);
	expect(parse(text).blocks).toContainEqual(
		expect.objectContaining({ kind: "table", rows: [["甲|乙", "3"]] }),
	);
	expect(() => parse(text.replace("见[1]", "见[2]"))).toThrow(
		expect.objectContaining({ code: "INVALID_CITATION" }),
	);
});
