import {
	ANALYSIS_VERSION,
	availableMaterial,
	currentCatalog,
} from "@auto-paper/analysis-schedule/current";
import { documentAnalysis } from "@auto-paper/analysis-schedule/result";
import { strToU8 } from "fflate";
import { archive } from "./archive";
import { failure } from "./http";

const instructions = `# 论文源文件规范

- 保留 manifest.json 及其中的课程 ID、文件名映射。不要重命名课程 Markdown 文件，也不要修改 AGENTS.md。
- 每份 Markdown 只列出该课程的标题候选和论文要求。分隔线区分不同来源，请通读全部要求。完成后用正式论文全文替换原需求，不保留候选和要求清单。
- 用 UTF-8 编写。每门课的字数、摘要长度、关键词数量、文献数量等均以该课要求为准。不得编造参考文献或数据，无法核实时先向用户确认。
- 首行唯一的一级标题（#）是最终论文标题，同时用于封面和正文。其后依次填写摘要、关键词、论文正文、参考文献，段落之间空一行。
- 用“摘要：内容”和“关键词：词语；词语”分别起段，使用中文冒号，关键词之间仅用中文分号。
- 章节依次使用 ##、###、####（H2、H3、H4），不要跳级，禁止手动添加章节编号。结论使用 ## 结论。
- 仅使用 PNG、JPEG 图片，将图片直接放在与 Markdown 去掉扩展名后同名的目录中。例如 管理学原理.md 使用独立段落 ![研究框架](./管理学原理/framework.png)。图片描述仅填写图名。文件名中的空格等特殊字符应进行 URL 编码。禁止绝对路径、远程图片、Base64 和目录穿越。没有图片时无需创建目录。
- 每个 GFM 表格前用独立段落“表：表名”，表格包含表头、分隔行和数据行。不要填写图号或表号。在每张图和每个表下方紧接独立段落“资料来源：内容”。
- 正文引用用 [1]、[2] 等标注，多篇连写为 [1][2]。文末使用 ## 参考文献，每条占一行，按 [1]、[2] 等连续编号，并使用 [J]、[D]、[M]、[EB/OL] 等真实文献类型标识。正文引用和文献编号必须双向对应。
- 正文及表格使用纯文本。禁止原始 HTML、手动排版、手动缩进或换页，以及列表、代码、引文块、分隔线、加粗、斜体、链接等其他 Markdown 结构。网址可写作纯文本。封面、图表编号、字体及页码由系统生成。
`;

function fileName(name: string, id: number, used: Set<string>) {
	// Reserve both the Markdown file and its potential image directory on case-insensitive disks.
	let stem =
		Array.from(name.normalize().replaceAll(/[<>:"/\\|?*\p{Cc}]/gu, "_"))
			.slice(0, 55)
			.join("")
			.replaceAll(/^[.\s]+|[.\s]+$/g, "") || "课程";
	if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(stem)) {
		stem = "_" + stem;
	}
	let candidate = stem;
	let n = 0;
	while (used.has(candidate.toLowerCase()) || used.has(candidate.toLowerCase() + ".md")) {
		candidate = stem + "-" + id + (n ? "-" + n : "");
		n++;
	}
	used.add(candidate.toLowerCase());
	used.add(candidate.toLowerCase() + ".md");
	return candidate + ".md";
}

type Source = {
	courseId: number;
	name: string;
	materialId: number | null;
	syncStatus: string | null;
	result: string | null;
};

function section(heading: string, lines: Array<string>) {
	if (!lines.length) {
		return "";
	}
	const items = lines.map((line) => "- " + line.replaceAll(/\r?\n/g, "\n  "));
	return "## " + heading + "\n\n" + items.join("\n");
}

function requirements(sources: Array<Source>) {
	const blocks = new Set<string>();
	for (const { result, materialId, syncStatus } of sources) {
		if (syncStatus && syncStatus !== "succeeded") {
			return null;
		}
		if (materialId === null) {
			continue;
		}
		// An unprocessed or malformed source must not leave a partial assignment in the ZIP.
		if (!result) {
			return null;
		}
		const analysis = documentAnalysis.safeParse(JSON.parse(result));
		if (!analysis.success) {
			return null;
		}
		const requirement = analysis.data.requirement;
		if (!requirement) {
			continue;
		}
		const { titles, requirements } = requirement;
		const block = [section("标题候选", titles), section("论文要求", requirements)]
			.filter(Boolean)
			.join("\n\n");
		if (block) {
			blocks.add(block);
		}
	}
	return blocks.size ? Array.from(blocks).join("\n\n---\n\n") + "\n" : "";
}

export async function downloadRequirements(db: D1Database) {
	// One snapshot, including incomplete sources that the analysis API normally filters out.
	const { results } = await db
		.prepare(
			`SELECT c.id AS courseId, c.name, t.status AS syncStatus, m.id AS materialId, a.result
		FROM courses c
		LEFT JOIN sync_tasks t ON t.run_id = c.last_run_id AND t.course_id = c.id AND t.type = 'course'
		LEFT JOIN materials m ON m.course_id = c.id AND m.last_run_id = c.last_run_id
		LEFT JOIN document_analyses a ON a.sha256 = m.sha256 AND a.version = ?
			AND a.status = 'succeeded' AND ${availableMaterial}
		WHERE c.last_run_id = ${currentCatalog} AND c.submitted = 0
			AND NOT EXISTS (SELECT 1 FROM papers p WHERE p.course_id = c.id)
		ORDER BY c.id, m.node_id, m.id, m.kind`,
		)
		.bind(ANALYSIS_VERSION)
		.all<Source>();

	const used = new Set(["agents.md", "manifest.json", "__macosx"]);
	const skipped: Array<number> = [];
	const empty: Array<number> = [];
	const courses = [];
	const files: Record<string, Uint8Array> = { "AGENTS.md": strToU8(instructions) };
	for (const [courseId, sources] of Map.groupBy(results, (row) => row.courseId)) {
		const text = requirements(sources);
		if (!text) {
			(text === null ? skipped : empty).push(courseId);
			continue;
		}
		const name = fileName(sources[0].name, courseId, used);
		files[name] = strToU8(text);
		courses.push({ courseId, fileName: name });
	}
	const response = courses.length
		? archive(files, courses, "requirements.zip")
		: failure(
				409,
				"NO_REQUIREMENTS",
				skipped.length || empty.length
					? "暂无可下载的完整需求，请检查课程同步和要求分析结果。"
					: "没有待编写的课程。",
			);
	if (skipped.length) {
		response.headers.set("X-Skipped-Courses", skipped.join(","));
	}
	if (empty.length) {
		response.headers.set("X-Empty-Courses", empty.join(","));
	}
	return response;
}
