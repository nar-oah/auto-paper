import { ANALYSIS_VERSION } from "@auto-paper/analysis-schedule/current";
import { env, exports } from "cloudflare:workers";
import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vite-plus/test";
import { seedCourse } from "./fixtures";

const assignment = {
	titles: ["互联网治理", "数字治理"],
	requirements: ["任选其一", "不少于 3000 字"],
	submissionTime: "下周五",
	submissionLocation: "教学楼 301",
	submissionRecipient: "张老师",
};

async function source(
	courseId: number,
	kind = "work",
	requirement: unknown = assignment,
	status = "succeeded",
	version = ANALYSIS_VERSION,
) {
	const hash = crypto.randomUUID();
	await env.DB.batch([
		env.DB.prepare(`INSERT INTO materials
			(course_id,node_id,node_name,id,name,kind,sha256,last_run_id,status,extension,r2_key,content)
			VALUES (?,2,'期末',3,'原始资料名',?,?,'run','downloaded',?,?,?)`).bind(
			courseId,
			kind,
			hash,
			kind === "material" ? "doc" : null,
			kind === "material" ? "private-key" : null,
			kind === "material" ? null : "原始内容",
		),
		env.DB.prepare(`INSERT INTO document_analyses (sha256,version,task_id,status,result)
			VALUES (?,?,?,?,?)`).bind(
			hash,
			version,
			hash,
			status,
			status === "succeeded" ? JSON.stringify({ requirement }) : null,
		),
	]);
}

const download = () => exports.default.fetch("https://paper-management/requirements.zip");

async function zip(response: Response) {
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("application/zip");
	expect(response.headers.get("Content-Disposition")).toBe(
		'attachment; filename="requirements.zip"',
	);
	const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
	return Object.fromEntries(
		Object.entries(entries).map(([path, bytes]) => [path, strFromU8(bytes)]),
	);
}

it("groups valid sources by course, includes only writing instructions, and leaves state unchanged", async () => {
	await seedCourse();
	await source(1, "material");
	await source(1, "exam", { ...assignment, titles: ["补充选题"], requirements: ["引用 8 篇文献"] });
	await source(1, "work", null);
	const files = await zip(await download());
	expect(Object.keys(files).sort()).toEqual(["AGENTS.md", "manifest.json", "管理学原理.md"]);
	expect(JSON.parse(files["manifest.json"])).toEqual({
		courses: [{ courseId: 1, fileName: "管理学原理.md" }],
	});
	for (const word of [
		"manifest.json",
		"文件名",
		"替换",
		"一级标题",
		"最终论文标题",
		"同名",
		"./管理学原理/framework.png",
		"GFM",
		"封面",
		"摘要：",
		"关键词：",
		"中文分号",
		"手动添加章节编号",
		"图片描述仅填写图名",
		"表：表名",
		"资料来源：",
		"## 参考文献",
		"[J]、[D]、[M]",
		"原始 HTML",
		"手动排版",
		"以该课要求为准",
		"不得编造参考文献或数据",
	]) {
		expect(files["AGENTS.md"]).toContain(word);
	}
	const text = files["管理学原理.md"];
	for (const item of [
		...assignment.titles,
		...assignment.requirements,
		"补充选题",
		"引用 8 篇文献",
	]) {
		expect(text).toContain(item);
	}
	expect(text).not.toMatch(/^# |下周五|教学楼|张老师|原始资料名|原始内容|private-key|submission/m);
	expect(await env.DB.prepare("SELECT submitted,submitted_at FROM courses").first()).toEqual({
		submitted: 0,
		submitted_at: null,
	});
	expect(await env.DB.prepare("SELECT count(*) AS n FROM papers").first("n")).toBe(0);
	expect((await env.FILES.list()).objects).toHaveLength(0);
});

it("never exports partial, stale, submitted or uploaded work, and identifies incomplete courses", async () => {
	for (let id = 1; id <= 11; id++) {
		await seedCourse(id, "课程" + id);
		await source(id);
	}
	await source(2, "exam", assignment, "queued");
	await source(3, "exam", assignment, "failed");
	await source(4, "material", { ...assignment, titles: "损坏" });
	await source(5, "exam", assignment, "succeeded", ANALYSIS_VERSION - 1);
	await source(6, "exam");
	await source(11, "material");
	await env.DB.batch([
		env.DB.prepare("UPDATE materials SET sha256 = 'new' WHERE course_id = 6 AND kind = 'exam'"),
		env.DB.prepare("UPDATE courses SET submitted = 1 WHERE id = 7"),
		env.DB.prepare(`INSERT INTO papers (course_id,title,file_name,markdown_key,assets,version,sha256)
			VALUES (8,'已上传','课程8.md','key','{}','version',?)`).bind("a".repeat(64)),
		env.DB.prepare("INSERT INTO sync_runs (id,status) VALUES ('old','failed')"),
		env.DB.prepare("UPDATE courses SET last_run_id = 'old' WHERE id = 9"),
		env.DB.prepare(
			"INSERT INTO sync_tasks (id,run_id,course_id,type,status) VALUES ('task','run',10,'course','running')",
		),
		env.DB.prepare("UPDATE materials SET status='failed' WHERE course_id = 11 AND kind='material'"),
	]);
	const response = await download();
	expect(response.headers.get("X-Skipped-Courses")).toBe("2,3,4,5,6,10,11");
	expect(Object.keys(await zip(response)).sort()).toEqual([
		"AGENTS.md",
		"manifest.json",
		"课程1.md",
	]);
});

it("does not create an empty ZIP when no course has usable requirements", async () => {
	await seedCourse(1);
	await seedCourse(2);
	await seedCourse(3);
	await source(2, "exam", null);
	await source(3, "work", { ...assignment, titles: [], requirements: [] });
	const response = await download();
	expect(response.status).toBe(409);
	expect(response.headers.has("X-Skipped-Courses")).toBe(false);
	expect(response.headers.get("X-Empty-Courses")).toBe("1,2,3");
	expect(await response.json()).toMatchObject({ ok: false, error: { code: "NO_REQUIREMENTS" } });
});

it("reserves portable, unique Markdown and directory names and preserves course IDs", async () => {
	const names = [
		"A/B",
		"A:B",
		"A:B",
		"a_b",
		"AGENTS",
		"manifest.json",
		"__MACOSX",
		"NUL",
		"../",
		"📚".repeat(80),
	];
	for (const [i, name] of names.entries()) {
		await seedCourse(i + 1, name);
		await source(i + 1);
	}
	const files = await zip(await download());
	const { courses } = await new Response(files["manifest.json"]).json<{
		courses: Array<{ courseId: number; fileName: string }>;
	}>();
	expect(courses.map(({ courseId }) => courseId)).toEqual(names.map((_, i) => i + 1));
	const used = new Set(["agents.md", "manifest.json", "__macosx"]);
	for (const { fileName } of courses) {
		expect(files[fileName]).toContain("数字治理");
		expect(fileName).not.toMatch(/[\\/:*?"<>|]|^\.|^nul\./i);
		expect(new TextEncoder().encode(fileName).length).toBeLessThanOrEqual(255);
		for (const key of [fileName, fileName.slice(0, -3)]) {
			expect(used.has(key.toLowerCase())).toBe(false);
			used.add(key.toLowerCase());
		}
	}
});

it("keeps manual and unchanged platform courses usable after a partial sync", async () => {
	await env.DB.batch([
		env.DB.prepare(`INSERT INTO sync_runs (id,status,catalog_ready,catalog_sources)
			VALUES ('run','succeeded',1,'["online","labor"]'),('next','partial',1,'["labor"]')`),
		env.DB.prepare(`INSERT INTO courses (id,name,source,remote_id,last_run_id) VALUES
			(1,'在线','online',1,'run'),(2,'劳动','labor',1,'next'),
			(3,'手动','manual',NULL,'manual'),(4,'旧劳动','labor',2,'run')`),
	]);
	for (const id of [1, 2, 3, 4]) {
		await source(id, "material");
	}
	await env.DB.prepare(`UPDATE materials SET last_run_id =
		(SELECT last_run_id FROM courses WHERE id = materials.course_id)`).run();
	const service = "https://paper-management";
	expect(await (await exports.default.fetch(service + "/papers")).json()).toMatchObject({
		data: [{ courseId: 1 }, { courseId: 2 }, { courseId: 3 }],
	});
	const files = await zip(await download());
	expect(JSON.parse(files["manifest.json"])).toEqual({
		courses: [
			{ courseId: 1, fileName: "在线.md" },
			{ courseId: 2, fileName: "劳动.md" },
			{ courseId: 3, fileName: "手动.md" },
		],
	});
	for (const id of [1, 2, 3]) {
		const response = await exports.default.fetch(service + "/courses/" + id + "/submission", {
			method: "POST",
			body: JSON.stringify({ submitted: true }),
		});
		expect(await response.json()).toMatchObject({ data: { courseId: id, submitted: true } });
	}
	expect((await download()).status).toBe(409);
});
