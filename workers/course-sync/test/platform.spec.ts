import { afterEach, describe, expect, it, vi } from 'vitest';
import { Platform } from '../src/platform';

const base = 'https://canvards.taiskeji.com';
const model = '@cf/google/gemma-4-26b-a4b-it';
const completion = (content: string, finish_reason = 'stop') => ({ choices: [{ message: { content }, finish_reason }] });
const captcha = (id = 'fake') =>
	new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png', 'Set-Cookie': 'sid=' + id + '; Path=/; HttpOnly' } });

function mockSchool() {
	const run = vi.fn<() => Promise<unknown>>(async () => completion('0aZ9\n'));
	const env = { AI: { run }, CAPTCHA_MODEL: model, STUDENT_ID: 'student', STUDENT_PASSWORD: 'fixture' } as unknown as Env;
	const http = vi.fn<typeof globalThis.fetch>();
	vi.stubGlobal('fetch', http);
	return { platform: new Platform(env), env, run, http };
}

function checkForm([url, init]: Parameters<typeof fetch>, path: string, fields: Record<string, string>) {
	expect(url).toBe(base + path);
	expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
	expect(new Headers(init?.headers).has('Content-Type')).toBe(false);
	expect(init?.body).toBeInstanceOf(FormData);
	expect(Object.fromEntries(init?.body as FormData)).toEqual(fields);
}

const loginResult = () => {
	const headers = new Headers({ 'Content-Type': 'text/html; charset=UTF-8' });
	headers.append('Set-Cookie', 'sid=renewed; Path=/; Secure');
	headers.append('Set-Cookie', 'app=course; Path=/api; HttpOnly');
	return new Response(JSON.stringify({ redirect: base + '/portal?token=abc%2B1&x=0' }), { headers });
};

const common = { platform: 'Android', version: '1.4.8', token: 'abc+1' };

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('school API', () => {
	it('preserves cookies and extracts the token from text/html JSON without following redirects', async () => {
		const { platform, http, env, run } = mockSchool();
		http.mockResolvedValueOnce(captcha())
			.mockResolvedValueOnce(loginResult())
			.mockResolvedValueOnce(Response.json({ result: { list: [{ id: 8, name: '测试课', ignored: 1 }] } }));
		await platform.login();
		const [url, init] = http.mock.calls[0];
		expect(init?.method).toBe('GET');
		const request = new URL(String(url));
		expect(request.origin + request.pathname).toBe(base + '/service/code');
		expect(request.searchParams.has('r')).toBe(true);
		expect(Number(request.searchParams.get('r'))).toBeGreaterThanOrEqual(0);
		expect(Number(request.searchParams.get('r'))).toBeLessThan(1);
		expect(run).toHaveBeenCalledWith(model, {
			messages: [{ role: 'user', content: [
				{ type: 'text', text: expect.stringContaining('Preserve case') },
				{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
			] }],
			temperature: 0,
			max_completion_tokens: 16,
			chat_template_kwargs: { enable_thinking: false },
		}, { signal: expect.any(AbortSignal) });
		checkForm(http.mock.calls[1], '/user/login.json', { username: 'student', password: 'fixture', redirect: base, code: '0aZ9' });
		expect(new Headers(http.mock.calls[1][1]?.headers).get('Cookie')).toBe('sid=fake');
		const restored = new Platform(env, await platform.session());
		expect(await restored.courses()).toEqual([{ id: 8, name: '测试课' }]);
		expect(http).toHaveBeenCalledTimes(3);
		checkForm(http.mock.calls[2], '/api/course/list.json', { ...common, type: '0' });
		const cookies = new Headers(http.mock.calls[2][1]?.headers).get('Cookie')?.split('; ').sort();
		expect(cookies).toEqual(['app=course', 'sid=renewed']);
	});

	it('keeps all and only strict tabFile matches across chapters and every item on each page', async () => {
		const { platform, http } = mockSchool();
		const file = (id: number) => ({ id, name: '资料', fileName: '课件', uploadPath: 'https://s3.taiskeji.com/test.doc' });
		const list = [
			{ nodeList: null },
			{ nodeList: [
				{ id: 1, name: '封面', tabFile: true, tabVideo: true, tabExam: true },
				{ id: 2, name: '课内练习', tabFile: 'true' },
				{ id: 3, name: '论文要求', tabFile: false },
			] },
			{ nodeList: [{ id: 4, name: '普通资料', tabFile: true, tabWork: true, tabVote: true }] },
		];
		http.mockResolvedValueOnce(captcha())
			.mockResolvedValueOnce(loginResult())
			.mockResolvedValueOnce(Response.json({ result: { list } }))
			.mockResolvedValueOnce(Response.json({ result: { list: [file(10), file(11)], pageInfo: { page: 1, pageCount: 2 } } }))
			.mockResolvedValueOnce(Response.json({ result: { list: [file(12)], pageInfo: { page: '2', pageCount: '2' } } }));
		await platform.login();
		expect(await platform.nodes(9)).toEqual([{ id: 1, name: '封面' }, { id: 4, name: '普通资料' }]);
		checkForm(http.mock.calls[2], '/api/course/chapter.json', { ...common, courseId: '9' });
		expect(await platform.materials(1, 1)).toEqual({ list: [file(10), file(11)], pageCount: 2 });
		expect(await platform.materials(1, 2)).toEqual({ list: [file(12)], pageCount: 2 });
		checkForm(http.mock.calls[3], '/api/node/material.json', { ...common, nodeId: '1', page: '1' });
		checkForm(http.mock.calls[4], '/api/node/material.json', { ...common, nodeId: '1', page: '2' });
	});

	it('refreshes the image and cookies after a misread or a rejected code', async () => {
		const { platform, run, http } = mockSchool();
		run.mockResolvedValueOnce(completion('cannot tell')).mockResolvedValueOnce(completion('1234'));
		http.mockResolvedValueOnce(captcha('1'))
			.mockResolvedValueOnce(captcha('2'))
			.mockResolvedValueOnce(Response.json({ msg: '验证码错误' }, { headers: { 'Set-Cookie': 'sid=rotated; Path=/' } }))
			.mockResolvedValueOnce(captcha('3'))
			.mockResolvedValueOnce(Response.json({ redirect: '/home?token=abc%2B1' }));
		await platform.login();
		expect((await platform.session()).token).toBe('abc+1');
		expect(run).toHaveBeenCalledTimes(3);
		expect(new Set([0, 1, 3].map((i) => http.mock.calls[i][0])).size).toBe(3);
		expect(new Headers(http.mock.calls[1][1]?.headers).get('Cookie')).toBe('sid=1');
		expect(new Headers(http.mock.calls[2][1]?.headers).get('Cookie')).toBe('sid=2');
		expect(new Headers(http.mock.calls[3][1]?.headers).get('Cookie')).toBe('sid=rotated');
		expect(new Headers(http.mock.calls[4][1]?.headers).get('Cookie')).toBe('sid=3');
		expect((http.mock.calls[2][1]?.body as FormData).get('code')).toBe('1234');
		expect((http.mock.calls[4][1]?.body as FormData).get('code')).toBe('0aZ9');
	});

	it.each([
		['密码不正确', 'CREDENTIALS', 1],
		['请求不合法', 'LOGIN_UNKNOWN', 1],
		['验证码已过期', 'CAPTCHA', 3],
	] as const)('bounds login attempts for %s', async (msg, code, attempts) => {
		const { platform, http } = mockSchool();
		http.mockImplementation(async (_, init) => init?.method === 'GET' ? captcha() : Response.json({ msg, redirect: 'invalid' }));
		await expect(platform.login()).rejects.toMatchObject({ code, retryable: false });
		expect(http).toHaveBeenCalledTimes(attempts * 2);
	});

	it.each([
		['3036', 'CAPTCHA_QUOTA'], ['3040', 'CAPTCHA_BUSY'], ['5004', 'CAPTCHA_INPUT'],
		['5028', 'CAPTCHA_UNAVAILABLE'], ['5035', 'CAPTCHA_ACCESS'], ['3007', 'CAPTCHA_TIMEOUT'],
		['429', 'CAPTCHA_MODEL'],
	])('classifies AI error %s without disclosing the upstream body or retrying', async (internalCode, code) => {
		const { platform, run, http } = mockSchool();
		http.mockResolvedValueOnce(captcha());
		run.mockRejectedValueOnce(new Error(internalCode + ': sensitive'));
		await expect(platform.login()).rejects.toMatchObject({ code, message: code, retryable: false });
		expect(http).toHaveBeenCalledTimes(1);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('exposes only the Cloudflare reference for an opaque internal error', async () => {
		const { platform, run, http } = mockSchool();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			http.mockResolvedValueOnce(captcha());
			const reference = 'a'.repeat(24);
			run.mockImplementationOnce(() => { throw new Error('internal error; reference = ' + reference + ' sensitive'); });
			await expect(platform.login()).rejects.toMatchObject({ code: 'CAPTCHA_MODEL' });
			expect(warn.mock.calls).toEqual([['CAPTCHA_MODEL', { reference }]]);
		} finally {
			warn.mockRestore();
		}
	});

	it('reports an HTML login rejection separately from AI errors', async () => {
		const { platform, http, run } = mockSchool();
		http.mockResolvedValueOnce(captcha()).mockResolvedValueOnce(new Response('<html>denied</html>', { status: 403 }));
		await expect(platform.login()).rejects.toMatchObject({ code: 'LOGIN_UNKNOWN', retryable: false });
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('detects a missing binding before fetching a challenge', async () => {
		const { env, http } = mockSchool();
		await expect(new Platform({ ...env, AI: {} as Ai }).login()).rejects.toMatchObject({ code: 'CAPTCHA_BINDING' });
		expect(http).not.toHaveBeenCalled();
	});

	it.each([{}, { choices: [] }, { choices: [{ message: { content: null } }] }, { response: '1234' }])(
		'stops on an invalid completion schema',
		async (output) => {
			const { platform, run, http } = mockSchool();
			http.mockResolvedValueOnce(captcha());
			run.mockResolvedValueOnce(output);
			await expect(platform.login()).rejects.toMatchObject({ code: 'CAPTCHA_RESPONSE' });
			expect(http).toHaveBeenCalledTimes(1);
		},
	);

	it('never submits truncated or ambiguous text and stops after three new images', async () => {
		const { platform, run, http } = mockSchool();
		http.mockImplementation(async () => captcha());
		run.mockResolvedValueOnce(completion('0aZ9', 'length'))
			.mockResolvedValueOnce(completion('code: ABCD'))
			.mockResolvedValueOnce(completion(''));
		await expect(platform.login()).rejects.toMatchObject({ code: 'CAPTCHA_UNREADABLE' });
		expect(run).toHaveBeenCalledTimes(3);
		expect(http.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET']);
	});

	it('does not forward credentials to a redirect or expose upstream errors', async () => {
		const { platform, http, run } = mockSchool();
		http.mockRejectedValueOnce(new Error('sensitive'));
		await expect(platform.login()).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
		http.mockResolvedValueOnce(captcha()).mockResolvedValueOnce(Response.redirect('https://example.org'));
		await expect(platform.login()).rejects.toMatchObject({ code: 'PLATFORM_HTTP' });
		http.mockResolvedValueOnce(captcha());
		run.mockRejectedValueOnce(new Error('sensitive'));
		await expect(platform.login()).rejects.toMatchObject({ code: 'CAPTCHA_MODEL' });
		expect(http).toHaveBeenCalledTimes(4);
	});

	it('distinguishes stale sessions from an invalid payload or mismatched page', async () => {
		const { platform, http } = mockSchool();
		http.mockResolvedValueOnce(captcha())
			.mockResolvedValueOnce(loginResult())
			.mockResolvedValueOnce(Response.json({ msg: '登录已失效，请重新登录' }))
			.mockResolvedValueOnce(new Response(null, { status: 401 }))
			.mockResolvedValueOnce(Response.json({ result: { list: [{ id: -2, name: '测试课' }] } }))
			.mockResolvedValueOnce(Response.json({ result: { list: [], pageInfo: { page: 1, pageCount: 8 } } }));
		await platform.login();
		await expect(platform.courses()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
		await expect(platform.courses()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
		await expect(platform.courses()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
		await expect(platform.materials(1, 2)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
	});
});
