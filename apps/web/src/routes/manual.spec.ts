import { render } from 'svelte/server';
import { afterAll, expect, it, vi } from 'vitest';
import { POST } from './courses/+server';
import ManualCourse from './ManualCourse.svelte';

const sync = vi.hoisted(() => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	vi.stubGlobal('__sveltekit_cloudflare_platform', { env: { COURSE_SYNC: { fetch } } });
	return fetch;
});
afterAll(() => vi.unstubAllGlobals());

it('offers one Word file and a name even without a catalog', async () => {
	const { body } = await render(ManualCourse, { props: { busy: false, pending: false } });
	expect(body).toContain('手动添加课程');
	expect(body).toContain('name="name"');
	expect(body).toContain('accept=".doc,.docx"');
	expect(body).not.toContain('multiple');
});

function add(origin: string) {
	const body = new FormData();
	body.set('name', '管理学');
	body.set('file', new File(['content'], '要求.doc'));
	const request = new Request('https://web/courses?ignore=1', {
		method: 'POST',
		body,
		headers: { Origin: origin, Cookie: 'private' }
	});
	return POST({ request } as Parameters<typeof POST>[0]);
}

it('forwards only same-origin multipart uploads and safe response headers', async () => {
	expect((await add('https://elsewhere')).status).toBe(403);
	expect(sync).not.toHaveBeenCalled();
	const result = { ok: true, data: { id: 42, source: 'manual', analysisWarning: true } };
	sync.mockResolvedValueOnce(
		Response.json(result, { status: 201, headers: { 'Set-Cookie': 'private' } })
	);
	const response = await add('https://web');
	expect(response.status).toBe(201);
	expect(response.headers.get('Cache-Control')).toContain('no-store');
	expect(response.headers.has('Set-Cookie')).toBe(false);
	expect(await response.json()).toEqual(result);
	const [url, init] = sync.mock.calls[0];
	expect(url).toBe('https://course-sync/courses');
	expect(init?.method).toBe('POST');
	expect(new Headers(init?.headers).has('Cookie')).toBe(false);
	const form = await new Request(url, init).formData();
	expect(form.get('name')).toBe('管理学');
	expect(form.get('file')).toMatchObject({ name: '要求.doc' });
});

it('reports an uncertain result when the course binding fails', async () => {
	sync.mockRejectedValueOnce(new Error('private error'));
	const response = await add('https://web');
	expect(response.status).toBe(502);
	expect(await response.text()).toContain('无法确认课程是否已添加');
});
