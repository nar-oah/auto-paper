import { render } from 'svelte/server';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type { ActionData, PageServerLoadEvent } from './$types';
import { actions, load } from './+page.server';
import Page from './+page.svelte';

const { sync, analysis } = vi.hoisted(() => {
	const sync = vi.fn<typeof fetch>();
	const analysis = vi.fn<typeof fetch>();
	vi.stubGlobal('__sveltekit_cloudflare_platform', {
		env: { COURSE_SYNC: { fetch: sync }, REQUIREMENT_ANALYSIS: { fetch: analysis } }
	});
	return { sync, analysis };
});
afterAll(() => vi.unstubAllGlobals());
afterEach(() => vi.resetAllMocks());

async function renderPage(status: string | null, form: ActionData = null) {
	sync.mockImplementation((url) => {
		if (url === 'https://course-sync/courses')
			return Promise.resolve(Response.json({ ok: true, data: [] }));
		if (url !== 'https://course-sync/sync/latest') throw new Error('unexpected request');
		return Promise.resolve(
			status
				? Response.json({ ok: true, data: { status, startedAt: '2026-01-01 00:00:00' } })
				: Response.json({ ok: false, error: { code: 'RUN_NOT_FOUND' } }, { status: 404 })
		);
	});
	analysis.mockResolvedValueOnce(Response.json({ ok: true, data: [] }));
	const data = await load({ setHeaders: vi.fn() } as unknown as PageServerLoadEvent);
	const { body } = await render(Page, { props: { data, params: {}, form } });
	return body;
}

const disabledSyncButton = /<form[^>]*action="\?\/sync"[^>]*>\s*<button[^>]* disabled[ =>]/;

it('allows a first sync and only reads data on page refresh', async () => {
	const body = await renderPage(null);
	expect(body).toContain('action="?/sync"');
	expect(body).toContain('同步课程</button>');
	expect(body).not.toMatch(disabledSyncButton);
	expect(body).not.toContain('自动刷新');
	expect(body).toContain('刷新数据');
	expect(sync.mock.calls).toEqual([
		['https://course-sync/courses'],
		['https://course-sync/sync/latest']
	]);
	expect(analysis).toHaveBeenCalledExactlyOnceWith('https://requirement-analysis/analyses');
});

it.each([
	[202, { ok: true, data: { id: 'run' } }, '课程同步任务已提交'],
	[409, { ok: false, error: { code: 'SYNC_IN_PROGRESS', id: 'run' } }, '课程同步已在进行中']
])(
	'tracks the running sync after a %s without starting another job',
	async (status, result, message) => {
		sync.mockResolvedValueOnce(Response.json(result, { status }));
		const form = await actions.sync();
		expect(sync).toHaveBeenCalledExactlyOnceWith('https://course-sync/sync', { method: 'POST' });
		expect(analysis).not.toHaveBeenCalled();
		if ('status' in form) throw new Error('Unexpected submission failure');
		const body = await renderPage('running', form);
		expect(body).toMatch(disabledSyncButton);
		expect(body).toContain(message);
		expect(body).toContain('自动刷新');
		expect(body).not.toContain('没有需要分析的资料');
		const finished = await renderPage('succeeded', form);
		expect(finished).not.toMatch(disabledSyncButton);
		expect(finished).not.toContain(message);
		expect(finished).not.toContain('自动刷新');
	}
);

it('disables sync for an active run on page load, even before the first catalog arrives', async () => {
	const body = await renderPage('running');
	expect(body).toMatch(disabledSyncButton);
	expect(body).toContain('自动刷新');
	expect(body).toMatch(/<button type="button"(?![^>]* disabled[ =>])[^>]*>/);
});

it.each([
	Response.json({ ok: false, error: { code: 'private' } }, { status: 409 }),
	Response.json({ ok: false, error: { code: 'private' } }, { status: 500 }),
	Response.json({ ok: true, data: {} }, { status: 202 }),
	new Response('private', { status: 202 }),
	new Error('private')
])('shows a safe failure without retrying the sync POST %#', async (response) => {
	if (response instanceof Error) sync.mockRejectedValueOnce(response);
	else sync.mockResolvedValueOnce(response);
	const result = await actions.sync();
	expect(sync).toHaveBeenCalledOnce();
	if (!('status' in result)) throw new Error('Expected submission failure');
	expect(result.status).toBe(502);
	const body = await renderPage('failed', result.data);
	expect(body).toContain('请刷新查看状态后重试');
	expect(body).not.toContain('private');
	expect(body).not.toMatch(disabledSyncButton);
	expect(body).not.toContain('自动刷新');
});
