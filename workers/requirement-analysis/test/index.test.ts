import { Buffer } from "node:buffer";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import worker from "../src/index";
import { ANALYSIS_VERSION, schedule as publish } from "@auto-paper/analysis-schedule";
import { doc, docx } from "./fixtures/word";

const queue = "auto-paper-requirement-analysis";
const reanalyze = "/courses/1/materials/2/3/reanalyze";
const bulk = "/analyses/reanalyze";
const course = bulk + "?courseId=1";
const requirement = {
	titles: ["《社区治理——以东街为例》", "东街与西街的比较"],
	requirements: ["任选 1 题", "3,000–5,000 字，查重率≤15%。", "参考文献至少 8 篇。"],
	submissionLocation: "教务处",
	submissionRecipient: "李老师",
	submissionTime: "2026年12月31日 18:30 前",
};
const output = {
	choices: [{ message: { content: JSON.stringify({ requirement }) }, finish_reason: "stop" }],
};

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('run', 'succeeded', 1)",
		),
		env.DB.prepare("INSERT INTO courses (id, name, last_run_id) VALUES (1, '课程', 'run')"),
	]);
});

async function material(bytes = docx, id = 3, courseId = 1) {
	const hash = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
	const key = `requirements/${courseId}/2/${id}/${hash}.${bytes === doc ? "doc" : "docx"}`;
	await env.FILES.put(key, bytes);
	await env.DB.prepare(
		`INSERT OR REPLACE INTO materials (course_id, node_id, node_name, id, name, file_name, upload_path,
			extension, r2_key, sha256, status, last_run_id)
		 VALUES (?, 2, '资料', ?, '课件', '要求', 'private', ?, ?, ?, 'downloaded', 'run')`,
	)
		.bind(courseId, id, bytes === doc ? "doc" : "docx", key, hash)
		.run();
	return { key, hash };
}

async function assessment(kind: "exam" | "work", content: string) {
	const bytes = new TextEncoder().encode(content);
	const hash = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
	await env.DB.prepare(
		`INSERT INTO materials (course_id, node_id, node_name, id, name, kind, content, sha256, status, last_run_id)
		 VALUES (1, 2, '期末', 3, '论文', ?, ?, ?, 'downloaded', 'run')`,
	)
		.bind(kind, content, hash)
		.run();
	return hash;
}

async function materials(count: number) {
	await env.DB.prepare(`INSERT INTO materials (course_id, node_id, node_name, id, name, file_name, upload_path,
		extension, r2_key, sha256, status, last_run_id)
		SELECT 1, 2, '资料', value, '课件', '文件', 'private', 'doc', 'file', printf('%064x',value), 'downloaded', 'run'
		FROM json_each(?)`)
		.bind(JSON.stringify(Array.from({ length: count }, (_, i) => i + 1)))
		.run();
}

function simulation() {
	const pending: Array<{ taskId: string }> = [];
	const sendBatch = vi.fn(async (messages: Array<{ body: { taskId: string } }>) => {
		pending.push(...messages.map(({ body }) => body));
	});
	type ModelOutput = { choices: Array<object> } | { response: object };
	const run = vi.fn<() => Promise<ModelOutput>>(async () => output);
	const bindings = {
		...env,
		AI: Object.assign({}, env.AI, { run }),
		ANALYSIS_QUEUE: Object.assign({}, env.ANALYSIS_QUEUE, { sendBatch }),
	};
	const request = (path: string, method = "POST") =>
		worker.fetch(new Request("https://internal" + path, { method }), bindings);
	async function schedule(path = "/analyses/backfill") {
		const response = await request(path);
		expect(response.status).toBe(202);
		return (await response.json<{ data: { queued: number; nextCursor?: string | null } }>()).data;
	}
	async function list() {
		const response = await request("/analyses", "GET");
		expect(response.status).toBe(200);
		return (await response.json<{ data: Array<{ status: string; error: string | null }> }>()).data;
	}
	async function deliver(body: unknown = pending.shift(), attempts = 1, dlq = false) {
		const batch = createMessageBatch(queue + (dlq ? "-dlq" : ""), [
			{ id: crypto.randomUUID(), body, attempts, timestamp: new Date() },
		]);
		const retry = vi.spyOn(batch.messages[0], "retry");
		await worker.queue(batch, bindings);
		const { retryMessages } = await getQueueResult(batch, createExecutionContext());
		return retryMessages.map(() => retry.mock.calls[0][0]?.delaySeconds);
	}
	return { bindings, sendBatch, run, pending, request, schedule, list, deliver };
}

it("exposes the internal binding, validates IDs, cursors and methods, and skips missing files", async () => {
	const response = await exports.default.fetch("https://internal/analyses");
	expect(await response.json()).toEqual({ ok: true, data: [] });
	expect(response.headers.get("cache-control")).toBe("no-store");
	const s = simulation();
	expect((await s.request("/")).status).toBe(404);
	expect((await s.request("/analyses")).headers.get("Allow")).toBe("GET");
	expect((await s.request("/analyses/backfill", "GET")).status).toBe(405);
	expect((await s.request("/analyses/retry?after=bad")).status).toBe(400);
	expect((await s.request(reanalyze.replace("/1/", "/0/"))).status).toBe(400);
	expect((await s.request(reanalyze)).status).toBe(404);
	expect(s.pending).toHaveLength(0);
});

it("rejects invalid or ambiguous manual scopes and cursors without submitting all courses", async () => {
	await material();
	const s = simulation();
	const cursor = "a".repeat(64);
	expect((await s.request(bulk, "GET")).status).toBe(405);
	for (const query of [
		"courseId=",
		"courseId=0",
		"course=1",
		"courseId=01",
		"courseId=9007199254740992",
		"courseId=1&courseId=2",
		"after=bad",
		`after=${cursor}&after=${cursor}`,
	]) {
		expect((await s.request(`${bulk}?${query}`)).status).toBe(400);
	}
	expect(s.sendBatch).not.toHaveBeenCalled();
});

it("submits only missing, failed and explicitly negative results across concurrent manual requests", async () => {
	await materials(6);
	const existing = [
		["failed", null],
		["succeeded", JSON.stringify({ requirement: null })],
		["succeeded", JSON.stringify({ requirement })],
		["queued", null],
		["running", null],
	];
	await env.DB.batch(
		existing.map(([status, result], index) =>
			env.DB.prepare(`INSERT INTO document_analyses (sha256, version, task_id, status, result, updated_at)
				SELECT sha256, ?, ?, ?, ?, datetime('now', '-25 hours') FROM materials WHERE id = ?`).bind(
				ANALYSIS_VERSION,
				crypto.randomUUID(),
				status,
				result,
				index + 2,
			),
		),
	);
	const a = simulation();
	const b = simulation();
	const counts = await Promise.all([a.schedule(course), b.schedule(bulk)]);
	expect(counts.map(({ queued }) => queued).sort((x, y) => x - y)).toEqual([0, 3]);
	expect([...a.pending, ...b.pending]).toHaveLength(3);
	expect(await a.list()).toMatchObject([
		{ status: "queued" },
		{ status: "queued", error: null },
		{ status: "queued", requirement: null },
		{ status: "succeeded", requirement },
		{ status: "queued" },
		{ status: "running" },
	]);
});

it("scopes manual analysis to the selected course and shares tasks for identical contents", async () => {
	await env.DB.prepare(
		"INSERT INTO courses (id, name, last_run_id) VALUES (2, '其他课程', 'run')",
	).run();
	await material();
	await material(docx, 4);
	await material(docx, 3, 2);
	await material(doc, 4, 2);
	const s = simulation();
	expect(await s.schedule(bulk + "?courseId=3")).toEqual({ queued: 0, nextCursor: null });
	expect(await s.schedule(course)).toEqual({ queued: 1, nextCursor: null });
	expect(await s.list()).toMatchObject([
		{ courseId: 1, status: "queued" },
		{ courseId: 1, status: "queued" },
		{ courseId: 2, status: "queued" },
		{ courseId: 2, status: "unanalyzed" },
	]);
	expect((await s.schedule(bulk)).queued).toBe(1);
	expect(s.pending).toHaveLength(2);
});

it("protects an unpublished manual reservation from another Worker and course sync", async () => {
	const { hash } = await material();
	const first = simulation();
	const other = simulation();
	const counts: Array<number> = [];
	first.sendBatch.mockImplementationOnce(async ([message]) => {
		first.pending.push(message.body);
		const [all, sync] = await Promise.all([
			other.schedule(bulk),
			publish(other.bindings, { source: "sync", hashes: [hash] }),
		]);
		counts.push(all.queued, sync);
	});
	expect((await first.schedule(course)).queued).toBe(1);
	expect(counts).toEqual([0, 0]);
	expect(other.sendBatch).not.toHaveBeenCalled();
	expect(await env.DB.prepare("SELECT task_id AS taskId FROM document_analyses").first()).toEqual(
		first.pending[0],
	);
});

it("shares a single validated result across identical attachments and ignores duplicates and late DLQ", async () => {
	const { hash } = await material();
	await material(docx, 4);
	const s = simulation();
	expect(await s.list()).toMatchObject([{ status: "unanalyzed" }, { status: "unanalyzed" }]);
	const counts = await Promise.all([s.schedule(), s.schedule()]);
	expect(counts.map(({ queued }) => queued).sort((a, b) => a - b)).toEqual([0, 1]);
	expect(s.pending).toEqual([{ taskId: expect.any(String) }]);
	expect(await s.list()).toMatchObject([{ status: "queued" }, { status: "queued" }]);
	const task = s.pending.shift();
	const running: Array<unknown> = [];
	s.run.mockImplementationOnce(async () => {
		running.push(...(await s.list()));
		return output;
	});
	expect(await s.deliver(task)).toEqual([]);
	expect(running).toMatchObject([{ status: "running" }, { status: "running" }]);
	expect(await s.deliver(task, 2)).toEqual([]);
	expect(await s.deliver(task, 1, true)).toEqual([]);
	expect(s.run).toHaveBeenCalledTimes(1);
	expect(s.run).toHaveBeenCalledWith(
		"@cf/google/gemma-4-26b-a4b-it",
		expect.objectContaining({
			messages: [
				expect.any(Object),
				{ role: "user", content: expect.stringContaining("参考文献至少 8 篇。") },
			],
		}),
		expect.any(Object),
	);
	const rows = await s.list();
	expect(rows).toMatchObject(
		[3, 4].map((materialId) => ({
			courseId: 1,
			nodeId: 2,
			materialId,
			sha256: hash,
			status: "succeeded",
			attempts: 1,
			error: null,
			requirement,
		})),
	);
	expect(JSON.stringify(rows)).not.toMatch(/private|requirements\/|taskId/);
	expect((await s.schedule()).queued).toBe(0);
	expect((await s.schedule("/analyses/retry")).queued).toBe(0);
});

it("sends assessment text directly to AI and shares retries across identical prompts", async () => {
	const text = ["期末任务正文", ...requirement.titles, ...requirement.requirements].join("\n");
	const hash = await assessment("exam", text);
	await assessment("work", text);
	const s = simulation();
	expect(await publish(s.bindings, { source: "sync", hashes: [hash] })).toBe(1);
	expect(s.pending).toEqual([{ taskId: expect.any(String) }]);
	s.run.mockRejectedValueOnce(new Error("3036: quota"));
	expect(await s.deliver()).toEqual([]);
	expect((await s.schedule("/analyses/retry")).queued).toBe(1);
	s.run.mockResolvedValueOnce({ response: { requirement: null } });
	expect(await s.deliver()).toEqual([]);
	expect((await s.schedule(course)).queued).toBe(1);
	expect(await s.deliver()).toEqual([]);
	expect(s.run).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ messages: [expect.any(Object), { role: "user", content: text }] }),
		expect.any(Object),
	);
	const rows = await s.list();
	expect(rows).toMatchObject([
		{ kind: "exam", status: "succeeded", requirement },
		{ kind: "work", status: "succeeded", requirement },
	]);
	expect(JSON.stringify(rows)).not.toContain("期末任务正文");
});

it("disambiguates manual requests and verifies assessment content before analysis", async () => {
	await material();
	await assessment("work", "期末论文");
	const s = simulation();
	expect((await s.request(reanalyze + "?kind=unknown")).status).toBe(400);
	expect((await s.request(reanalyze + "?kind=work&kind=exam")).status).toBe(400);
	expect((await s.request(reanalyze + "?kind=exam")).status).toBe(404);
	expect((await s.schedule(reanalyze + "?kind=work")).queued).toBe(1);
	await env.DB.prepare("UPDATE materials SET content = 'changed' WHERE kind = 'work'").run();
	expect(await s.deliver()).toEqual([]);
	expect(s.run).not.toHaveBeenCalled();
	expect((await s.schedule(reanalyze)).queued).toBe(1);
	expect(await s.list()).toMatchObject([
		{ kind: "material", status: "queued" },
		{ kind: "work", status: "failed", error: "HASH_MISMATCH" },
	]);
});

it("prevents a running job and its dead letter from overwriting a manual replacement", async () => {
	await material(doc);
	const s = simulation();
	await s.schedule();
	const old = s.pending.shift();
	s.run.mockImplementationOnce(async () => {
		await s.schedule(reanalyze);
		return output;
	});
	expect(await s.deliver(old)).toEqual([]);
	expect(s.pending).toHaveLength(1);
	expect(s.pending[0]).not.toEqual(old);
	await s.deliver(old, 1, true);
	expect(await s.list()).toMatchObject([{ status: "queued", requirement: null }]);
	s.run.mockResolvedValueOnce({ response: { requirement: null } });
	expect(await s.deliver()).toEqual([]);
	await s.deliver(old, 2);
	expect(await s.list()).toMatchObject([{ status: "succeeded", requirement: null, error: null }]);
	expect((await s.schedule()).queued).toBe(0);
	expect((await s.schedule(reanalyze)).queued).toBe(1);
});

it("drops obsolete hashes and never attaches a previous version or catalog to the new file", async () => {
	await material(doc);
	const s = simulation();
	await s.schedule();
	const { hash } = await material();
	await env.DB.prepare(`INSERT INTO document_analyses (version, task_id, sha256, status, result)
		VALUES (?, ?, ?, 'succeeded', ?)`)
		.bind(ANALYSIS_VERSION - 1, crypto.randomUUID(), hash, JSON.stringify({ requirement }))
		.run();
	expect(await s.deliver()).toEqual([]);
	expect(s.run).not.toHaveBeenCalled();
	expect(await s.list()).toMatchObject([{ sha256: hash, status: "unanalyzed", requirement: null }]);
	expect((await s.schedule()).queued).toBe(1);
	await material(doc, 4);
	await env.DB.prepare("UPDATE materials SET status = 'failed'").run();
	expect(await s.list()).toEqual([]);
	expect((await s.schedule(course)).queued).toBe(0);
	expect((await s.request(reanalyze)).status).toBe(404);
	expect((await s.schedule(bulk)).queued).toBe(0);
	await env.DB.prepare("UPDATE materials SET status = 'downloaded'").run();
	await env.DB.prepare(
		"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('new', 'running', 1)",
	).run();
	expect(await s.list()).toEqual([]);
	expect((await s.schedule()).queued).toBe(0);
	expect((await s.schedule(bulk)).queued).toBe(0);
	expect(await s.deliver()).toEqual([]);
	expect(s.run).not.toHaveBeenCalled();
});

it("records parsing and integrity failures without sending invalid data to AI", async () => {
	await material(new TextEncoder().encode("not a document").buffer);
	const s = simulation();
	await s.schedule();
	expect(await s.deliver()).toEqual([]);
	expect(await s.list()).toMatchObject([{ status: "failed", error: "PARSE_FAILED" }]);
	const { key } = await material();
	await env.FILES.put(key, doc);
	await s.schedule();
	expect(await s.deliver()).toEqual([]);
	expect(await s.list()).toMatchObject([{ status: "failed", error: "HASH_MISMATCH" }]);
	expect(s.run).not.toHaveBeenCalled();
});

it("retries a missing object and temporary model overload, then clears errors", async () => {
	const { key } = await material();
	await env.FILES.delete(key);
	const s = simulation();
	await s.schedule();
	const task = s.pending.shift();
	expect(await s.deliver(task)).toEqual([15]);
	expect(await s.list()).toMatchObject([{ status: "queued", error: "FILE_NOT_FOUND" }]);
	await env.FILES.put(key, docx);
	s.run.mockRejectedValueOnce(new Error("3040: private"));
	expect(await s.deliver(task, 2)).toEqual([30]);
	expect(await s.list()).toMatchObject([{ status: "queued", error: "AI_BUSY" }]);
	expect(await s.deliver(task, 3)).toEqual([]);
	expect(await s.list()).toMatchObject([
		{ status: "succeeded", attempts: 3, error: null, requirement },
	]);
});

it("keeps invalid model output retryable until dead-letter delivery and permits explicit retry", async () => {
	await material();
	const s = simulation();
	await s.schedule();
	const task = s.pending.shift();
	s.run.mockResolvedValue({ choices: [{ message: { content: "private broken JSON" } }] });
	for (let attempt = 1; attempt <= 4; attempt++) {
		expect(await s.deliver(task, attempt)).toHaveLength(1);
	}
	expect(await s.deliver(task, 1, true)).toEqual([]);
	expect(await s.list()).toMatchObject([
		{ status: "failed", error: "AI_RESPONSE", attempts: 4, requirement: null },
	]);
	expect((await s.schedule()).queued).toBe(0);
	expect((await s.schedule("/analyses/retry")).queued).toBe(1);
	s.run.mockResolvedValueOnce(output);
	expect(await s.deliver()).toEqual([]);
	expect(await s.list()).toMatchObject([{ status: "succeeded", attempts: 1, requirement }]);
});

it("marks quota exhaustion as terminal without leaking the model error or consuming retries", async () => {
	await material();
	const s = simulation();
	await s.schedule();
	s.run.mockRejectedValueOnce(Object.assign(new Error("private"), { internalCode: 3036 }));
	expect(await s.deliver()).toEqual([]);
	expect(await s.list()).toMatchObject([
		{ status: "failed", error: "AI_QUOTA", requirement: null },
	]);
	expect((await s.schedule("/analyses/retry")).queued).toBe(1);
});

it("recovers publication failures and abandoned jobs, and handles malformed messages", async () => {
	await material();
	const s = simulation();
	s.sendBatch.mockRejectedValueOnce(new Error("private"));
	const response = await s.request("/analyses/backfill");
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ ok: false, error: { code: "QUEUE_SEND" } });
	expect(await s.list()).toMatchObject([{ status: "failed", error: "QUEUE_SEND" }]);
	expect((await s.schedule()).queued).toBe(1);
	await env.DB.prepare(
		"UPDATE document_analyses SET updated_at = datetime('now', '-25 hours')",
	).run();
	expect((await s.schedule()).queued).toBe(1);
	expect(await s.deliver()).toEqual([]);
	expect(await s.deliver({ taskId: "invalid" })).toEqual([]);
	expect(await s.deliver(s.pending.shift(), 1, true)).toEqual([]);
	expect(await s.list()).toMatchObject([{ status: "failed", error: "DEAD_LETTER" }]);
	expect(s.run).not.toHaveBeenCalled();
});

it.each(["/analyses/backfill", bulk, course])(
	"paginates %s by distinct hash within the queue batch limit",
	async (path) => {
		await materials(101);
		const s = simulation();
		const first = await s.schedule(path);
		expect(first.queued).toBe(100);
		expect(first.nextCursor).toBe("64".padStart(64, "0"));
		expect(
			await s.schedule(`${path}${path.includes("?") ? "&" : "?"}after=${first.nextCursor}`),
		).toEqual({
			queued: 1,
			nextCursor: null,
		});
		expect(s.pending).toHaveLength(101);
	},
);

it("resumes a producer interrupted between its D1 reservation and Queue send", async () => {
	const { hash } = await material();
	const abandoned = { taskId: crypto.randomUUID() };
	await env.DB.prepare(`INSERT INTO document_analyses (sha256, version, task_id, status, updated_at)
		VALUES (?, ?, ?, 'queued', datetime('now', '-2 minutes'))`)
		.bind(hash, ANALYSIS_VERSION, abandoned.taskId)
		.run();
	const s = simulation();
	expect((await s.schedule()).queued).toBe(1);
	expect((await s.schedule()).queued).toBe(0);
	expect(await s.deliver(abandoned)).toEqual([]);
	expect(s.run).not.toHaveBeenCalled();
	expect(await s.deliver()).toEqual([]);
	expect(await s.list()).toMatchObject([{ status: "succeeded" }]);
});

it("manually replaces only the hash of the material currently at the requested IDs", async () => {
	await material();
	await material(docx, 4);
	const s = simulation();
	await s.schedule();
	await s.deliver();
	await material(doc);
	expect((await s.schedule(reanalyze)).queued).toBe(1);
	expect(await s.list()).toMatchObject([
		{ materialId: 3, status: "queued", requirement: null },
		{ materialId: 4, status: "succeeded", requirement },
	]);
});

it("rechecks the course and the selected task ID when a page becomes stale", async () => {
	const { hash } = await material();
	const s = simulation();
	const stale = {
		source: "reanalyze" as const,
		courseId: 1,
		files: [{ sha256: hash, previousTaskId: null }],
	};
	await env.DB.prepare(
		"INSERT INTO courses (id, name, last_run_id) VALUES (2, '其他课程', 'run')",
	).run();
	await material(docx, 3, 2);
	await env.DB.prepare("DELETE FROM materials WHERE course_id = 1").run();
	expect(await publish(s.bindings, stale)).toBe(0);
	await material();
	await s.schedule(course);
	s.run.mockResolvedValueOnce({ response: { requirement: null } });
	await s.deliver();
	// A faster caller already submitted the same file and got another negative result.
	expect(await publish(s.bindings, stale)).toBe(0);
	expect(s.sendBatch).toHaveBeenCalledTimes(1);
	expect((await s.schedule(course)).queued).toBe(1);
});

it("isolates invalid stored results without treating missing fields as explicit negatives", async () => {
	using log = vi.spyOn(console, "error").mockImplementation(() => {});
	await materials(3);
	await env.DB.batch(
		[{ requirement }, { unrelated: "private" }, { requirement: null, legacy: "private" }].map(
			(result, index) =>
				env.DB.prepare(`INSERT INTO document_analyses (sha256, version, task_id, status, result)
					SELECT sha256, ?, ?, 'succeeded', ? FROM materials WHERE id = ?`).bind(
					ANALYSIS_VERSION,
					crypto.randomUUID(),
					JSON.stringify(result),
					index + 1,
				),
		),
	);
	const s = simulation();
	const rows = await s.list();
	expect(rows).toMatchObject([
		{ status: "succeeded", requirement },
		{ status: "unavailable", error: "INVALID_RESULT", requirement: null },
		{ status: "unavailable", error: "INVALID_RESULT", requirement: null },
	]);
	expect(log).toHaveBeenCalledWith("Invalid analysis result", {
		courseId: 1,
		nodeId: 2,
		materialId: 2,
	});
	expect(JSON.stringify([rows, log.mock.calls])).not.toContain("private");
	expect((await s.schedule(bulk)).queued).toBe(0);
});

it("identifies the missing D1 migration on both reads and submissions without returning SQL", async () => {
	using log = vi.spyOn(console, "error").mockImplementation(() => {});
	await env.DB.prepare("DROP TABLE document_analyses").run();
	const s = simulation();
	for (const response of [await s.request("/analyses", "GET"), await s.request(course)]) {
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			ok: false,
			error: { code: "ANALYSIS_SCHEMA_MISSING" },
		});
	}
	expect(log).toHaveBeenCalledWith(
		"Analysis request failed",
		expect.objectContaining({
			method: "GET",
			pathname: "/analyses",
			code: "ANALYSIS_SCHEMA_MISSING",
			migration: "0002_requirement_analysis.sql",
		}),
	);
	expect(s.sendBatch).not.toHaveBeenCalled();
});

it("finishes analysis for manual and retained platform files after another platform syncs", async () => {
	await env.DB.prepare(
		"INSERT INTO courses (id, name, source, last_run_id) VALUES (2, '手动课', 'manual', 'manual')",
	).run();
	await material(docx);
	await material(doc, 3, 2);
	await env.DB.prepare("UPDATE materials SET last_run_id = 'manual' WHERE course_id = 2").run();
	const s = simulation();
	expect((await s.schedule()).queued).toBe(2);
	await env.DB.prepare(
		`INSERT INTO sync_runs (id, status, catalog_ready, catalog_sources) VALUES ('later', 'partial', 1, '["labor"]')`,
	).run();
	expect(await s.deliver()).toEqual([]);
	expect(await s.deliver()).toEqual([]);
	expect(await s.list()).toMatchObject([
		{ courseId: 1, status: "succeeded", requirement },
		{ courseId: 2, status: "succeeded", requirement },
	]);
});
