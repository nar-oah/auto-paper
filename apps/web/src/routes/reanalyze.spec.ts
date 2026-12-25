import { afterAll, afterEach, expect, it, vi } from 'vitest';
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
afterEach(() => {
	expect(sync).not.toHaveBeenCalled();
	vi.resetAllMocks();
});

const base = 'https://requirement-analysis';
const file = {
	courseId: 1,
	nodeId: 2,
	materialId: 3,
	sha256: 'a'.repeat(64),
	status: 'unanalyzed',
	requirement: null
};
const post = { method: 'POST' };

function submit(...targets: string[]) {
	const body = new URLSearchParams();
	for (const target of targets) body.append('target', target);
	const request = new Request('https://web/?/reanalyze', { method: 'POST', body });
	return actions.reanalyze({ request } as RequestEvent);
}

function ok(data: unknown) {
	return Response.json({ ok: true, data }, { status: Array.isArray(data) ? 200 : 202 });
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

it('uses the current course only, deduplicates by content and retries failed files', async () => {
	analysis
		.mockResolvedValueOnce(
			ok([
				{ ...file, courseId: 2 },
				file,
				{ ...file, materialId: 4 },
				{ ...file, nodeId: 5, sha256: 'b'.repeat(64), status: 'failed' },
				{ ...file, materialId: 6, sha256: 'c'.repeat(64), status: 'queued' },
				{ ...file, materialId: 7, sha256: 'd'.repeat(64), status: 'running' },
				{ ...file, materialId: 8, sha256: 'e'.repeat(64), status: 'succeeded', requirement: {} },
				{ ...file, materialId: 9, sha256: 'f'.repeat(64), status: 'succeeded' }
			])
		)
		.mockResolvedValueOnce(ok({ queued: 1 }))
		.mockResolvedValueOnce(ok({ queued: 1 }));
	expect(await submit('1')).toEqual({ target: '1', queued: 2, error: null });
	expect(analysis.mock.calls).toEqual([
		[base + '/analyses'],
		[base + '/courses/1/materials/2/3/reanalyze', post],
		[base + '/courses/1/materials/5/3/reanalyze', post]
	]);
});

it('does not force a task when the course changed or all files are already handled', async () => {
	analysis.mockResolvedValueOnce(
		ok([
			{ ...file, courseId: 2 },
			{ ...file, status: 'running' }
		])
	);
	expect(await submit('1')).toEqual({ target: '1', queued: 0, error: null });
	expect(analysis).toHaveBeenCalledExactlyOnceWith(base + '/analyses');
});

it('drains retry and backfill pages separately and counts only actual submissions', async () => {
	const cursor = 'a'.repeat(64);
	analysis
		.mockResolvedValueOnce(ok({ queued: 100, nextCursor: cursor }))
		.mockResolvedValueOnce(ok({ queued: 3, nextCursor: null }))
		.mockResolvedValueOnce(ok({ queued: 99, nextCursor: cursor }))
		.mockResolvedValueOnce(ok({ queued: 0, nextCursor: null }));
	expect(await submit('all')).toEqual({ target: 'all', queued: 202, error: null });
	expect(analysis.mock.calls).toEqual([
		[base + '/analyses/retry', post],
		[base + '/analyses/retry?after=' + cursor, post],
		[base + '/analyses/backfill', post],
		[base + '/analyses/backfill?after=' + cursor, post]
	]);
});

it('stops on a stuck cursor without reposting the same page', async () => {
	const page = { queued: 1, nextCursor: 'b'.repeat(64) };
	analysis.mockResolvedValueOnce(ok(page)).mockResolvedValueOnce(ok(page));
	expect(await submit('all')).toMatchObject({ status: 502, data: { queued: 2 } });
	expect(analysis).toHaveBeenCalledTimes(2);
});

it('reports confirmed progress without leaking errors or replaying a failed POST', async () => {
	analysis
		.mockResolvedValueOnce(ok({ queued: 1, nextCursor: null }))
		.mockResolvedValueOnce(
			Response.json({ ok: false, error: { code: 'private' } }, { status: 503 })
		);
	const result = await submit('all');
	expect(result).toMatchObject({ status: 502, data: { target: 'all', queued: 1 } });
	expect(JSON.stringify(result)).not.toContain('private');
	expect(analysis).toHaveBeenCalledTimes(2);
});

it('blocks concurrent requests in the same instance and releases the lock on failure', async () => {
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<Response>();
	analysis.mockImplementationOnce(() => {
		started.resolve();
		return pending.promise;
	});
	const first = submit('1');
	await started.promise;
	expect(await submit('1')).toMatchObject({ status: 409 });
	expect(await submit('all')).toMatchObject({ status: 409 });
	expect(analysis).toHaveBeenCalledTimes(1);
	pending.reject(new Error('unavailable'));
	expect(await first).toMatchObject({ status: 502 });
	analysis.mockResolvedValueOnce(ok([]));
	expect(await submit('1')).toEqual({ target: '1', queued: 0, error: null });
});
