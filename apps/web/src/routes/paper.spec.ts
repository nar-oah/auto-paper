import { render } from 'svelte/server';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type { PageServerLoadEvent } from './$types';
import { load } from './+page.server';
import Page from './+page.svelte';
import { deletePaper, download, toggleSubmission, uploadPapers } from './paper';
import { paperRequest } from './paper.server';

const { sync, analysis, papers } = vi.hoisted(() => {
	const sync = vi.fn<typeof fetch>();
	const analysis = vi.fn<typeof fetch>();
	const papers = vi.fn<typeof fetch>();
	vi.stubGlobal('__sveltekit_cloudflare_platform', {
		env: {
			COURSE_SYNC: { fetch: sync },
			REQUIREMENT_ANALYSIS: { fetch: analysis },
			PAPER_MANAGEMENT: { fetch: papers }
		}
	});
	return { sync, analysis, papers };
});
const browser = vi.fn<typeof fetch>();
const confirm = vi.fn<(message: string) => boolean>();
const time = '2026-10-25 00:00:00';
const paper = { version: 'old', title: '管理研究', fileName: '管理学.md', uploadedAt: time };

function ok(data: unknown) {
	return Response.json({ ok: true, data });
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal('fetch', browser);
	vi.stubGlobal('confirm', confirm);
	sync.mockImplementation((url) => {
		if (url === 'https://course-sync/sync/latest')
			return Promise.resolve(ok({ status: 'succeeded', startedAt: time }));
		if (url !== 'https://course-sync/courses') throw new Error('unexpected request');
		return Promise.resolve(
			ok(
				['文学', '管理学', '经济学', '数学'].map((name, index) => ({
					id: index + 1,
					name,
					candidateCount: 0,
					updatedAt: time,
					syncStatus: 'succeeded'
				}))
			)
		);
	});
	analysis.mockResolvedValue(ok([]));
	papers.mockResolvedValue(
		ok([
			{ courseId: 2, submitted: false, paper },
			{ courseId: 3, submitted: false, paper: null },
			{ courseId: 4, submitted: false, paper: null },
			{ courseId: 1, submitted: true, submittedAt: time, paper: null }
		])
	);
});
afterAll(() => vi.unstubAllGlobals());

async function page() {
	const data = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
	if (!data.courses) throw new Error('missing courses');
	const { body } = await render(Page, { props: { data, params: {}, form: null } });
	return { body, courses: data.courses };
}

it('groups by submission first, with independent paper controls and server-side state', async () => {
	const { body } = await page();
	expect(papers).toHaveBeenCalledExactlyOnceWith('https://paper-management/papers');
	expect(body).toMatch(/待编写.*经济学.*待提交.*管理研究.*已提交.*文学/s);
	expect(body.match(/type="checkbox"/g)).toHaveLength(4);
	expect(body.match(/type="checkbox"[^>]*checked/g)).toHaveLength(1);
	for (const text of [
		'下载全部需求',
		'批量上传论文',
		'选择文件夹',
		'重新上传',
		'下载源文件',
		'删除',
		'2026/10/25 08:00'
	])
		expect(body).toContain(text);
});

it('keeps sync and analysis accessible without inferring missing submission states', async () => {
	papers.mockRejectedValueOnce(new Error('private'));
	const { body } = await page();
	expect(body).toContain('论文和提交状态加载不完整');
	expect(body).toContain('管理学');
	expect(body).toContain('同步课程');
	expect(body).toContain('重新分析全部课程');
	expect(body).not.toContain('待编写');
	expect(body).not.toContain('type="checkbox"');
	expect(body).not.toContain('private');
});

it('updates only the submission flag and requires consent and the current version for deletion', async () => {
	const { courses } = await page();
	browser.mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({}));
	await toggleSubmission(courses[0]);
	expect(browser).toHaveBeenCalledWith(
		'/courses/1/submission',
		expect.objectContaining({
			method: 'POST',
			body: '{"submitted":false}'
		})
	);
	confirm.mockReturnValueOnce(false).mockReturnValueOnce(true);
	expect(await deletePaper(courses[1])).toBe(false);
	expect(browser).toHaveBeenCalledOnce();
	expect(await deletePaper(courses[1])).toBe(true);
	expect(browser).toHaveBeenLastCalledWith('/courses/2/paper', {
		method: 'DELETE',
		headers: { 'X-Confirm-Paper': 'old' }
	});
});

function markdown(name: string) {
	return new File(['# 正式标题\n\n正文'], name + '.md');
}

it('continues each upload after failures and never confirms a replacement in a batch', async () => {
	const { courses } = await page();
	browser
		.mockResolvedValueOnce(
			Response.json({ ok: false, error: { message: '论文正文为空。' } }, { status: 400 })
		)
		.mockResolvedValueOnce(ok({}));
	const report = vi.fn();
	const changed = await uploadPapers(
		courses.map((c) => markdown(c.name)),
		courses,
		undefined,
		report
	);
	expect(changed).toBe(true);
	expect(confirm).not.toHaveBeenCalled();
	expect(browser.mock.calls.map(([url]) => url)).toEqual(['/courses/3/paper', '/courses/4/paper']);
	for (const [, init] of browser.mock.calls) {
		expect(new Headers(init?.headers).has('X-Confirm-Paper')).toBe(false);
		expect(init?.body).toBeInstanceOf(FormData);
	}
	expect(report).toHaveBeenCalledTimes(4);
	expect(report).toHaveBeenCalledWith({ fileName: '经济学.md', error: '论文正文为空。' });
	expect(report).toHaveBeenLastCalledWith({ fileName: '数学.md' });
});

it('only sends a replacement or submitted upload after explicit confirmation', async () => {
	const { courses } = await page();
	browser.mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({}));
	const files = [markdown('论文')];
	confirm.mockReturnValueOnce(false).mockReturnValue(true);
	expect(await uploadPapers(files, courses, courses[1], vi.fn())).toBe(false);
	expect(browser).not.toHaveBeenCalled();
	await uploadPapers(files, courses, courses[1], vi.fn());
	await uploadPapers(files, courses, courses[0], vi.fn());
	expect(
		browser.mock.calls.map(([, init]) => new Headers(init?.headers).get('X-Confirm-Paper'))
	).toEqual(['old', 'none']);
});

it('explains skipped requirements even when the archive is empty', async () => {
	const { courses } = await page();
	browser.mockResolvedValueOnce(
		Response.json(
			{ ok: false, error: { message: '暂无可下载的需求。' } },
			{
				status: 409,
				headers: { 'X-Skipped-Courses': '3,4', 'X-Empty-Courses': '2' }
			}
		)
	);
	await expect(download(courses)).rejects.toThrow(
		/暂无可下载的需求.*分析尚未完成.*经济学、数学.*未发现有效的论文要求.*管理学/
	);
	expect(browser).toHaveBeenCalledWith('/requirements.zip');
});

it('limits paper proxies to valid course IDs, same-origin writes and necessary headers', async () => {
	const request = new Request('https://web/courses/2/paper?override=1', {
		method: 'POST',
		body: 'source',
		headers: { Origin: 'https://web', Cookie: 'secret', 'X-Confirm-Paper': 'old' }
	});
	expect(
		(await paperRequest(new Request('https://web', { method: 'DELETE' }), 'paper', '2')).status
	).toBe(403);
	expect(
		(
			await paperRequest(
				new Request('https://web', { method: 'POST', headers: { Origin: 'https://elsewhere' } }),
				'submission',
				'2'
			)
		).status
	).toBe(403);
	expect((await paperRequest(request, 'paper', '1/../../papers')).status).toBe(400);
	expect(papers).not.toHaveBeenCalled();
	papers.mockResolvedValueOnce(ok({}));
	expect((await paperRequest(request, 'paper', '2')).ok).toBe(true);
	const [url, init] = papers.mock.calls[0];
	expect(url).toBe('https://paper-management/courses/2/paper');
	expect(init?.method).toBe('POST');
	expect(new Headers(init?.headers).get('X-Confirm-Paper')).toBe('old');
	expect(new Headers(init?.headers).has('Cookie')).toBe(false);
	expect(await new Request(url, init).text()).toBe('source');
});

it('passes ZIP bodies and skipped course IDs through without exposing unrelated response headers', async () => {
	papers.mockResolvedValueOnce(
		new Response('zip', {
			headers: {
				'Content-Type': 'application/zip',
				'Content-Disposition': 'attachment; filename="requirements.zip"',
				'X-Skipped-Courses': '4',
				'Set-Cookie': 'secret'
			}
		})
	);
	const request = new Request('https://web/requirements.zip');
	const response = await paperRequest(request, 'requirements.zip');
	expect(response.headers.get('X-Skipped-Courses')).toBe('4');
	expect(response.headers.get('Content-Disposition')).toContain('requirements.zip');
	expect(response.headers.get('Cache-Control')).toContain('no-store');
	expect(response.headers.has('Set-Cookie')).toBe(false);
	expect(await response.text()).toBe('zip');
	papers.mockRejectedValueOnce(new Error('private'));
	const failed = await paperRequest(request, 'requirements.zip');
	expect(failed.status).toBe(502);
	expect(await failed.text()).not.toContain('private');
});
