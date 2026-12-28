import { Buffer } from "node:buffer";
import { schedule } from "@auto-paper/analysis-schedule";
import { MAX_FILE_SIZE, saveDocument } from "./documents";

const headers = { "Cache-Control": "no-store" };

function invalid(code: string, message: string, status = 400) {
	return Response.json({ ok: false, error: { code, message } }, { status, headers });
}

const badForm = () => invalid("INVALID_FORM", "请填写课程名称并上传一份论文要求文档。");
const tooLarge = () => invalid("FILE_TOO_LARGE", "文档不能超过 16 MiB。", 413);
const badFile = () => invalid("INVALID_FILE", "请上传有效的 .doc 或 .docx 格式的 Word 文档。");

async function readForm(request: Request) {
	const type = request.headers.get("Content-Type") ?? "";
	if (!request.body || !/^multipart\/form-data\s*;/i.test(type)) {
		return badForm();
	}
	// A binding can forward a stream with no Content-Length. Allow room for form headers.
	const limit = MAX_FILE_SIZE + 1024 * 1024;
	if (Number(request.headers.get("Content-Length")) > limit) {
		return tooLarge();
	}
	let size = 0;
	const body = request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > limit) {
					throw new Error("FILE_TOO_LARGE");
				}
				controller.enqueue(chunk);
			},
		}),
	);
	const form = await new Response(body, { headers: { "Content-Type": type } })
		.formData()
		.catch(() => null);
	if (size > limit) {
		return tooLarge();
	}
	if (!form) {
		return badForm();
	}
	const name = form.get("name");
	const file = form.get("file");
	if (
		typeof name !== "string" ||
		!name.trim() ||
		!file ||
		typeof file === "string" ||
		Array.from(form.keys()).length !== 2
	) {
		return badForm();
	}
	if (file.size > MAX_FILE_SIZE) {
		return tooLarge();
	}
	const extension = /\.(docx?)$/i.exec(file.name)?.[1].toLowerCase();
	if (extension !== "doc" && extension !== "docx") {
		return badFile();
	}
	const bytes = Buffer.from(await file.arrayBuffer());
	// Reject renamed files without unpacking uploaded archives in the sync Worker.
	const valid =
		extension === "docx"
			? bytes.subarray(0, 4).equals(Buffer.from("504b0304", "hex")) &&
				bytes.includes("word/document.xml")
			: bytes.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex")) &&
				bytes.includes("WordDocument", 0, "utf16le");
	if (!valid) {
		return badFile();
	}
	return { name: name.trim(), fileName: file.name, extension, bytes } as const;
}

export async function addManualCourse(request: Request, env: Env): Promise<Response> {
	const upload = await readForm(request);
	if (!("fileName" in upload)) {
		return upload;
	}
	const { name, fileName, extension, bytes } = upload;
	for (let attempt = 0; attempt < 5; attempt++) {
		const id = crypto.getRandomValues(new Uint32Array(1))[0] + 1;
		if (await env.DB.prepare("SELECT id FROM courses WHERE id = ?").bind(id).first()) {
			continue;
		}
		const { key, sha256, size } = await saveDocument(env.FILES, id, 1, 1, extension, bytes);
		try {
			await env.DB.batch([
				env.DB.prepare(
					"INSERT INTO courses (id, name, source, last_run_id) VALUES (?, ?, 'manual', 'manual')",
				).bind(id, name),
				env.DB.prepare(`INSERT INTO materials (course_id, node_id, node_name, id, name, file_name,
					extension, r2_key, sha256, size, status, last_run_id)
					VALUES (?, 1, '论文要求', 1, ?, ?, ?, ?, ?, ?, 'downloaded', 'manual')`).bind(
					id,
					fileName,
					fileName,
					extension,
					key,
					sha256,
					size,
				),
			]);
		} catch (error) {
			// A concurrent insert can win the same ID after our initial check.
			if (error instanceof Error && /UNIQUE constraint failed: courses\.id\b/.test(error.message)) {
				continue;
			}
			throw error;
		}
		let analysisWarning = false;
		try {
			await schedule(env, { source: "sync", hashes: [sha256] });
		} catch {
			// The course already exists. Let the user retry analysis without uploading a duplicate.
			analysisWarning = true;
			console.warn("ANALYSIS_QUEUE_SEND", { courseId: id });
		}
		return Response.json(
			{ ok: true, data: { id, source: "manual", analysisWarning } },
			{ status: 201, headers },
		);
	}
	return invalid("COURSE_ID_CONFLICT", "无法分配课程编号，请重试。", 409);
}
