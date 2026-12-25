import { fail } from '@sveltejs/kit';
import { env } from 'cloudflare:workers';
import type { Action } from './$types';

export type PaperRequirement = {
	titles: string[];
	requirements: string[];
	submissionLocation: string | null;
	submissionRecipient: string | null;
	submissionTime: string | null;
};

type Analysis = {
	courseId: number;
	nodeId: number;
	materialId: number;
	sha256: string;
	status: 'unanalyzed' | 'queued' | 'running' | 'succeeded' | 'failed';
	error: string | null;
	requirement: PaperRequirement | null;
};

type Result<T> = { ok: true; data: T } | { ok: false };
const base = 'https://requirement-analysis';

export function needsAnalysis(status: Analysis['status'] | 'unavailable') {
	return status === 'unanalyzed' || status === 'failed';
}

export async function loadAnalyses() {
	const response = await env.REQUIREMENT_ANALYSIS.fetch(`${base}/analyses`);
	const result = await response.json<Result<Analysis[]>>();
	if (!response.ok || !result.ok || !Array.isArray(result.data))
		throw new Error('分析结果加载失败');
	return new Map(
		result.data.map((row) => [`${row.courseId}:${row.nodeId}:${row.materialId}:${row.sha256}`, row])
	);
}

async function enqueue(path: string) {
	const response = await env.REQUIREMENT_ANALYSIS.fetch(base + path, { method: 'POST' });
	const result = await response.json<Result<{ queued: number; nextCursor?: string | null }>>();
	if (
		!response.ok ||
		!result.ok ||
		!Number.isSafeInteger(result.data.queued) ||
		result.data.queued < 0
	)
		throw new Error('提交分析失败');
	return result.data;
}

// Retry first so a fast failure from this backfill isn't immediately retried.
async function* enqueueAll() {
	for (const operation of ['retry', 'backfill']) {
		let after = '';
		while (true) {
			const page = await enqueue(`/analyses/${operation}${after ? '?after=' + after : ''}`);
			yield page.queued;
			if (page.nextCursor === null) break;
			if (!page.nextCursor || !/^[0-9a-f]{64}$/.test(page.nextCursor) || page.nextCursor <= after)
				throw new Error('无效的分析游标');
			after = page.nextCursor;
		}
	}
}

async function* enqueueCourse(courseId: number) {
	// The single-file endpoint replaces a task unconditionally. Only use current
	// downloaded attachments from the binding, never IDs or statuses from the browser.
	const analyses = await loadAnalyses();
	const seen = new Set<string>();
	for (const file of analyses.values()) {
		if (file.courseId !== courseId || seen.has(file.sha256) || !needsAnalysis(file.status))
			continue;
		seen.add(file.sha256);
		const path = `/courses/${courseId}/materials/${file.nodeId}/${file.materialId}/reanalyze`;
		yield (await enqueue(path)).queued;
	}
}

// Covers overlapping course and bulk submissions in this Web isolate only.
let submitting = false;

export const reanalyze = (async ({ request }) => {
	const form = await request.formData().catch(() => null);
	const targets = form?.getAll('target') ?? [];
	const target = targets[0];
	if (
		targets.length !== 1 ||
		typeof target !== 'string' ||
		(target !== 'all' && (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(Number(target))))
	)
		return fail(400, { target: 'all', queued: 0, error: '无效的课程范围。' });

	if (submitting)
		return fail(409, { target, queued: 0, error: '已有分析请求正在提交，请稍后刷新。' });

	submitting = true;
	let queued = 0;
	try {
		const jobs = target === 'all' ? enqueueAll() : enqueueCourse(Number(target));
		for await (const count of jobs) queued += count;
		return { target, queued, error: null };
	} catch {
		return fail(502, { target, queued, error: '提交未完成，请刷新查看状态后重试。' });
	} finally {
		submitting = false;
	}
}) satisfies Action;
