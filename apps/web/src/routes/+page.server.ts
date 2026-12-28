import { fail } from '@sveltejs/kit';
import { loadPaperStates } from './paper.server';
import { env } from 'cloudflare:workers';
import type { Actions, PageServerLoad } from './$types';
import { loadAnalyses, needsAnalysis, reanalyze, type MaterialKind } from './analysis.server';

type Result<T> = { ok: true; data: T } | { ok: false; error: { code: string } };

async function sync() {
	try {
		const response = await env.COURSE_SYNC.fetch('https://course-sync/sync', { method: 'POST' });
		const result = await response.json<Result<{ id: string }>>();
		if (
			response.status === 202 &&
			result.ok === true &&
			typeof result.data?.id === 'string' &&
			result.data.id
		)
			return { syncMessage: '课程同步任务已提交。' };
		if (response.status === 409 && result.ok === false && result.error?.code === 'SYNC_IN_PROGRESS')
			return { syncMessage: '课程同步已在进行中。' };
	} catch {
		// The Worker may have accepted the request even if its response was lost.
	}
	return fail(502, { syncError: '无法确认课程同步是否已提交，请刷新查看状态后重试。' });
}

export const actions = { sync, reanalyze } satisfies Actions;

const sourceNames = {
	online: '在线课程',
	labor: '劳动课程',
	publicWelfare: '公益课程',
	manual: '手动添加'
} as const;

type SyncRun = {
	status: 'running' | 'succeeded' | 'partial' | 'failed';
	startedAt: string;
	finishedAt: string | null;
	error: string | null;
	platformErrors: { source: Exclude<keyof typeof sourceNames, 'manual'>; code: string }[];
};

type Course = {
	id: number;
	source: keyof typeof sourceNames;
	name: string;
	updatedAt: string;
	syncStatus: 'queued' | 'running' | 'succeeded' | 'failed' | null;
	candidateCount: number;
};

type Material = {
	sha256: string | null;
	id: number;
	nodeId: number;
	name: string;
	kind: MaterialKind;
	fileName: string | null;
	extension: 'doc' | 'docx' | null;
	content: string | null;
	status: 'downloaded' | 'failed';
};

async function get<T>(path: string) {
	const response = await env.COURSE_SYNC.fetch(`https://course-sync${path}`);
	const result = await response.json<Result<T>>();
	if (response.ok && result.ok && result.data != null) return result.data;
	if (
		path === '/sync/latest' &&
		response.status === 404 &&
		!result.ok &&
		result.error.code === 'RUN_NOT_FOUND'
	)
		return null;
	throw new Error('课程服务请求失败');
}

const formatter = new Intl.DateTimeFormat('zh-CN', {
	timeZone: 'Asia/Shanghai',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	hourCycle: 'h23'
});

function formatTime(timestamp: string) {
	// D1 CURRENT_TIMESTAMP is UTC without a time zone suffix.
	const date = new Date(timestamp.includes('T') ? timestamp : timestamp.replace(' ', 'T') + 'Z');
	return formatter.format(date);
}

async function latestSync() {
	const run = await get<SyncRun>('/sync/latest');
	if (!run) return { status: 'queued' as const, time: null };
	const issues = (run.platformErrors ?? []).map(({ source, code }) => {
		const platform = sourceNames[source] + '平台';
		if (code === 'INVALID_PLATFORM_URL') return `${platform}地址缺失或无效，已保留原有课程。`;
		if (code === 'CREDENTIALS' || code === 'LOGIN_UNKNOWN' || code.startsWith('CAPTCHA'))
			return `${platform}登录失败（${code}），请检查凭据或验证码服务。`;
		return `${platform}同步未完成（${code}），请稍后重新同步。`;
	});
	if (!issues.length && run.error) {
		issues.push(
			run.error === 'PLATFORM_DISCOVERY'
				? '无法通过 Microlink 获取学校公布的平台地址，已保留原有课程，请稍后重新同步。'
				: `课程同步未完成（${run.error}），请稍后重试。`
		);
	}
	return { status: run.status, time: formatTime(run.finishedAt ?? run.startedAt), issues };
}

type Analyses = Awaited<ReturnType<typeof loadAnalyses>>['byFile'];

async function materials(course: Course, analyses: Analyses) {
	if (course.candidateCount === 0) return [];
	const files = await get<Material[]>(`/courses/${course.id}/materials`);
	return (
		files?.map(({ id, nodeId, name, kind, fileName, extension, content, status, sha256 }) => {
			// The two Workers can observe different sync revisions during a refresh.
			const downloaded = status === 'downloaded';
			const result =
				downloaded && sha256
					? analyses?.get(`${course.id}:${nodeId}:${kind}:${id}:${sha256}`)
					: null;
			return {
				id,
				nodeId,
				name: name || fileName || `资料 ${id}`,
				kind,
				content,
				extension,
				downloaded,
				analysisStatus:
					analyses === null ? ('unavailable' as const) : (result?.status ?? 'unanalyzed'),
				invalidResult: result?.status === 'unavailable' && result.error === 'INVALID_RESULT',
				quotaExceeded: result?.status === 'failed' && result.error === 'AI_QUOTA',
				requirement: result?.status === 'succeeded' ? result.requirement : null
			};
		}) ?? null
	);
}

async function loadCourse(
	course: Course,
	analyses: Analyses,
	papers: Awaited<ReturnType<typeof loadPaperStates>>
) {
	const state = papers?.get(course.id);
	const files = await materials(course, analyses).catch(() => null);
	return {
		id: course.id,
		name: course.name,
		source: course.source,
		sourceName: sourceNames[course.source],
		paperReady: !!state,
		submitted: state?.submitted ?? false,
		submittedAt: state?.submittedAt ? formatTime(state.submittedAt) : null,
		paper: state?.paper ? { ...state.paper, uploadedAt: formatTime(state.paper.uploadedAt) } : null,
		updatedAt: formatTime(course.updatedAt),
		syncStatus: course.syncStatus ?? 'queued',
		candidateCount: course.candidateCount,
		materials: files,
		canAnalyze:
			files?.some(
				(file) => file.downloaded && needsAnalysis(file.analysisStatus, file.requirement)
			) ?? false,
		analyzing:
			files?.some(
				(file) => file.analysisStatus === 'queued' || file.analysisStatus === 'running'
			) ?? false,
		requirementCount: files?.filter((file) => file.requirement).length ?? 0
	};
}

async function loadCourses() {
	const [courses, { byFile, error }, papers] = await Promise.all([
		get<Course[]>('/courses'),
		loadAnalyses(),
		loadPaperStates().catch(() => null)
	]);
	if (!Array.isArray(courses)) return { courses: null, analysisError: error };

	// Keep the number of simultaneous binding requests bounded for large catalogs.
	const results = [];
	const batchSize = 6;
	for (let i = 0; i < courses.length; i += batchSize) {
		results.push(
			...(await Promise.all(
				courses.slice(i, i + batchSize).map((course) => loadCourse(course, byFile, papers))
			))
		);
	}
	return { courses: results, analysisError: error };
}

export const load = (async ({ setHeaders }) => {
	setHeaders({ 'Cache-Control': 'private, no-store' });
	const [catalog, latest] = await Promise.all([
		loadCourses().catch(() => ({ courses: null, analysisError: null })),
		latestSync().catch(() => null)
	]);
	return { ...catalog, latest };
}) satisfies PageServerLoad;
