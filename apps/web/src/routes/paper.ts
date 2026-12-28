import { resolve } from '$app/paths';
import type { PageData } from './$types';

export type Course = NonNullable<PageData['courses']>[number];
export type PaperAction = 'upload' | 'download' | 'delete' | 'submission' | 'generate' | 'pdf';
export type UploadResult = { fileName: string; error?: string };

function paperPath(id: number) {
	return resolve('/courses/[id]/paper', { id: String(id) });
}

const retry = '无法确认操作结果，请刷新核对状态后重试。';

async function mutation(path: string, init: RequestInit) {
	const response = await fetch(path, init).catch(() => null);
	const result = await response
		?.json<{ ok: boolean; error?: { message?: string } }>()
		.catch(() => null);
	if (!response?.ok || !result?.ok) throw new Error(result?.error?.message ?? retry);
}

export function toggleSubmission(course: Course) {
	return mutation(resolve('/courses/[id]/submission', { id: String(course.id) }), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ submitted: !course.submitted })
	});
}

function pdfHeaders(course: Course, batch: boolean) {
	if (!course.paper) throw new Error('请先上传论文。');
	const headers: Record<string, string> = { 'X-Confirm-Paper': course.paper.version };
	if (batch) headers['X-Paper-Batch'] = '1';
	return headers;
}

export async function generatePdf(course: Course, batch = false) {
	await mutation(resolve('/courses/[id]/generate', { id: String(course.id) }), {
		method: 'POST',
		headers: pdfHeaders(course, batch)
	});
}

export async function deletePaper(course: Course) {
	if (
		!course.paper ||
		!confirm(
			`确认删除「${course.name}」（课程 ID ${course.id}）的论文源文件、图片和已生成的 PDF？提交状态将保持不变。`
		)
	)
		return false;
	await mutation(paperPath(course.id), {
		method: 'DELETE',
		headers: { 'X-Confirm-Paper': course.paper.version }
	});
	return true;
}

export async function uploadPapers(
	files: File[],
	courses: Course[],
	target: Course | undefined,
	report: (result: UploadResult) => void
) {
	const { preparePapers } = await import('./paper-import');
	const papers = await preparePapers(files, courses, target?.id);
	let uploaded = false;
	for (const item of papers) {
		const { fileName } = item;
		if ('error' in item) {
			report(item);
			continue;
		}
		const headers = new Headers();
		if (target && (target.submitted || target.paper)) {
			const action = target.paper ? '替换论文源文件和图片，并移除旧版 PDF' : '上传论文源文件';
			const status = target.submitted ? '课程已提交，' : '';
			if (
				!confirm(
					`「${target.name}」（课程 ID ${target.id}）${status}确认用 ${fileName} ${action}？提交状态将保持不变。`
				)
			) {
				report({ fileName, error: '已取消上传。' });
				continue;
			}
			headers.set('X-Confirm-Paper', target.paper?.version ?? 'none');
		}
		try {
			await mutation(paperPath(item.courseId), { method: 'POST', headers, body: item.body });
			report({ fileName });
			uploaded = true;
		} catch (error) {
			report({ fileName, error: error instanceof Error ? error.message : retry });
		}
	}
	return uploaded;
}

function saveFile(blob: Blob, filename: string) {
	const link = document.createElement('a');
	link.download = filename;
	link.href = URL.createObjectURL(blob);
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function fetchPdf(course: Course, batch: boolean) {
	const response = await fetch(resolve('/courses/[id]/pdf', { id: String(course.id) }), {
		headers: pdfHeaders(course, batch)
	}).catch(() => null);
	if (!response) throw new Error('下载失败，请检查网络后重试。');
	if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/pdf') {
		const result = await response.json<{ error?: { message?: string } }>().catch(() => null);
		throw new Error(result?.error?.message ?? '无法下载 PDF，请刷新后重试。');
	}
	return response;
}

function pdfName(course: Course) {
	return `paper-${course.id}.pdf`;
}

export async function downloadPdf(course: Course) {
	const response = await fetchPdf(course, false);
	saveFile(await response.blob(), pdfName(course));
}

// Append each complete PDF without keeping all the input buffers and a second ZIP buffer in memory.
async function pdfArchive() {
	const { Zip, ZipPassThrough } = await import('fflate');
	const parts: Blob[] = [];
	const archive = new Zip((error, chunk) => {
		if (error) throw error;
		parts.push(new Blob([chunk]));
	});
	return {
		add(course: Course, bytes: ArrayBuffer) {
			const entry = new ZipPassThrough(pdfName(course));
			archive.add(entry);
			entry.push(new Uint8Array(bytes), true);
		},
		save() {
			archive.end();
			saveFile(new Blob(parts, { type: 'application/zip' }), 'papers.zip');
		}
	};
}

export async function batchPdfs(
	courses: Course[],
	action: 'generate' | 'pdf',
	report: (message: string, error?: string) => void
) {
	const generate = action === 'generate';
	const verb = generate ? '生成' : '下载';
	const targets = new Map<number, Course>();
	for (const course of courses) {
		if (course.paperReady && !course.submitted && course.paper?.pdfReady === !generate)
			targets.set(course.id, course);
	}
	if (!targets.size) {
		report(`未提交的课程中暂无可${verb}的 PDF。`);
		return false;
	}

	const archive = generate ? null : await pdfArchive();
	let completed = 0;
	let succeeded = 0;
	const progress = () =>
		`正在${verb} PDF（${completed}/${targets.size}），请保持页面打开。` +
		(generate && targets.size > 1 ? '每隔至少 20 秒提交一份。' : '');
	report(progress());
	for (const course of targets.values()) {
		let error;
		try {
			if (archive) {
				const response = await fetchPdf(course, true);
				archive.add(course, await response.arrayBuffer());
			} else {
				// Browser Run Free allows one browser launch every 20 seconds.
				if (completed) await new Promise((done) => setTimeout(done, 20_000));
				await generatePdf(course, true);
			}
			succeeded++;
		} catch (e) {
			error = `${course.name}（ID ${course.id}）：${e instanceof Error ? e.message : retry}`;
		}
		completed++;
		report(progress(), error);
	}
	if (succeeded) archive?.save();
	report(`批量${verb} PDF 完成，成功 ${succeeded} 份，失败或跳过 ${completed - succeeded} 份。`);
	return true;
}

export async function download(courses: Course[], course?: Course) {
	const path = course ? paperPath(course.id) : resolve('/requirements.zip');
	const response = await fetch(path).catch(() => null);
	if (!response) throw new Error('下载失败，请检查网络后重试。');
	const names = (header: string) =>
		response.headers
			.get(header)
			?.split(',')
			.map((id) => {
				const name = courses.find((item) => String(item.id) === id)?.name;
				if (!name) return `课程 ${id}`;
				return courses.filter((item) => item.name === name).length > 1
					? `${name}（ID ${id}）`
					: name;
			})
			.join('、');
	const incomplete = names('X-Skipped-Courses');
	const empty = names('X-Empty-Courses');
	const skipped = [
		incomplete && `同步或分析尚未完成，已跳过 ${incomplete}。请检查资料状态后重试。`,
		empty && `未发现有效的论文要求，已跳过 ${empty}。`
	]
		.filter(Boolean)
		.join(' ');
	if (!response.ok || !response.headers.get('Content-Type')?.startsWith('application/zip')) {
		const result = await response.json<{ error?: { message?: string } }>().catch(() => null);
		throw new Error((result?.error?.message ?? '暂时无法下载，请刷新后重试。') + skipped);
	}
	saveFile(await response.blob(), course ? `paper-${course.id}.zip` : 'requirements.zip');
	return skipped;
}
