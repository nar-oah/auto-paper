import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RequestEvent } from './$types';
import { actions } from './+page.server';

const { sync, analysis } = vi.hoisted(() => {
	const sync = vi.fn<typeof fetch>();
	const analysis = vi.fn<typeof fetch>();
	vi.stubGlobal('__sveltekit_cloudflare_platform', {
		env: { COURSE_SYNC: { fetch: sync }, REQUIREMENT_ANALYSIS: { fetch: analysis } }
	});
	return { sync, analysis };
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	expect(sync).not.toHaveBeenCalled();
	vi.resetAllMocks();
});

const base = 'https://requirement-analysis/analyses/reanalyze';
const post = { method: 'POST' };

function submit(...targets: string[]) {
	const body = new URLSearchParams();
	for (const target of targets) body.append('target', target);
	const request = new Request('https://web/?/reanalyze', { method: 'POST', body });
	return actions.reanalyze({ request } as RequestEvent);
}

function ok(data: unknown) {
	return Response.json({ ok: true, data }, { status: 202 });
}

it('rejects missing, ambiguous and invalid targets without falling back to all courses', async () => {
	for (const targets of [
		[],
		['all', '1'],
		[''],
		['0'],
		['-1'],
		['01'],
		['1/2'],
		['9007199254740992']
	]) {
		expect(await submit(...targets)).toMatchObject({ status: 400 });
	}
	expect(analysis).not.toHaveBeenCalled();
});

it.each([
	['1', '?courseId=1', '&'],
	['all', '', '?']
])(
	'uses only the scoped batch POST for %s and follows its cursor even when a page queued nothing',
	async (target, query, separator) => {
		const cursor = 'a'.repeat(64);
		analysis
			.mockResolvedValueOnce(ok({ queued: 0, nextCursor: cursor }))
			.mockResolvedValueOnce(ok({ queued: 3, nextCursor: null }));
		expect(await submit(target)).toEqual({ target, queued: 3, error: null });
		expect(analysis.mock.calls).toEqual([
			[base + query, post],
			[base + query + separator + 'after=' + cursor, post]
		]);
	}
);

it('reports that the worker skipped every file in a course', async () => {
	analysis.mockResolvedValueOnce(ok({ queued: 0, nextCursor: null }));
	expect(await submit('1')).toEqual({ target: '1', queued: 0, error: null });
	expect(analysis).toHaveBeenCalledExactlyOnceWith(base + '?courseId=1', post);
});

it('stops on a stuck cursor without reposting the same page', async () => {
	const page = { queued: 1, nextCursor: 'b'.repeat(64) };
	analysis.mockResolvedValueOnce(ok(page)).mockResolvedValueOnce(ok(page));
	expect(await submit('all')).toMatchObject({ status: 502, data: { queued: 2 } });
	expect(analysis).toHaveBeenCalledTimes(2);
});

it.each([
	{ queued: -1, nextCursor: null },
	{ queued: 1.1, nextCursor: null },
	{ queued: 1, nextCursor: 'bad' },
	{ queued: 1 }
])('rejects invalid page %j without following it', async (page) => {
	analysis.mockResolvedValueOnce(ok(page));
	expect(await submit('all')).toMatchObject({ status: 502 });
	expect(analysis).toHaveBeenCalledOnce();
});

it('reports confirmed progress without leaking errors or replaying a failed POST', async () => {
	analysis
		.mockResolvedValueOnce(ok({ queued: 1, nextCursor: 'b'.repeat(64) }))
		.mockResolvedValueOnce(
			Response.json(
				{ ok: false, error: { code: 'QUEUE_SEND', message: 'private' } },
				{ status: 503 }
			)
		);
	const result = await submit('1');
	expect(result).toMatchObject({
		status: 502,
		data: { target: '1', queued: 1, error: expect.stringContaining('任务入队失败') }
	});
	expect(JSON.stringify(result)).not.toContain('private');
	expect(analysis).toHaveBeenCalledTimes(2);
	expect(console.error).toHaveBeenCalledWith(
		'REQUIREMENT_ANALYSIS request failed',
		expect.objectContaining({
			path: '/analyses/reanalyze',
			target: '1',
			queued: 1,
			status: 503,
			code: 'QUEUE_SEND'
		})
	);
});

it('explains when the analysis schema is missing', async () => {
	analysis.mockResolvedValueOnce(
		Response.json({ ok: false, error: { code: 'ANALYSIS_SCHEMA_MISSING' } }, { status: 503 })
	);
	expect(await submit('all')).toMatchObject({
		status: 502,
		data: { target: 'all', queued: 0, error: expect.stringContaining('完成数据库迁移') }
	});
});

it('lets the worker arbitrate overlapping requests across course scopes', async () => {
	const pending = Promise.withResolvers<Response>();
	analysis
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce(ok({ queued: 0, nextCursor: null }))
		.mockResolvedValueOnce(ok({ queued: 2, nextCursor: null }));
	const first = submit('1');
	await vi.waitFor(() => expect(analysis).toHaveBeenCalledOnce());
	expect(await submit('1')).toEqual({ target: '1', queued: 0, error: null });
	expect(await submit('all')).toEqual({ target: 'all', queued: 2, error: null });
	pending.resolve(ok({ queued: 1, nextCursor: null }));
	expect(await first).toEqual({ target: '1', queued: 1, error: null });
	expect(analysis).toHaveBeenCalledTimes(3);
});
