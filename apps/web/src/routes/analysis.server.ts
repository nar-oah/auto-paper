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

export type MaterialKind = 'material' | 'exam' | 'work';

type Analysis = {
	kind: MaterialKind;
	courseId: number;
	nodeId: number;
	materialId: number;
	sha256: string;
	status: 'unanalyzed' | 'queued' | 'running' | 'succeeded' | 'failed' | 'unavailable';
	error: string | null;
	requirement: PaperRequirement | null;
};

type Result<T> = { ok: true; data: T } | { ok: false; error: { code: string } };
type Page = { queued: number; nextCursor: string | null };
const base = 'https://requirement-analysis/analyses';

export function needsAnalysis(status: Analysis['status'], requirement: PaperRequirement | null) {
	return (
		status === 'unanalyzed' ||
		status === 'failed' ||
		(status === 'succeeded' && requirement === null)
	);
}

class AnalysisError extends Error {
	constructor(
		code: string,
		readonly status?: number
	) {
		super(code);
	}
}

function report(error: unknown, target?: string, queued?: number) {
	// Do not log response bodies or JSON parse exceptions containing document text.
	const code = error instanceof AnalysisError ? error.message : 'FETCH_FAILED';
	console.error('REQUIREMENT_ANALYSIS request failed', {
		path: target ? '/analyses/reanalyze' : '/analyses',
		target,
		queued,
		status: error instanceof AnalysisError ? error.status : undefined,
		code,
		cause: error instanceof Error ? error.name : undefined
	});
	switch (code) {
		case 'ANALYSIS_SCHEMA_MISSING':
			return '论文分析数据表尚未初始化，请联系管理员完成数据库迁移。';
		case 'MISSING_BINDING':
			return '论文分析服务尚未配置，请联系管理员。';
		case 'QUEUE_SEND':
			return '任务入队失败，请刷新查看状态后重试。';
		case 'INVALID_CURSOR':
		case 'INVALID_RESPONSE':
		case 'INVALID_JSON':
			return '论文分析服务返回的数据格式异常，请刷新查看状态后重试。';
		default:
			return target ? '提交未完成，请刷新查看状态后重试。' : '分析结果加载失败，请稍后刷新重试。';
	}
}

async function requestAnalysis<T>(url: string, post = false) {
	const service = env.REQUIREMENT_ANALYSIS;
	if (!service) throw new AnalysisError('MISSING_BINDING');
	const response = post ? await service.fetch(url, { method: 'POST' }) : await service.fetch(url);
	const result = await response.json<Result<T>>().catch(() => null);
	if (response.ok && result?.ok === true) return result.data;
	const code = result?.ok === false ? result.error?.code : null;
	throw new AnalysisError(
		code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
			? code
			: result
				? 'INVALID_RESPONSE'
				: 'INVALID_JSON',
		response.status
	);
}

export async function loadAnalyses() {
	try {
		const rows = await requestAnalysis<Analysis[]>(base);
		if (!Array.isArray(rows)) throw new AnalysisError('INVALID_RESPONSE');
		const byFile = new Map(
			rows.map((row) => [
				`${row.courseId}:${row.nodeId}:${row.kind}:${row.materialId}:${row.sha256}`,
				row
			])
		);
		return { byFile, error: null };
	} catch (error) {
		return { byFile: null, error: report(error) };
	}
}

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

	const url = new URL(base + '/reanalyze');
	if (target !== 'all') url.searchParams.set('courseId', target);
	let queued = 0;
	try {
		while (true) {
			const page = await requestAnalysis<Page>(url.href, true);
			if (!Number.isSafeInteger(page?.queued) || page.queued < 0)
				throw new AnalysisError('INVALID_RESPONSE');
			queued += page.queued;
			const cursor = page.nextCursor;
			if (cursor === null) return { target, queued, error: null };
			if (
				typeof cursor !== 'string' ||
				!/^[0-9a-f]{64}$/.test(cursor) ||
				cursor <= (url.searchParams.get('after') ?? '')
			)
				throw new AnalysisError('INVALID_CURSOR');
			url.searchParams.set('after', cursor);
		}
	} catch (error) {
		return fail(502, { target, queued, error: report(error, target, queued) });
	}
}) satisfies Action;
