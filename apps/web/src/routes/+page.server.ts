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

type Material = {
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

async function materials(course: Course) {
	if (course.candidateCount === 0) return [];
	const files = await get<Material[]>(`/courses/${course.id}/materials`);
	return (
		files?.map(({ id, nodeId, name, fileName, extension, status }) => ({
			id,
			nodeId,
			name: name || fileName || `文档 ${id}`,
			extension,
			downloaded: status === 'downloaded'
		})) ?? null
	);
}

async function loadCourse(course: Course) {
	return {
		id: course.id,
		name: course.name,
		updatedAt: formatTime(course.updatedAt),
		syncStatus: course.syncStatus ?? 'queued',
		candidateCount: course.candidateCount,
		materials: await materials(course).catch(() => null)
	};
}

async function loadCourses() {
	const courses = await get<Course[]>('/courses');
	if (!Array.isArray(courses)) return null;

	// Keep the number of simultaneous binding requests bounded for large catalogs.
	const results = [];
	const batchSize = 6;
	for (let i = 0; i < courses.length; i += batchSize) {
		results.push(...(await Promise.all(courses.slice(i, i + batchSize).map(loadCourse))));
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
