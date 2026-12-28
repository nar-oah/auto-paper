import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { handleRequest } from "../src/api";

function request(path: string, method = "GET") {
	return handleRequest(new Request(`https://course-sync${path}`, { method }), env);
}

describe("internal API", () => {
	it("validates IDs, routes and methods before accessing storage", async () => {
		for (const path of [
			"/sync/bad",
			"/sync/123/errors",
			"/courses/2e4/materials",
			"/courses/2/materials/0/1/file",
			"/courses/2/materials/1/9007199254740992/file",
		]) {
			const response = await request(path);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				ok: false,
				error: { code: expect.any(String) },
			});
		}
		expect((await request("/unknown")).status).toBe(404);
		expect((await request("/sync")).headers.get("Allow")).toBe("POST");
		expect((await request("/courses", "POST")).status).toBe(400);
		expect((await request("/courses", "DELETE")).headers.get("Allow")).toBe("GET, POST");
		expect((await request(`/sync/${crypto.randomUUID()}/errors`)).status).toBe(404);
	});

	it("returns a safe error when a binding fails", async () => {
		const broken = {
			...env,
			DB: Object.assign({}, env.DB, {
				prepare() {
					throw new Error("private details");
				},
			}),
		};
		const response = await handleRequest(new Request("https://course-sync/courses"), broken);
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ ok: false, error: { code: "INTERNAL_ERROR" } });
	});

	it("exposes only the active catalog and streams the correct private file", async () => {
		const oldId = crypto.randomUUID();
		const id = crypto.randomUUID();
		const taskId = crypto.randomUUID();
		const key = "private-test-key";
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO sync_runs (id, status, catalog_ready) VALUES (?, 'succeeded', 1)",
			).bind(oldId),
			env.DB.prepare(`INSERT INTO sync_runs (id, status, catalog_ready, total_courses, session)
				VALUES (?, 'running', 1, 1, 'private-session')`).bind(id),
			env.DB.prepare(
				"INSERT INTO courses (id, name, last_run_id) VALUES (1, 'old', ?), (2, 'current', ?)",
			).bind(oldId, id),
			env.DB.prepare(`INSERT INTO sync_tasks (id, run_id, course_id, type, status)
				VALUES (?, ?, 2, 'course', 'running')`).bind(taskId, id),
			env.DB.prepare(`INSERT INTO sync_errors (run_id, task_id, course_id, node_id, material_id, code)
				VALUES (?, ?, 2, 3, 4, 'UNKNOWN_TYPE')`).bind(id, taskId),
			...[oldId, id].map((run, i) =>
				env.DB.prepare(`INSERT INTO materials
				(course_id, node_id, node_name, id, name, file_name, upload_path, extension, r2_key, sha256, size, status, last_run_id)
				VALUES (2, 3, 'node', ?, 'title', '文档.docx', 'https://s3.taiskeji.com/hidden.docx', 'docx', ?, ?, 5, 'downloaded', ?)`).bind(
					5 + i,
					key,
					"a".repeat(64),
					run,
				),
			),
		]);

		const latest = await (await request("/sync/latest")).json();
		expect(latest).toEqual(await (await request(`/sync/${id}`)).json());
		expect(latest).toMatchObject({ ok: true, data: { id, status: "running", totalCourses: 1 } });
		expect(JSON.stringify(latest)).not.toContain("private-session");
		expect(await (await request(`/sync/${id}/errors`)).json()).toMatchObject({
			ok: true,
			data: [{ taskId, courseId: 2, nodeId: 3, materialId: 4, code: "UNKNOWN_TYPE" }],
		});
		expect(await (await request("/courses")).json()).toMatchObject({
			ok: true,
			data: [{ id: 2, lastRunId: id, candidateCount: 1, syncStatus: "running" }],
		});
		expect((await request("/courses/1/materials")).status).toBe(404);
		const list = await (await request("/courses/2/materials")).json();
		expect(list).toMatchObject({
			ok: true,
			data: [{ id: 6, nodeName: "node", fileName: "文档.docx", status: "downloaded" }],
		});
		expect(JSON.stringify(list)).not.toMatch(/private-test-key|s3\.taiskeji/);

		const path = "/courses/2/materials/3/6/file";
		expect((await request(path)).status).toBe(404);
		await env.FILES.put(key, "bytes");
		expect((await request("/courses/2/materials/3/5/file")).status).toBe(404);
		expect((await request("/courses/2/materials/7/6/file")).status).toBe(404);
		const file = await request(path);
		expect(file.status).toBe(200);
		expect(file.headers.get("Content-Disposition")).toContain(encodeURIComponent("文档.docx"));
		expect(file.headers.get("Content-Type")).toContain("wordprocessingml.document");
		expect(new TextDecoder().decode(await file.arrayBuffer())).toBe("bytes");
	});
});
