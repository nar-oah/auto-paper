import { parseMarkdown } from "@auto-paper/paper-source";
import { expect, it } from "vite-plus/test";
import { renderHtml } from "../src/html";

const source = `# 风险 &amp; 回报

摘要：&lt;script&gt;alert(1)&lt;/script&gt;

关键词：模型；定价

## 方法

### 数据

#### 估计

文本 &lt;img src="https://example.org"&gt; [1]。

![研究 &amp; "模型"](课程/a.png)

资料来源：&lt;/p&gt;

表：定价模型

| 项目 | 结果 |
| --- | --- |
| A | &lt;/td&gt;&lt;iframe&gt; |

资料来源：示例。

## 结论

结果。

## 参考文献

[1] 文献[M]. https://example.org`;

function html() {
	const paper = parseMarkdown(new TextEncoder().encode(source).buffer, "课程");
	return renderHtml("</style><script>", paper, new Date("2026-10-01"));
}

it("escapes entity-decoded text in every context and never emits arbitrary resource URLs", () => {
	const result = html();
	expect(result).toContain("default-src 'none'");
	expect(result).not.toMatch(/<(?:iframe|script|a\s)|(?:src|href)="https:/i);
	expect(result).toContain("&lt;/style&gt;&lt;script&gt;");
	expect(result).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	expect(result).toContain(
		'src="http://paper.internal/images/0" alt="图1 研究 &amp; &quot;模型&quot;"',
	);
	expect(result).not.toContain("课程/a.png");
	expect(result).toContain("<td>&lt;/td&gt;&lt;iframe&gt;</td>");
	expect(result).toContain('<p class="source">资料来源：&lt;/p&gt;</p>');
	expect(result).toContain('<p class="reference">[1] 文献[M]. https://example.org</p>');
});

it("uses the same H1 on the cover and in the body, with native print sections and table headers", () => {
	const result = html();
	expect(result).toContain("<span>风险 &amp; 回报</span>");
	expect(result).toContain("<main><h1>风险 &amp; 回报</h1>");
	expect(result).toContain("<h2>一、方法</h2><h3>（一）数据</h3><h4>1. 估计</h4>");
	expect(result).toContain("<h2>结论</h2>");
	expect(result).toContain("<h2>参考文献</h2>");
	expect(result).toContain("<table><caption>表1 定价模型</caption>");
	expect(result).toContain("<thead><tr><th>项目</th><th>结果</th></tr></thead>");
	expect(result).toContain("<figcaption>图1 研究 &amp; &quot;模型&quot;</figcaption></figure>");
	expect(result).toContain("@page :first");
	expect(result).toContain("@bottom-center");
	expect(result).toContain("margin: 25mm 20mm 20mm 25mm");
	expect(result.match(/@font-face/g)).toHaveLength(4);
});
