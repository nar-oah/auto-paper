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

export async function generatePdf(course: Course) {
	if (!course.paper) throw new Error('请先上传论文。');
	await mutation(resolve('/courses/[id]/generate', { id: String(course.id) }), {
		method: 'POST',
		headers: { 'X-Confirm-Paper': course.paper.version }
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

async function saveFile(response: Response, filename: string) {
	const link = document.createElement('a');
	link.download = filename;
	link.href = URL.createObjectURL(await response.blob());
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export async function downloadPdf(course: Course) {
	if (!course.paper) throw new Error('请先上传论文。');
	const response = await fetch(resolve('/courses/[id]/pdf', { id: String(course.id) }), {
		headers: { 'X-Confirm-Paper': course.paper.version }
	}).catch(() => null);
	if (!response) throw new Error('下载失败，请检查网络后重试。');
	if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/pdf') {
		const result = await response.json<{ error?: { message?: string } }>().catch(() => null);
		throw new Error(result?.error?.message ?? '无法下载 PDF，请刷新后重试。');
	}
	await saveFile(response, `paper-${course.id}.pdf`);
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
	await saveFile(response, course ? `paper-${course.id}.zip` : 'requirements.zip');
	return skipped;
}
