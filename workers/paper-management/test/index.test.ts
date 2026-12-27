import { applyD1Migrations, reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { seedCourse } from "./fixtures";

function request(path: string, method = "GET", data?: unknown) {
	return exports.default.fetch("https://paper-management" + path, {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(data),
	});
}

it("upgrades an existing catalog in place and defaults new and existing courses to unsubmitted", async () => {
	await reset();
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 3));
	await seedCourse();
	expect((await request("/papers")).status).toBe(503);
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	await seedCourse(2);
	expect(await (await request("/papers")).json()).toEqual({
		ok: true,
		data: [1, 2].map((courseId) => ({
			courseId,
			submitted: false,
			submittedAt: null,
			paper: null,
		})),
	});
	expect(await env.DB.prepare("SELECT name FROM courses WHERE id = 1").first("name")).toBe(
		"管理学原理",
	);
	await expect(
		env.DB.prepare("UPDATE courses SET submitted = 2 WHERE id = 1").run(),
	).rejects.toThrow();
});

it("validates routes, methods, IDs and exact boolean submission payloads", async () => {
	await seedCourse();
	expect((await request("/")).status).toBe(404);
	expect((await request("/courses/1/paper", "PATCH")).headers.get("Allow")).toBe(
		"GET, POST, DELETE",
	);
	expect((await request("/courses/1/submission")).status).toBe(405);
	expect((await request("/requirements.zip", "POST")).status).toBe(405);
	for (const id of ["00", "0", "01", "2e2", "9007199254740992"]) {
		expect((await request(`/courses/${id}/paper`)).status).toBe(400);
	}
	for (const body of [undefined, {}, { submitted: "false" }, { submitted: true, courseId: 2 }]) {
		expect((await request("/courses/1/submission", "POST", body)).status).toBe(400);
	}
	expect((await request("/courses/9/submission", "POST", { submitted: true })).status).toBe(404);
});

it("persists and reverses manual submission without uploading a paper or changing sync timestamps", async () => {
	await seedCourse();
	const submit = (submitted: boolean) => request("/courses/1/submission", "POST", { submitted });
	await env.DB.prepare("UPDATE courses SET updated_at = '2025-01-02 12:34:56'").run();
	const response = await submit(true);
	expect(await response.json()).toMatchObject({
		ok: true,
		data: { courseId: 1, submitted: true, submittedAt: expect.any(String) },
	});
	const submittedAt = "2026-01-02 12:34:56";
	await env.DB.prepare("UPDATE courses SET submitted_at = ?").bind(submittedAt).run();
	await submit(true);
	const list = await request("/papers");
	expect(list.headers.get("Cache-Control")).toBe("no-store");
	expect(await list.json()).toEqual({
		ok: true,
		data: [{ courseId: 1, submitted: true, submittedAt, paper: null }],
	});
	expect(await (await submit(false)).json()).toEqual({
		ok: true,
		data: { courseId: 1, submitted: false, submittedAt: null },
	});
	expect(
		await env.DB.prepare("SELECT submitted, submitted_at, updated_at FROM courses").first(),
	).toEqual({ submitted: 0, submitted_at: null, updated_at: "2025-01-02 12:34:56" });
});

it("limits all operations to the latest published catalog and exposes only current metadata", async () => {
	await seedCourse();
	await seedCourse(2);
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO sync_runs (id,status,catalog_ready) VALUES ('new','succeeded',1),('draft','running',0)",
		),
		env.DB.prepare("UPDATE courses SET last_run_id = 'new' WHERE id = 2"),
		env.DB.prepare(`INSERT INTO papers (course_id,title,file_name,markdown_key,assets,version,sha256)
			VALUES (2,'最终题目','历史.md','private-key','{}','v2',?)`).bind("a".repeat(64)),
	]);
	for (const method of ["GET", "POST", "DELETE"]) {
		expect((await request("/courses/1/paper", method)).status).toBe(404);
	}
	expect((await request("/courses/1/submission", "POST", { submitted: true })).status).toBe(404);
	expect(await (await request("/papers")).json()).toEqual({
		ok: true,
		data: [
			{
				courseId: 2,
				submitted: false,
				submittedAt: null,
				paper: {
					title: "最终题目",
					fileName: "历史.md",
					version: "v2",
					pdfReady: false,
					uploadedAt: expect.any(String),
				},
			},
		],
	});
});
