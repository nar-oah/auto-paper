import { currentCatalog } from "@auto-paper/analysis-schedule/current";
import { pdfKey } from "@auto-paper/paper-source";
import { z } from "zod";
import { archive } from "./archive";
import { failure, success } from "./http";
import { readUpload, UploadError } from "./validation";

type Paper = {
	title: string;
	version: string;
	fileName: string;
	markdownKey: string;
	assets: string;
};
type Course = { runId: string; submitted: number } & (Paper | { version: null });
const assetMap = z.record(z.string(), z.object({ key: z.string() }));

function findCourse(db: D1Database, courseId: number) {
	return db
		.prepare(`SELECT c.last_run_id AS runId, c.submitted, p.version, p.title, p.file_name AS fileName,
			p.markdown_key AS markdownKey, p.assets
		FROM courses c LEFT JOIN papers p ON p.course_id = c.id
		WHERE c.id = ? AND c.last_run_id = ${currentCatalog}`)
		.bind(courseId)
		.first<Course>();
}

function files(paper: Paper) {
	const images = assetMap.parse(JSON.parse(paper.assets));
	return [
		[paper.fileName, paper.markdownKey],
		...Object.entries(images).map(([path, { key }]) => [path, key]),
	];
}

function retiredKeys(courseId: number, paper: Paper) {
	return [...files(paper).map(([, key]) => key), pdfKey(courseId, paper.version)];
}

async function remove(bucket: R2Bucket, keys: Array<string>) {
	// Retrying an exact, retired set of keys is safe even after a concurrent upload.
	try {
		await bucket.delete(keys);
	} catch {
		try {
			await bucket.delete(keys);
		} catch {
			console.warn("Paper cleanup failed", { prefix: keys[0].split("/").slice(0, 3).join("/") });
		}
	}
}

async function write(bucket: R2Bucket, key: string, bytes: ArrayBuffer, contentType: string) {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const stored = await bucket.put(key, bytes, { sha256: digest, httpMetadata: { contentType } });
	if (!stored) {
		throw new Error("R2_WRITE");
	}
	const sha256 = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return { key, sha256 };
}

function conflict() {
	return failure(409, "PAPER_CONFLICT", "课程或论文版本已变化，请刷新后重新确认。");
}

export async function uploadPaper(request: Request, env: Env, courseId: number) {
	const course = await findCourse(env.DB, courseId);
	if (!course) {
		return failure(404, "COURSE_NOT_FOUND", "当前课程不存在。");
	}
	const confirmation = request.headers.get("X-Confirm-Paper");
	if (confirmation === null && (course.submitted || course.version)) {
		return failure(409, "CONFIRM_REQUIRED", "课程已提交或已有论文，请单独确认后重新上传。");
	}
	if (confirmation !== null && confirmation !== (course.version ?? "none")) {
		return conflict();
	}

	let upload;
	try {
		upload = await readUpload(request);
	} catch (error) {
		if (error instanceof UploadError) {
			return failure(error.status, error.code, error.message);
		}
		throw error;
	}
	const { fileName, title, assets, markdown } = upload;
	const version = crypto.randomUUID();
	const prefix = `papers/${courseId}/${version}/`;
	const keys = [fileName, ...assets.map(({ path }) => path)].map((path) => prefix + path);
	const images: Record<string, { key: string; sha256: string }> = {};
	let source;
	try {
		source = await write(env.FILES, prefix + fileName, markdown, "text/markdown; charset=utf-8");
		for (const { path, bytes, contentType } of assets) {
			images[path] = await write(env.FILES, prefix + path, bytes, contentType);
		}
	} catch {
		await remove(env.FILES, keys);
		return failure(503, "R2_WRITE", "保存论文文件失败，请稍后重试。");
	}

	// Publish only if both the confirmed version and the course snapshot still match.
	let saved;
	try {
		saved =
			await env.DB.prepare(`INSERT INTO papers (course_id, title, file_name, markdown_key, assets, version, sha256)
			SELECT c.id, ?, ?, ?, ?, ?, ? FROM courses c LEFT JOIN papers p ON p.course_id = c.id
			WHERE c.id = ? AND c.last_run_id = ${currentCatalog} AND c.last_run_id = ? AND c.submitted = ? AND p.version IS ?
			ON CONFLICT(course_id) DO UPDATE SET title = excluded.title, file_name = excluded.file_name,
				markdown_key = excluded.markdown_key, assets = excluded.assets, version = excluded.version,
				sha256 = excluded.sha256, uploaded_at = excluded.uploaded_at
			RETURNING uploaded_at AS uploadedAt`)
				.bind(
					title,
					fileName,
					source.key,
					JSON.stringify(images),
					version,
					source.sha256,
					courseId,
					course.runId,
					course.submitted,
					course.version,
				)
				.first<{ uploadedAt: string }>();
	} catch {
		// A lost D1 response need not mean a rollback. Never delete a possibly active version.
		const current = await env.DB.prepare(
			"SELECT version, uploaded_at AS uploadedAt FROM papers WHERE course_id = ?",
		)
			.bind(courseId)
			.first<{ version: string; uploadedAt: string }>();
		if (current?.version !== version) {
			await remove(env.FILES, keys);
			return failure(503, "PAPER_WRITE", "保存论文记录失败，请刷新后重试。");
		}
		saved = current;
	}
	if (!saved) {
		await remove(env.FILES, keys);
		return conflict();
	}
	if (course.version !== null) {
		await remove(
			env.FILES,
			retiredKeys(courseId, course),
		);
	}
	return success({ courseId, title, fileName, version, uploadedAt: saved.uploadedAt, pdfReady: false });
}

export async function deletePaper(request: Request, env: Env, courseId: number) {
	const course = await findCourse(env.DB, courseId);
	if (!course?.version) {
		return failure(404, "PAPER_NOT_FOUND", "当前课程没有可删除的论文。");
	}
	if (request.headers.get("X-Confirm-Paper") !== course.version) {
		return conflict();
	}
	const deleted = await env.DB.prepare(`DELETE FROM papers WHERE course_id = ? AND version = ?
		AND EXISTS (SELECT 1 FROM courses WHERE id = papers.course_id AND last_run_id = ${currentCatalog})`)
		.bind(courseId, course.version)
		.run();
	if (!deleted.meta.changes) {
		return conflict();
	}
	await remove(
		env.FILES,
		retiredKeys(courseId, course),
	);
	return success({ courseId });
}

export async function downloadPaper(env: Env, courseId: number) {
	const course = await findCourse(env.DB, courseId);
	if (!course?.version) {
		return failure(404, "PAPER_NOT_FOUND", "当前课程没有可下载的论文。");
	}
	const entries: Record<string, Uint8Array> = {};
	for (const [path, key] of files(course)) {
		const object = await env.FILES.get(key);
		if (!object) {
			return failure(404, "FILE_NOT_FOUND", "论文源文件缺失，请刷新后重试。");
		}
		entries[path] = new Uint8Array(await object.arrayBuffer());
	}
	const { title, fileName, version } = course;
	return archive(entries, [{ courseId, fileName, title, version }], `paper-${courseId}.zip`);
}
