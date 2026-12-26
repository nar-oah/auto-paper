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
- 使用 UTF-8。全文唯一的一级标题（#）是最终论文标题。章节、小节等依次使用对应层级的 Markdown 标题。
- 仅使用 PNG、JPEG 图片。将图片直接放在与 Markdown 去掉扩展名后同名的目录中，例如 管理学原理.md 使用 ![研究框架](./管理学原理/framework.png)。文件名中的空格等特殊字符应进行 URL 编码。禁止绝对路径、远程图片、Base64 和目录穿越。没有图片时无需创建目录。
- 表格使用标准 GFM 表格，包含表头和分隔行。
- 不处理封面或 Word 排版。不得编造参考文献或数据，无法核实的内容请先向用户确认。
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
