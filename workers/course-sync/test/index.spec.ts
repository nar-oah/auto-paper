import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, assert, describe, expect, it, vi } from "vite-plus/test";
import { processCourse } from "../src/course";
import worker from "../src/index";
import { finishTask, loadTask } from "../src/repository";

type Work = { taskId: string; revision: number };
const queueName = "auto-paper-course-sync";
const links = (n: number) =>
	Array.from({ length: n }, (_, i) => ({ id: i + 1, name: "测试" + (i + 1) }));
const file = (id: number, ext = "docx") => ({
	id,
	name: "文档",
	fileName: "资料",
	uploadPath: "https://s3.taiskeji.com/" + id + "." + ext,
});
const result = (list: Array<unknown>, pageCount = 1) =>
	Response.json({ result: { list, pageInfo: { pageCount } } });
const exam = { id: 1_516_722, name: "期末", tabExam: true };
const work = { id: 1_516_719, name: "作业", tabWork: true };
const examTask = {
	id: 5,
	title: "考试论文",
	flag: 0,
	url: "/api/exam.json?examId=1009364&token=private",
};
const workTask = { id: 6, title: "作业论文", flag: "1", url: "/api/work.json?workId=1021232" };
const landing = () =>
	new Response(
		'<a id="start-btn" href="/api/exam/start.json?nodeId=1516722&amp;examId=1009364">开始</a>',
	);
const prompt = () =>
	new Response(
		'<form><div class="content">写期末论文<br>参考<a href="https://s3.taiskeji.com/skip.doc">附件</a></div></form>',
	);

function simulation() {
	const pending: Array<Work> = [];
	const send = vi.fn(async (body: Work) => {
		pending.push(body);
	});
	const sendBatch = vi.fn(async (items: Array<{ body: Work }>) => {
		pending.push(...items.map(({ body }) => body));
	});
	const sendAnalysis = vi.fn(async (_items: Array<{ body: { taskId: string } }>) => {});
	const run = vi.fn(async () => ({
		choices: [{ message: { content: "a1B2" }, finish_reason: "stop" }],
	}));
	const bindings = {
		...env,
		STUDENT_ID: "test-user",
		STUDENT_PASSWORD: "test-password",
		SESSION_KEY: crypto.randomUUID(),
		SYNC_QUEUE: Object.assign({}, env.SYNC_QUEUE, { send, sendBatch }),
		ANALYSIS_QUEUE: Object.assign({}, env.ANALYSIS_QUEUE, { sendBatch: sendAnalysis }),
		AI: Object.assign({}, env.AI, { run }),
	};

	const addresses = {
		online: "https://online.taiskeji.com",
		labor: "https://labor.taiskeji.com",
		publicWelfare: "https://public.taiskeji.com",
	};
	const school = {
		discover: () => Response.json({ status: "success", data: addresses }),
		courses: () => result(links(1)),
		otherCourses: (_origin: string) => result([]),
		chapters: (_id: number, _origin: string) =>
			result([{ nodeList: [{ id: 3, name: "材料", tabFile: true }] }]),
		page: (_id: number, _page: number) => result([file(5)]),
		assessments: (nodeId: number) => result([nodeId === exam.id ? examTask : workTask]),
		detail: (_url: URL) => prompt(),
		download: (path: string): Response | Promise<Response> => new Response("content-" + path),
		login: (origin: string) =>
			Response.json({ redirect: origin + "/?token=mock-token-" + new URL(origin).host }),
	};
	const http = vi.fn<typeof fetch>(async (input, init) => {
		const url = new URL(String(input));
		if (url.host === "api.microlink.io") {
			return school.discover();
		}
		if (url.host === "s3.taiskeji.com") {
			return school.download(url.pathname);
		}
		if (url.pathname === "/service/code") {
			return new Response("png", {
				headers: {
					"Content-Type": "image/png",
					"Set-Cookie": "sid=mock-session-" + url.host + "; Path=/",
				},
			});
		}
		if (url.pathname === "/user/login.json") {
			return school.login(url.origin);
		}
		if (/^\/api\/(exam|work)[./]/.test(url.pathname)) {
			return school.detail(url);
		}
		const form = init?.body;
		assert.instanceOf(form, FormData);
		if (
			new Headers(init?.headers).get("Cookie") !== "sid=mock-session-" + url.host ||
			form.get("token") !== "mock-token-" + url.host
		) {
			throw new Error("lost test session");
		}
		if (url.pathname === "/api/course/list.json") {
			return url.origin === addresses.online ? school.courses() : school.otherCourses(url.origin);
		}
		if (url.pathname === "/api/course/chapter.json") {
			return school.chapters(Number(form.get("courseId")), url.origin);
		}
		if (url.pathname === "/api/node/material.json") {
			return school.page(Number(form.get("nodeId")), Number(form.get("page")));
		}
		if (/^\/api\/node\/(exam|work)\.json$/.test(url.pathname)) {
			return school.assessments(Number(form.get("nodeId")));
		}
		throw new Error("unexpected request");
	});
	vi.stubGlobal("fetch", http);

	const request = (path: string, method = "GET") =>
		worker.fetch(new Request("https://internal" + path, { method }), bindings);
	async function start() {
		const response = await request("/sync", "POST");
		expect(response.status).toBe(202);
		return (await response.json<{ data: { id: string } }>()).data.id;
	}
	async function deliver(body = pending.shift()!, attempts = 1, dlq = false) {
		expect(body).toBeDefined();
		expect(Object.keys(body).sort()).toEqual(["revision", "taskId"]);
		const batch = createMessageBatch(queueName + (dlq ? "-dlq" : ""), [
			{ id: crypto.randomUUID(), attempts, body, timestamp: new Date() },
		]);
		const ctx = createExecutionContext();
		const retry = vi.spyOn(batch.messages[0], "retry");
		await worker.queue(batch, bindings);
		const { retryMessages } = await getQueueResult(batch, ctx);
		// The Vitest helper reports only message IDs. Inspect the actual retry options too.
		return retryMessages.map(({ msgId }) => ({ msgId, ...retry.mock.calls[0][0] }));
	}
	async function drain() {
		for (let i = 0; pending.length && i < 60; i++) {
			expect(await deliver()).toEqual([]);
		}
		expect(pending).toHaveLength(0);
	}
	const latest = async () => (await request("/sync/latest")).json();
	return {
		bindings,
		pending,
		request,
		start,
		deliver,
		drain,
		latest,
		school,
		addresses,
		http,
		run,
		send,
		sendBatch,
		sendAnalysis,
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("course sync worker", () => {
	it("preserves manual submission and paper data when a later catalog renames a course", async () => {
		const s = simulation();
		await s.start();
		await s.drain();
		await env.DB.batch([
			env.DB.prepare(
				"UPDATE courses SET submitted = 1, submitted_at = '2026-11-11 11:11:11' WHERE id = 1",
			),
			env.DB.prepare(`INSERT INTO papers (course_id, title, file_name, markdown_key, assets, version, sha256)
				VALUES (1, '标题', '原名.md', 'papers/1/v1/原名.md', '{}', 'v1', ?)`).bind("a".repeat(64)),
		]);
		s.school.courses = () => result([{ id: 1, name: "新课程名" }]);
		const run = await s.start();
		await s.drain();
		expect(
			await env.DB.prepare(`SELECT c.name, c.last_run_id, c.submitted, c.submitted_at, p.version
			FROM courses c JOIN papers p ON p.course_id = c.id WHERE c.id = 1`).first(),
		).toEqual({
			name: "新课程名",
			last_run_id: run,
			submitted: 1,
			submitted_at: "2026-11-11 11:11:11",
			version: "v1",
		});
	});

	it("stores prompt text in D1, shares analysis across tabs and retains the original Word download", async () => {
		const s = simulation();
		s.school.chapters = () => result([{ nodeList: [{ ...exam, tabFile: true }, work] }]);
		const content = "写期末论文\n参考附件";
		const bytes = new TextEncoder().encode(content);
		const hash = "f262c6ee31c30405dc2bd50f16c59066251512ee4cbda2c8aa64a7e08ca43784";
		await s.start();
		await s.deliver();
		await s.deliver();
		expect(s.pending).toMatchObject([{ revision: 1 }]); // Budget yields before the next source.
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded" } });
		expect(await (await s.request("/courses")).json()).toMatchObject({
			data: [{ candidateCount: 3 }],
		});
		const text = {
			status: "downloaded",
			content,
			sha256: hash,
			size: bytes.byteLength,
			fileName: null,
			extension: null,
		};
		const materials = await (await s.request("/courses/1/materials")).json();
		expect(materials).toMatchObject({
			data: [
				{ ...text, id: 6, kind: "work", name: "作业论文" },
				{ ...text, id: 5, kind: "exam", name: "考试论文" },
				{ id: 5, kind: "material", extension: "docx", content: null },
			],
		});
		expect(JSON.stringify(materials)).not.toMatch(/mock-token|private|taiskeji/);
		expect((await env.FILES.list()).objects).toHaveLength(1);
		expect(
			s.http.mock.calls.filter(([url]) => String(url).includes("s3.taiskeji.com")),
		).toHaveLength(1);
		const original = await s.request("/courses/1/materials/1516722/5/file");
		expect(new TextDecoder().decode(await original.arrayBuffer())).toBe("content-/5.docx");
		expect((await s.request("/courses/1/materials/1516719/6/file")).status).toBe(404);
		expect(s.sendAnalysis).toHaveBeenCalledTimes(2);
		expect(
			await env.DB.prepare("SELECT status FROM document_analyses WHERE sha256 = ?")
				.bind(hash)
				.first("status"),
		).toBe("queued");
	});

	it("skips closed tasks and retries publication without reopening the assessment", async () => {
		const s = simulation();
		s.school.chapters = () => result([{ nodeList: [work, exam] }]);
		s.school.assessments = (nodeId) =>
			nodeId === exam.id
				? Response.json({ status: false, msg: "未开放" })
				: result([
						...[-1, 2, 3, 9, null].map((flag, id) => ({ ...workTask, id: id + 1, flag })),
						workTask,
					]);
		s.sendAnalysis.mockRejectedValueOnce(new Error("transient"));
		await s.start();
		await s.deliver();
		const job = s.pending.shift()!;
		expect(await s.deliver(job)).toMatchObject([{ delaySeconds: 5 }]);
		const cursor = await env.DB.prepare(
			"SELECT cursor FROM sync_tasks WHERE type = 'course'",
		).first<string>("cursor");
		expect(cursor).not.toMatch(/mock-token|写期末论文|workId/);
		expect(await s.deliver(job, 2)).toEqual([]);
		await s.drain();
		expect(
			s.http.mock.calls.filter(([url]) => String(url).includes("/api/work.json")),
		).toHaveLength(1);
		expect(s.sendAnalysis).toHaveBeenCalledTimes(2);
		expect((await env.FILES.list()).objects).toHaveLength(0);
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded" } });
	});

	it("renews the session after a start without replaying it on a stale list, then scans the next source", async () => {
		const s = simulation();
		s.school.chapters = () => result([{ nodeList: [exam, work] }]);
		let starts = 0;
		s.school.detail = (url) => {
			if (url.pathname === "/api/work.json") {
				return prompt();
			}
			if (url.pathname === "/api/exam/start.json") {
				starts++;
				return Response.json({ status: true, result: { url: "/api/exam/index.json" } });
			}
			if (url.pathname === "/api/exam/index.json") {
				return Response.json({ msg: "登录已失效" });
			}
			return landing();
		};
		const id = await s.start();
		await s.drain();
		expect(starts).toBe(1);
		expect(s.run).toHaveBeenCalledTimes(4);
		expect(await (await s.request("/sync/" + id + "/errors")).json()).toMatchObject({
			data: [
				{ nodeId: exam.id, kind: "exam", materialId: 5, code: "IN_PROGRESS_NO_PROMPT" },
				{ code: "MATERIAL_FAILURES" },
			],
		});
		expect(await (await s.request("/courses/1/materials")).json()).toMatchObject({
			data: [
				{ kind: "work", status: "downloaded" },
				{ kind: "exam", status: "failed", content: null },
			],
		});
		expect(s.sendAnalysis).toHaveBeenCalledTimes(1);
	});

	it("does not replay a start after losing the delivery before its final cursor write", async () => {
		const s = simulation();
		s.school.chapters = () => result([{ nodeList: [exam] }]);
		let starts = 0;
		s.school.detail = (url) => {
			if (url.pathname !== "/api/exam/start.json") {
				return landing();
			}
			starts++;
			throw new Error("response lost");
		};
		await s.start();
		await s.deliver();
		const job = s.pending[0];
		const task = await loadTask(env.DB, job.taskId, job.revision);
		await processCourse(s.bindings, task!, false); // Simulate losing the final D1 batch.
		const saved = await loadTask(env.DB, job.taskId, job.revision);
		expect(JSON.parse(saved!.cursor!)).toMatchObject({ node: 0, offset: 0, startedId: 1_009_364 });
		await s.drain();
		expect(starts).toBe(1);
		expect(s.sendAnalysis).not.toHaveBeenCalled();
	});

	it("starts asynchronously, prevents overlapping runs, seals the session and ignores duplicate messages", async () => {
		const s = simulation();
		const id = await s.start();
		expect(s.http).not.toHaveBeenCalled();
		const busy = await s.request("/sync", "POST");
		expect(busy.status).toBe(409);
		expect(await busy.json()).toMatchObject({ ok: false, error: { code: "SYNC_IN_PROGRESS", id } });
		expect(s.pending).toHaveLength(1);
		const discover = s.pending[0];
		expect(await s.deliver()).toEqual([]);
		await s.deliver(discover);
		expect(s.pending).toHaveLength(1);
		const session = await env.DB.prepare(
			"SELECT session FROM sync_runs WHERE id != 'manual'",
		).first<string>("session");
		expect(session).toBeTruthy();
		expect(session).not.toMatch(/mock-token|mock-session|test-password/);
		const task = s.pending[0];
		await s.drain();
		await s.deliver(task);
		await s.deliver(task, 1, true);
		expect(s.http).toHaveBeenCalledTimes(13);
		expect(await s.latest()).toMatchObject({
			data: { id, status: "succeeded", processedCourses: 1, succeededCourses: 1 },
		});
		expect(
			await env.DB.prepare("SELECT session FROM sync_runs WHERE id != 'manual'").first("session"),
		).toBeNull();
		expect(
			new TextDecoder().decode(
				await (await s.request("/courses/1/materials/3/5/file")).arrayBuffer(),
			),
		).toBe("content-/5.docx");
	});

	it("continues inside a page, fetches all pages and nodes, and discards stale continuations", async () => {
		const s = simulation();
		s.school.chapters = () =>
			result([
				{ nodeList: null },
				{ nodeList: links(25).map((node) => ({ ...node, tabFile: true })) },
			]);
		s.school.page = (node, page) => {
			if (node === 1 && page === 1) {
				return result([file(8, "pdf"), ...links(8).map(({ id }) => file(id))], 2);
			}
			if (node === 1) {
				return result([file(9, "DOC")], 2);
			}
			return result(node === 25 ? [file(10)] : []);
		};
		const fetched: Array<string> = [];
		s.school.download = (path) => {
			fetched.push(path);
			return new Response("sample");
		};
		await s.start();
		await s.deliver();
		const original = s.pending[0];
		await s.deliver();
		expect(s.pending).toEqual([{ ...original, revision: 1 }]);
		const count = s.http.mock.calls.length;
		await s.deliver(original);
		expect(s.http).toHaveBeenCalledTimes(count);
		await s.drain();
		expect(fetched).toHaveLength(10);
		expect(new Set(fetched).size).toBe(10);
		expect(fetched).toContain("/9.DOC");
		expect(fetched).toContain("/10.docx");
		expect(s.sendAnalysis).toHaveBeenCalledTimes(1); // Ten attachments with identical bytes.
		expect(await (await s.request("/courses")).json()).toMatchObject({
			data: [{ candidateCount: 10, syncStatus: "succeeded" }],
		});
	});

	it("re-downloads a stable material ID, deduplicates unchanged content and replaces changed metadata", async () => {
		const s = simulation();
		const visible: Array<unknown> = [];
		s.sendAnalysis.mockImplementation(async ([{ body }]) => {
			visible.push(
				await env.DB.prepare(`
				SELECT a.status, m.id FROM document_analyses a JOIN materials m ON a.sha256 = m.sha256
				WHERE a.task_id = ? AND m.status = 'downloaded'
			`)
					.bind(body.taskId)
					.first(),
			);
		});
		for (const content of ["first", "first", "second"]) {
			s.school.download = () => new Response(content);
			await s.start();
			await s.drain();
			expect((await env.FILES.list()).objects).toHaveLength(content === "first" ? 1 : 2);
			expect(s.sendAnalysis).toHaveBeenCalledTimes(content === "first" ? 1 : 2);
			expect(
				new TextDecoder().decode(
					await (await s.request("/courses/1/materials/3/5/file")).arrayBuffer(),
				),
			).toBe(content);
		}
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM materials").first("n")).toBe(1);
		expect(visible).toEqual([
			{ status: "queued", id: 5 },
			{ status: "queued", id: 5 },
		]);
		expect(s.sendAnalysis.mock.calls[0][0]).toEqual([{ body: { taskId: expect.any(String) } }]);
	});

	it("retries analysis publication without downloading the file a second time", async () => {
		const s = simulation();
		s.sendAnalysis.mockRejectedValueOnce(new Error("sensitive"));
		await s.start();
		await s.deliver();
		const job = s.pending.shift()!;
		expect(await s.deliver(job)).toMatchObject([{ delaySeconds: 5 }]);
		const state = () => env.DB.prepare("SELECT status, error FROM document_analyses").first();
		expect(await state()).toEqual({ status: "failed", error: "QUEUE_SEND" });
		const original = await s.request("/courses/1/materials/3/5/file");
		expect(new TextDecoder().decode(await original.arrayBuffer())).toBe("content-/5.docx");
		expect(await s.deliver(job, 2)).toEqual([]);
		expect(s.sendAnalysis).toHaveBeenCalledTimes(2);
		expect(
			s.http.mock.calls.filter(([url]) => String(url).includes("s3.taiskeji.com")),
		).toHaveLength(1);
		expect(await state()).toEqual({ status: "queued", error: null });
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded" } });
	});

	it("keeps downloaded originals and scans the next attachment after analysis publication retries run out", async () => {
		const s = simulation();
		s.school.page = () => result([file(5), file(6)]);
		for (let i = 0; i < 4; i++) {
			s.sendAnalysis.mockRejectedValueOnce(new Error("sensitive"));
		}
		const id = await s.start();
		await s.deliver();
		const job = s.pending.shift()!;
		for (let attempt = 1; attempt <= 3; attempt++) {
			expect(await s.deliver(job, attempt)).toHaveLength(1);
		}
		expect(await s.deliver(job, 4)).toEqual([]);
		await s.drain();
		expect(s.sendAnalysis).toHaveBeenCalledTimes(5);
		expect(await (await s.request("/sync/" + id + "/errors")).json()).toMatchObject({
			data: [{ nodeId: 3, materialId: 5, code: "ANALYSIS_QUEUE_SEND" }],
		});
		expect(await (await s.request("/courses/1/materials")).json()).toMatchObject({
			data: [
				{ id: 5, status: "downloaded" },
				{ id: 6, status: "downloaded" },
			],
		});
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded" } });
	});

	it("does not request analysis when the sync task closes during download", async () => {
		const s = simulation();
		await s.start();
		await s.deliver();
		const job = s.pending.shift()!;
		s.school.download = async () => {
			await s.deliver(job, 1, true);
			return new Response("late");
		};
		expect(await s.deliver(job)).toEqual([]);
		expect(s.sendAnalysis).not.toHaveBeenCalled();
		expect(await env.DB.prepare("SELECT count(*) AS n FROM materials").first("n")).toBe(0);
	});

	it("persists the failing offset on a transient download and retries only the remaining files", async () => {
		const s = simulation();
		s.school.page = () => result([file(1), file(2)]);
		const downloads: Array<string> = [];
		s.school.download = (path) => {
			downloads.push(path);
			return new Response("body", { status: downloads.length === 2 ? 503 : 200 });
		};
		await s.start();
		await s.deliver();
		const job = s.pending.shift()!;
		expect(await s.deliver(job)).toMatchObject([{ delaySeconds: 5 }]);
		expect(await s.deliver(job, 2)).toEqual([]);
		expect(downloads).toEqual(["/1.docx", "/2.docx", "/2.docx"]);
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded" } });
		expect(
			await env.DB.prepare("SELECT retries FROM sync_tasks WHERE type='course'").first("retries"),
		).toBe(1);
	});

	it("renews an expired session once and resumes the same node", async () => {
		const s = simulation();
		s.school.courses = () => result(links(2));
		let pages = 0;
		s.school.page = () => {
			pages++;
			return s.run.mock.calls.length === 3
				? Response.json({ msg: "登录已失效" })
				: result([file(1)]);
		};
		await s.start();
		await s.drain();
		expect(s.run).toHaveBeenCalledTimes(4);
		expect(pages).toBe(3);
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded" } });
	});

	it("stops reading a closed course and continues with the next course", async () => {
		const s = simulation();
		s.school.courses = () => result(links(2));
		s.school.chapters = (id) =>
			result([
				{
					nodeList: [
						{ id, name: "第一节", tabFile: true },
						{ id: id + 10, name: "第二节", tabFile: true },
					],
				},
			]);
		const pages: Array<number> = [];
		s.school.page = (node) => {
			pages.push(node);
			return node === 1
				? Response.json({ status: false, msg: "课程已结束", result: {} })
				: result([]);
		};
		await s.start();
		await s.drain();
		expect(pages).toEqual([1, 2, 12]);
		expect(s.run).toHaveBeenCalledTimes(3);
		expect(await s.latest()).toMatchObject({
			data: { status: "succeeded", succeededCourses: 2, failedCourses: 0 },
		});
	});

	it.each([
		{ status: false, msg: "课程尚未开始" },
		{ status: true, msg: "课程已结束" },
	])("keeps unexpected material responses visible", async (body) => {
		const s = simulation();
		s.school.page = () => Response.json(body);
		const id = await s.start();
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { status: "failed", failedCourses: 1 } });
		expect(await (await s.request("/sync/" + id + "/errors")).json()).toMatchObject({
			data: [{ code: "INVALID_RESPONSE" }],
		});
	});

	it("stops further courses on the affected platform if AI quota is exhausted during session renewal", async () => {
		const s = simulation();
		s.school.courses = () => result(links(2));
		s.school.chapters = () => Response.json({ msg: "登录已失效" });
		await s.start();
		await s.deliver();
		s.run.mockRejectedValueOnce(new Error("3036: sensitive"));
		await s.drain();
		expect(s.run).toHaveBeenCalledTimes(4);
		expect(await s.latest()).toMatchObject({
			data: { status: "failed", error: "CAPTCHA_QUOTA", failedCourses: 2 },
		});
		expect(
			await env.DB.prepare("SELECT session FROM sync_runs WHERE id != 'manual'").first("session"),
		).toBeNull();
	});

	it("records ambiguous and failed attachments without preventing later downloads or other courses", async () => {
		const s = simulation();
		s.school.courses = () => result(links(2));
		s.school.chapters = (id) => result([{ nodeList: [{ id, name: "资料", tabFile: true }] }]);
		s.school.page = (id) => result(id === 1 ? [file(1, ""), file(2), file(3)] : []);
		s.school.download = (path) =>
			new Response("binary", { status: path === "/2.docx" ? 404 : 200 });
		const id = await s.start();
		await s.drain();
		expect(await s.latest()).toMatchObject({
			data: { status: "partial", processedCourses: 2, failedCourses: 1, succeededCourses: 1 },
		});
		expect(await (await s.request("/sync/" + id + "/errors")).json()).toMatchObject({
			data: [
				{ materialId: 1, code: "FILE_TYPE_UNKNOWN" },
				{ materialId: 2, code: "DOWNLOAD_REJECTED" },
				{ code: "MATERIAL_FAILURES" },
			],
		});
		expect(await (await s.request("/courses/1/materials")).json()).toMatchObject({
			data: [
				{ id: 2, status: "failed" },
				{ id: 3, status: "downloaded" },
			],
		});
	});

	it("closes a repeatedly unavailable course via DLQ and allows the next run", async () => {
		const s = simulation();
		s.school.chapters = () => new Response(null, { status: 503 });
		await s.start();
		await s.deliver();
		const job = s.pending.shift()!;
		for (let attempt = 1; attempt <= 4; attempt++) {
			expect(await s.deliver(job, attempt)).toHaveLength(1);
		}
		await s.deliver(job, 1, true);
		await s.deliver(job, 1, true);
		expect(await s.latest()).toMatchObject({
			data: { status: "failed", failedCourses: 1, processedCourses: 1 },
		});
		expect(await env.DB.prepare("SELECT code FROM sync_errors").first("code")).toBe("NETWORK");
		await s.start();
	});

	it("terminates failed authentication and failed initial publication without leaving a lock", async () => {
		const s = simulation();
		s.send.mockRejectedValueOnce(new Error("sensitive"));
		expect((await s.request("/sync", "POST")).status).toBe(500);
		expect(await s.latest()).toMatchObject({ data: { status: "failed", error: "QUEUE_SEND" } });
		s.school.login = () => Response.json({ msg: "账号或密码错误" });
		await s.start();
		await s.drain();
		expect(s.run).toHaveBeenCalledTimes(3);
		expect(await s.latest()).toMatchObject({ data: { status: "failed", error: "CREDENTIALS" } });
	});

	it("resumes publication without logging in again or losing work when the queue is unavailable", async () => {
		const s = simulation();
		s.sendBatch.mockRejectedValueOnce(new Error("transient"));
		await s.start();
		const discovery = s.pending.shift()!;
		expect(await s.deliver(discovery)).toHaveLength(1);
		expect(await s.deliver(discovery, 2)).toEqual([]);
		expect(s.run).toHaveBeenCalledTimes(3);
		expect(s.sendBatch.mock.calls[0]).toEqual(s.sendBatch.mock.calls[1]);
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded", totalCourses: 1 } });
	});

	it("rejects an incompatible redirect and reports a failed candidate", async () => {
		const s = simulation();
		s.school.download = () =>
			new Response(null, { status: 302, headers: { Location: "/other.pdf" } });
		await s.start();
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { status: "failed", failedCourses: 1 } });
		expect(await (await s.request("/courses/1/materials")).json()).toMatchObject({
			data: [{ status: "failed" }],
		});
		expect(s.sendAnalysis).not.toHaveBeenCalled();
	});

	it("allows one concurrent starter and releases a timed-out lock on the next start", async () => {
		const s = simulation();
		const responses = await Promise.all([s.request("/sync", "POST"), s.request("/sync", "POST")]);
		expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([202, 409]);
		await env.DB.prepare("UPDATE sync_runs SET touched_at = datetime('now', '-3 hours')").run();
		await s.start();
		await s.drain();
		expect(s.run).toHaveBeenCalledTimes(3);
		expect(
			await env.DB.prepare("SELECT error FROM sync_runs WHERE status = 'failed'").first("error"),
		).toBe("SYNC_TIMEOUT");
	});

	it("closes a stalled sync on GET /sync/latest and lets the next manual sync start", async () => {
		const s = simulation();
		const id = await s.start();
		await s.deliver();
		await env.DB.prepare("UPDATE sync_runs SET touched_at = datetime('now', '-121 minutes')").run();
		const latest = await s.latest();
		expect(latest).toMatchObject({
			data: {
				id,
				status: "failed",
				error: "SYNC_TIMEOUT",
				failedCourses: 1,
				finishedAt: expect.any(String),
			},
		});
		expect(
			await env.DB.prepare("SELECT session FROM sync_runs WHERE id != 'manual'").first("session"),
		).toBeNull();
		expect(
			await env.DB.prepare("SELECT status, error FROM sync_tasks WHERE type = 'course'").first(),
		).toEqual({
			status: "failed",
			error: "SYNC_TIMEOUT",
		});
		expect(await s.latest()).toEqual(latest);
		expect(await (await s.request(`/sync/${id}/errors`)).json()).toMatchObject({
			data: [{ code: "SYNC_TIMEOUT" }],
		});
		expect(s.send).toHaveBeenCalledTimes(1);
		await s.start();
	});

	it("keeps a long-running sync active when its last heartbeat is recent", async () => {
		const s = simulation();
		const id = await s.start();
		await env.DB.prepare(
			"UPDATE sync_runs SET started_at = datetime('now', '-3 hours'), touched_at = datetime('now', '-119 minutes')",
		).run();
		expect(await s.latest()).toMatchObject({ data: { id, status: "running" } });
		expect((await s.request("/sync", "POST")).status).toBe(409);
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { id, status: "succeeded" } });
	});

	it("does not let a racing discovery dead letter abort a published catalog", async () => {
		const s = simulation();
		await s.start();
		const stale = await loadTask(env.DB, s.pending[0].taskId, 0);
		await s.deliver();
		await finishTask(env.DB, stale!, "DEAD_LETTER");
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded", succeededCourses: 1 } });
	});

	it("handles empty catalogs and more than one queue batch", async () => {
		const s = simulation();
		s.school.courses = () => result([]);
		await s.start();
		await s.drain();
		expect(await s.latest()).toMatchObject({ data: { status: "succeeded", totalCourses: 0 } });
		s.school.courses = () => result(links(102));
		await s.start();
		await s.deliver();
		expect(s.sendBatch.mock.calls[0][0]).toHaveLength(100);
		await s.deliver(s.pending.pop());
		expect(s.sendBatch.mock.calls[1][0]).toHaveLength(2);
		expect(new Set(s.pending.map((job) => job.taskId)).size).toBe(102);
	});
});

describe("multi-platform catalogs", () => {
	it("uses remote IDs only at school and preserves all local IDs when the domain changes", async () => {
		const s = simulation();
		await env.DB.prepare(
			"INSERT INTO courses (id, name, source, last_run_id, submitted) VALUES (7, '手工课', 'manual', 'manual', 1)",
		).run();
		s.school.courses = () => result([{ id: 7, name: "在线" }]);
		s.school.otherCourses = (url) =>
			result([{ id: 7, name: url === s.addresses.labor ? "劳动" : "公益" }]);
		const chapters = vi.spyOn(s.school, "chapters");
		const discover = vi.spyOn(s.school, "discover");
		for (const labor of [s.addresses.labor, "https://new-labor.taiskeji.com"]) {
			s.addresses.labor = labor;
			await s.start();
			await s.drain();
			expect(await s.latest()).toMatchObject({
				data: { status: "succeeded", totalCourses: 3, succeededCourses: 3, platformErrors: [] },
			});
			expect(chapters.mock.calls).toEqual(Object.values(s.addresses).map((url) => [7, url]));
			chapters.mockClear();
			expect(await (await s.request("/courses")).json()).toMatchObject({
				data: [
					{ id: 7, name: "手工课", source: "manual", lastRunId: "manual" },
					{ id: 8, name: "在线", source: "online", candidateCount: 1 },
					{ id: 9, name: "劳动", source: "labor", candidateCount: 1 },
					{ id: 10, name: "公益", source: "publicWelfare", candidateCount: 1 },
				],
			});
		}
		expect(discover).toHaveBeenCalledTimes(2);
		expect(await env.DB.prepare("SELECT count(*) AS n FROM courses").first("n")).toBe(4);
		expect(
			await env.DB.prepare("SELECT submitted FROM courses WHERE id = 7").first("submitted"),
		).toBe(1);
		expect((await env.FILES.list()).objects).toHaveLength(3);
		expect(s.sendAnalysis).toHaveBeenCalledTimes(1);
	});

	it("advances only successful catalogs and reports each invalid or unavailable platform", async () => {
		const s = simulation();
		s.school.otherCourses = () => result(links(1));
		const previous = await s.start();
		await s.drain();

		s.addresses.labor = "http://invalid.example";
		s.school.otherCourses = () => Response.json({ status: false, result: { list: [] } });
		s.school.courses = () => result([{ id: 1, name: "已更新" }]);
		const next = await s.start();
		await s.drain();
		const platformErrors = [
			{ source: "labor", code: "INVALID_PLATFORM_URL" },
			{ source: "publicWelfare", code: "INVALID_RESPONSE" },
		];
		expect(await s.latest()).toMatchObject({
			data: { status: "partial", totalCourses: 1, succeededCourses: 1, platformErrors },
		});
		expect(await (await s.request("/sync/" + next + "/errors")).json()).toMatchObject({
			data: platformErrors,
		});
		expect(await (await s.request("/courses")).json()).toMatchObject({
			data: [
				{ name: "已更新", source: "online", lastRunId: next },
				{ source: "labor", lastRunId: previous, candidateCount: 1 },
				{ source: "publicWelfare", lastRunId: previous, candidateCount: 1 },
			],
		});
		expect((await s.request("/courses/2/materials/3/5/file")).status).toBe(200);
		expect(s.http.mock.calls.some(([input]) => String(input).includes("invalid.example"))).toBe(
			false,
		);

		s.school.discover = () => Response.json({ data: {} });
		await s.start();
		await s.drain();
		expect(await s.latest()).toMatchObject({
			data: {
				status: "failed",
				platformErrors: Object.keys(s.addresses).map((source) => ({
					source,
					code: "INVALID_PLATFORM_URL",
				})),
			},
		});
		expect(await (await s.request("/courses")).json()).toMatchObject({
			data: [{ lastRunId: next }, { lastRunId: previous }, { lastRunId: previous }],
		});
	});

	it("continues with the other platforms when one login fails", async () => {
		const s = simulation();
		const login = s.school.login;
		s.school.login = (origin) =>
			origin === s.addresses.online ? Response.json({ msg: "账号或密码错误" }) : login(origin);
		s.school.otherCourses = () => result(links(1));
		await s.start();
		await s.drain();
		expect(await s.latest()).toMatchObject({
			data: {
				status: "partial",
				succeededCourses: 2,
				platformErrors: [{ source: "online", code: "CREDENTIALS" }],
			},
		});
		expect(await (await s.request("/courses")).json()).toMatchObject({
			data: [
				{ source: "labor", candidateCount: 1 },
				{ source: "publicWelfare", candidateCount: 1 },
			],
		});
	});

	it("keeps prior files when a platform loses authentication or a download fails mid-sync", async () => {
		const s = simulation();
		s.school.otherCourses = () => result(links(1));
		await s.start();
		await s.drain();
		const chapters = s.school.chapters;
		s.school.chapters = (id, origin) =>
			origin === s.addresses.labor ? Response.json({ msg: "登录已失效" }) : chapters(id, origin);
		await s.start();
		await s.deliver();
		s.run.mockRejectedValueOnce(new Error("3036: private"));
		s.school.download = vi
			.fn(s.school.download)
			.mockResolvedValueOnce(new Response(null, { status: 404 }));
		await s.drain();
		expect(await s.latest()).toMatchObject({
			data: {
				status: "partial",
				failedCourses: 2,
				succeededCourses: 1,
				platformErrors: [
					{ source: "online", code: "MATERIAL_FAILURES" },
					{ source: "labor", code: "CAPTCHA_QUOTA" },
				],
			},
		});
		for (const id of [1, 2, 3]) {
			expect((await s.request(`/courses/${id}/materials/3/5/file`)).status).toBe(200);
		}
	});

	it("retries Microlink failure without sending credentials or replacing active data", async () => {
		const s = simulation();
		const previous = await s.start();
		await s.drain();
		s.school.discover = () => new Response("private", { status: 424 });
		await s.start();
		const job = s.pending.shift()!;
		for (let attempt = 1; attempt <= 4; attempt++) {
			expect(await s.deliver(job, attempt)).toHaveLength(1);
		}
		await s.deliver(job, 1, true);
		expect(await s.latest()).toMatchObject({
			data: { status: "failed", error: "PLATFORM_DISCOVERY" },
		});
		expect(s.run).toHaveBeenCalledTimes(3);
		expect(await (await s.request("/courses")).json()).toMatchObject({
			data: [{ lastRunId: previous }],
		});
	});
});
