import { env } from 'cloudflare:workers';
import type { PageServerLoad } from './$types';

type Result<T> = { ok: true; data: T } | { ok: false; error: { code: string } };

type SyncRun = {
	status: 'running' | 'succeeded' | 'partial' | 'failed';
	startedAt: string;
	finishedAt: string | null;
};

type Course = {
	id: number;
	name: string;
	updatedAt: string;
	syncStatus: 'queued' | 'running' | 'succeeded' | 'failed' | null;
	candidateCount: number;
};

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

type Material = {
	sha256: string | null;
	id: number;
	nodeId: number;
	name: string;
	fileName: string;
	extension: 'doc' | 'docx';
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
	return { status: run.status, time: formatTime(run.finishedAt ?? run.startedAt) };
}

async function loadAnalyses() {
	const response = await env.REQUIREMENT_ANALYSIS.fetch('https://requirement-analysis/analyses');
	const result = await response.json<Result<Analysis[]>>();
	if (!response.ok || !result.ok || !Array.isArray(result.data)) return null;
	return new Map(
		result.data.map((row) => [`${row.courseId}:${row.nodeId}:${row.materialId}:${row.sha256}`, row])
	);
}

type Analyses = Awaited<ReturnType<typeof loadAnalyses>>;

async function materials(course: Course, analyses: Analyses) {
	if (course.candidateCount === 0) return [];
	const files = await get<Material[]>(`/courses/${course.id}/materials`);
	return (
		files?.map(({ id, nodeId, name, fileName, extension, status, sha256 }) => {
			// The two Workers can observe different sync revisions during a refresh.
			const downloaded = status === 'downloaded';
			const result =
				downloaded && sha256 ? analyses?.get(`${course.id}:${nodeId}:${id}:${sha256}`) : null;
			return {
				id,
				nodeId,
				name: name || fileName || `文档 ${id}`,
				extension,
				downloaded,
				analysisStatus:
					analyses === null ? ('unavailable' as const) : (result?.status ?? 'unanalyzed'),
				quotaExceeded: result?.status === 'failed' && result.error === 'AI_QUOTA',
				requirement: result?.status === 'succeeded' ? result.requirement : null
			};
		}) ?? null
	);
}

async function loadCourse(course: Course, analyses: Analyses) {
	const files = await materials(course, analyses).catch(() => null);
	return {
		id: course.id,
		name: course.name,
		updatedAt: formatTime(course.updatedAt),
		syncStatus: course.syncStatus ?? 'queued',
		candidateCount: course.candidateCount,
		materials: files,
		requirementCount: files?.filter((file) => file.requirement).length ?? 0
	};
}

async function loadCourses() {
	const [courses, analyses] = await Promise.all([
		get<Course[]>('/courses'),
		loadAnalyses().catch(() => null)
	]);
	if (!Array.isArray(courses)) return null;

	// Keep the number of simultaneous binding requests bounded for large catalogs.
	const results = [];
	const batchSize = 6;
	for (let i = 0; i < courses.length; i += batchSize) {
		results.push(
			...(await Promise.all(
				courses.slice(i, i + batchSize).map((course) => loadCourse(course, analyses))
			))
		);
	}
	return results;
}

export const load = (async ({ setHeaders }) => {
	setHeaders({ 'Cache-Control': 'private, no-store' });
	const [courses, latest] = await Promise.all([
		loadCourses().catch(() => null),
		latestSync().catch(() => null)
	]);
	return { courses, latest };
}) satisfies PageServerLoad;
