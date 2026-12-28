import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { doc, docx } from "../../requirement-analysis/test/fixtures/word";
import { handleRequest } from "../src/api";

const base = "https://course-sync";
const sendBatch = vi.fn(async (_items: Array<{ body: { taskId: string } }>) => {});
const bindings = { ...env, ANALYSIS_QUEUE: Object.assign({}, env.ANALYSIS_QUEUE, { sendBatch }) };

function form(name: string, fileName: string, bytes: ArrayBuffer | string) {
	const body = new FormData();
	body.set("name", name);
	body.set("file", new File([bytes], fileName));
	return body;
}

const add = (body: FormData) =>
	handleRequest(new Request(base + "/courses", { method: "POST", body }), bindings);
const get = (path: string) => handleRequest(new Request(base + path), bindings);

afterEach(() => {
	vi.restoreAllMocks();
	sendBatch.mockClear();
});

it.each([
	["要求.DOC", doc, "doc"],
	["要求.docx", docx, "docx"],
] as const)(
	"saves %s and schedules analysis without creating a sync run",
	async (fileName, bytes, extension) => {
		const response = await add(form("  管理学  ", fileName, bytes));
		expect(response.status).toBe(201);
		const { data } = await response.json<{ data: { id: number } }>();
		expect(data).toEqual({ id: expect.any(Number), source: "manual", analysisWarning: false });
		expect(Number.isSafeInteger(data.id) && data.id > 0).toBe(true);
		expect((await get("/sync/latest")).status).toBe(404);
		expect(await (await get("/courses")).json()).toMatchObject({
			ok: true,
			data: [
				{
					id: data.id,
					name: "管理学",
					source: "manual",
					syncStatus: "succeeded",
					candidateCount: 1,
				},
			],
		});
		const path = `/courses/${data.id}/materials`;
		expect(await (await get(path)).json()).toMatchObject({
			data: [
				{
					id: 1,
					nodeId: 1,
					kind: "material",
					status: "downloaded",
					extension,
					fileName,
					size: bytes.byteLength,
				},
			],
		});
		const download = await get(path + "/1/1/file");
		expect(download.status).toBe(200);
		expect(await download.arrayBuffer()).toEqual(bytes);
		const taskId = await env.DB.prepare(`SELECT a.task_id FROM document_analyses a
		JOIN materials m ON m.sha256 = a.sha256 WHERE m.course_id = ? AND a.status = 'queued'`)
			.bind(data.id)
			.first<string>("task_id");
		expect(taskId).toBeTruthy();
		expect(sendBatch).toHaveBeenCalledExactlyOnceWith([{ body: { taskId } }]);
	},
);

it("retries occupied IDs, keeps manual courses visible after sync and shares analysis by hash", async () => {
	const first = await add(form("课程一", "1.docx", docx));
	const { data } = await first.json<{ data: { id: number } }>();
	vi.spyOn(crypto, "getRandomValues").mockReturnValueOnce(new Uint32Array([data.id - 1]));
	const second = await add(form("课程二", "2.docx", docx));
	expect(second.status).toBe(201);
	const next = await second.json<{ data: { id: number } }>();
	expect(next.data.id).not.toBe(data.id);
	expect(sendBatch).toHaveBeenCalledTimes(1);
	await env.DB.prepare(
		"INSERT INTO sync_runs (id, status, catalog_ready) VALUES ('next', 'succeeded', 1)",
	).run();
	const courses = await (await get("/courses")).json<{ data: Array<{ name: string }> }>();
	expect(courses.data.map(({ name }) => name).sort()).toEqual(["课程一", "课程二"]);
	expect((await get(`/courses/${data.id}/materials/1/1/file`)).status).toBe(200);
});

it("keeps the uploaded course and signals a recoverable analysis failure", async () => {
	sendBatch.mockRejectedValueOnce(new Error("private"));
	const response = await add(form("管理学", "要求.doc", doc));
	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({ ok: true, data: { analysisWarning: true } });
	expect(await env.DB.prepare("SELECT status,error FROM document_analyses").first()).toEqual({
		status: "failed",
		error: "QUEUE_SEND",
	});
	expect(await (await get("/courses")).json()).toMatchObject({ data: [{ name: "管理学" }] });
});

it("rejects invalid forms, renamed documents and duplicate files before storing anything", async () => {
	const repeated = form("课程", "1.doc", doc);
	repeated.append("file", new File([docx], "2.docx"));
	for (const input of [
		new FormData(),
		repeated,
		form("  ", "要求.doc", doc),
		form("课程", "要求.pdf", doc),
		form("课程", "要求.doc", docx),
		form("课程", "要求.docx", ""),
		form("课程", "要求.docx", "PK\u0003\u0004unrelated"),
	]) {
		expect((await add(input)).status).toBe(400);
	}
	expect(await env.DB.prepare("SELECT id FROM courses").first()).toBeNull();
	expect((await env.FILES.list()).objects).toHaveLength(0);
	expect(sendBatch).not.toHaveBeenCalled();
});

it("bounds multipart streams without a content length", async () => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const chunk = new Uint8Array(1024 * 1024);
			for (let i = 0; i < 18; i++) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});
	const request = new Request(base + "/courses", {
		method: "POST",
		body,
		headers: { "Content-Type": "multipart/form-data; boundary=abc" },
	});
	expect((await handleRequest(request, bindings)).status).toBe(413);
	expect(sendBatch).not.toHaveBeenCalled();
});

it("does not publish a course if the original cannot be stored", async () => {
	const request = new Request(base + "/courses", {
		method: "POST",
		body: form("课程", "要求.docx", docx),
	});
	const FILES = Object.assign({}, env.FILES, {
		head: vi.fn().mockRejectedValue(new Error("private")),
	});
	const response = await handleRequest(request, { ...bindings, FILES });
	expect(response.ok).toBe(false);
	expect(await response.text()).not.toContain("private");
	expect(await env.DB.prepare("SELECT id FROM courses").first()).toBeNull();
	expect(sendBatch).not.toHaveBeenCalled();
});
