import { render } from 'svelte/server';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { load } from './+page.server';
import type { PageServerLoadEvent } from './$types';
import Page from './+page.svelte';
import CourseCard from './CourseCard.svelte';

// The SvelteKit adapter reads its platform proxy when cloudflare:workers is imported.
const { sync, analysis } = vi.hoisted(() => {
	const sync = vi.fn<(url: string) => Promise<Response>>();
	const analysis = vi.fn<(url: string) => Promise<Response>>();
	vi.stubGlobal('__sveltekit_cloudflare_platform', {
		env: { COURSE_SYNC: { fetch: sync }, REQUIREMENT_ANALYSIS: { fetch: analysis } }
	});
	return { sync, analysis };
});
afterAll(() => vi.unstubAllGlobals());
afterEach(() => vi.restoreAllMocks());

const requirement = {
	titles: ['中文论文题目一', '中文论文题目二'],
	requirements: ['任选其一或自拟题目', '不少于 3000 字'],
	submissionLocation: '教学楼 203',
	submissionRecipient: '李老师',
	submissionTime: '第 16 周前'
};
const file = {
	kind: 'material',
	nodeId: 2,
	id: 3,
	sha256: 'a'.repeat(64),
	status: 'downloaded',
	extension: 'docx',
	name: '作业'
};
const found = {
	kind: file.kind,
	courseId: 1,
	nodeId: file.nodeId,
	materialId: file.id,
	sha256: file.sha256,
	status: 'succeeded',
	error: null,
	requirement
};

function ok(data: unknown) {
	return Response.json({ ok: true, data });
}

beforeEach(() => {
	vi.resetAllMocks();
	mockCourses([file, { ...file, id: 4 }, { ...file, id: 5, status: 'failed', sha256: null }]);
});

function mockCourses(files: unknown[]) {
	sync.mockImplementation((url) => {
		switch (new URL(url).pathname) {
			case '/courses':
				return Promise.resolve(
					ok([
						{
							id: 1,
							name: '文学',
							candidateCount: files.length,
							updatedAt: '2026-01-01 00:00:00',
							syncStatus: 'succeeded'
						}
					])
				);
			case '/courses/1/materials':
				return Promise.resolve(ok(files));
			case '/sync/latest':
				return Promise.resolve(ok({ status: 'succeeded', finishedAt: '2026-01-01 00:00:00' }));
			default:
				throw new Error('unexpected request');
		}
	});
}

async function renderCard() {
	const { courses } = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
	if (!courses?.length) throw new Error('Missing course');
	const { body } = await render(CourseCard, { props: { course: courses[0], index: 0 } });
	return body;
}

it('shows every paper and submission detail alongside the corresponding original', async () => {
	analysis.mockResolvedValue(
		ok([
			found,
			{
				...found,
				materialId: 4,
				requirement: {
					...requirement,
					titles: [],
					requirements: ['自拟题目，查重率低于 20%'],
					submissionTime: null
				}
			}
		])
	);
	const html = await renderCard();
	expect(analysis).toHaveBeenCalledExactlyOnceWith('https://requirement-analysis/analyses');
	for (const text of [
		'已获取论文要求',
		'2 份',
		...requirement.titles,
		...requirement.requirements,
		requirement.submissionLocation,
		requirement.submissionRecipient,
		requirement.submissionTime,
		'自拟题目，查重率低于 20%',
		'未说明',
		'下载失败'
	])
		expect(html).toContain(text);
	expect(html).toContain('/courses/1/materials/2/3/file');
	expect(html).toContain('/courses/1/materials/2/4/file');
	expect(html.match(/<details\b/g)).toHaveLength(2);
	expect(html).not.toMatch(/<details[^>]*\bopen\b/);
	expect(html).not.toContain('/courses/1/materials/2/5/file');
});

it('shows escaped assessment text and retries failed analyses independently of same-ID files', async () => {
	const exam = {
		...file,
		kind: 'exam',
		extension: null,
		name: '期末考试',
		content: '题目 <b>示例</b>\n第二行'
	};
	const work = { ...exam, kind: 'work', name: '期末作业', content: '论文正文要求' };
	mockCourses([file, exam, work]);
	analysis.mockResolvedValue(
		ok([
			found,
			{ ...found, kind: 'exam', status: 'failed', requirement: null },
			{ ...found, kind: 'work' }
		])
	);
	const html = await renderCard();
	expect(html).toContain('2 份');
	expect(html).toContain('分析失败');
	expect(html).toContain('题目 &lt;b>示例&lt;/b>\n第二行');
	expect(html).toContain(work.content);
	expect(html.match(/查看原文/g)).toHaveLength(2);
	expect(html.match(/下载原件：/g)).toHaveLength(1);
	expect(html).not.toMatch(/<button[^>]*name="target"[^>]* disabled[ =>]/);
});

it('ignores stale content, other courses, other nodes and successful negatives', async () => {
	analysis.mockResolvedValue(
		ok([
			{ ...found, sha256: 'b'.repeat(64) },
			{ ...found, courseId: 2 },
			{ ...found, nodeId: 3 },
			{ ...found, materialId: 4, requirement: null },
			{ ...found, materialId: 5 }
		])
	);
	const html = await renderCard();
	expect(html).toContain('暂未获取论文要求');
	expect(html).toContain('未分析');
	expect(html).toContain('已分析，未发现论文要求');
	expect(html).not.toContain(requirement.titles[0]);
});

it.each([
	['queued', '等待分析'],
	['running', '分析中'],
	['failed', '分析失败']
])('does not publish results for a %s job', async (status, label) => {
	analysis.mockResolvedValue(
		ok([
			{ ...found, status },
			{ ...found, materialId: 4, status: 'failed', error: 'AI_QUOTA' }
		])
	);
	const html = await renderCard();
	expect(html).toContain('暂未获取论文要求');
	expect(html).toContain(label);
	expect(html).toContain('AI 额度不足');
	expect(html).not.toContain(requirement.titles[0]);
});

it('keeps downloads available when the analysis service fails', async () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	analysis.mockRejectedValue(new Error('unavailable'));
	const html = await renderCard();
	expect(html).toContain('分析结果加载失败');
	expect(log).toHaveBeenCalledWith(
		'REQUIREMENT_ANALYSIS request failed',
		expect.objectContaining({ path: '/analyses', code: 'FETCH_FAILED' })
	);
	expect(html).toContain('/courses/1/materials/2/3/file');
	expect(html).not.toContain('已分析，未发现论文要求');
	expect(html).toMatch(/<button[^>]*name="target"[^>]* disabled[ =>]/);
});

it.each([
	['unanalyzed', true, false],
	['failed', true, false],
	['queued', false, true],
	['running', false, true],
	['succeeded', true, false]
])(
	'renders both actions and the correct refresh state for %s',
	async (status, enabled, pending) => {
		analysis.mockResolvedValue(ok([found, { ...found, materialId: 4, status, requirement: null }]));
		const data = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
		const { body } = await render(Page, { props: { data, params: {}, form: null } });
		expect(body).toContain('action="?/reanalyze"');
		expect(body).toContain('重新分析全部课程');
		expect(body).toContain('重新分析</button>');
		const buttons = body.match(/<button[^>]+name="target"[^>]*>/g);
		expect(buttons).toHaveLength(2);
		expect(buttons?.[0]).toContain('value="all"');
		expect(buttons?.[1]).toContain('value="1"');
		expect(buttons?.map((button) => !/ disabled[ =>]/.test(button))).toEqual([enabled, enabled]);
		expect(body.includes('结果将自动刷新')).toBe(pending);
	}
);

it('shows partial submission feedback on the selected course and blocks overlapping actions', async () => {
	analysis.mockResolvedValue(ok([{ ...found, status: 'failed', requirement: null }]));
	const { courses } = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
	if (!courses?.length) throw new Error('Missing course');
	const props = { course: courses[0], index: 0 };
	const pending = await render(CourseCard, { props: { ...props, submitting: '1', busy: true } });
	expect(pending.body).toContain('正在提交…');
	expect(pending.body).toMatch(/<button[^>]*name="target"[^>]* disabled[ =>]/);
	const feedback = { target: '1', queued: 1, error: '提交未完成' };
	const result = await render(CourseCard, { props: { ...props, feedback } });
	expect(result.body).toContain('已提交 1 个分析任务');
	expect(result.body).toContain(feedback.error);
});

it('skips successful extractions and isolates a malformed result without disabling downloads', async () => {
	analysis.mockResolvedValue(
		ok([
			found,
			{ ...found, materialId: 4, status: 'unavailable', error: 'INVALID_RESULT', requirement: null }
		])
	);
	const data = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
	const { body } = await render(Page, { props: { data, params: {}, form: null } });
	expect(body).toContain(requirement.titles[0]);
	expect(body).toContain('分析结果格式异常');
	expect(body).toContain('/courses/1/materials/2/4/file');
	expect(body).not.toContain('已分析，未发现论文要求');
	expect(body.match(/<button[^>]*name="target"[^>]* disabled[ =>]/g)).toHaveLength(2);
});

it.each([
	[503, 'ANALYSIS_SCHEMA_MISSING', '完成数据库迁移'],
	[500, 'INTERNAL_ERROR', '请稍后刷新重试'],
	[502, 'INVALID_JSON', '数据格式异常']
])(
	'logs %s %s and explains the failure without exposing upstream data',
	async (status, code, message) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const payload =
			code === 'INVALID_JSON'
				? 'private'
				: JSON.stringify({ ok: false, error: { code, message: 'private' } });
		analysis.mockResolvedValue(new Response(payload, { status }));
		const data = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
		const { body } = await render(Page, { props: { data, params: {}, form: null } });
		expect(body).toContain(message);
		expect(body).toContain('/courses/1/materials/2/3/file');
		expect(body).not.toContain('private');
		expect(body).not.toContain(code);
		expect(log).toHaveBeenCalledWith(
			'REQUIREMENT_ANALYSIS request failed',
			expect.objectContaining({ path: '/analyses', code, status })
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain('private');
	}
);
