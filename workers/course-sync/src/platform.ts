import { CookieJar } from 'tough-cookie';
import { z } from 'zod';
import { SyncError } from './errors';

const BASE_URL = 'https://canvards.taiskeji.com';
const integer = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.int().nonnegative());
const id = integer.pipe(z.number().positive());
const course = z.object({ id, name: z.string() });
const courses = z.object({ list: z.array(course) });
const node = course.extend({ tabFile: z.unknown() });
const chapters = z.object({ list: z.array(z.object({ nodeList: z.array(node).nullish() })) });
const material = z.object({
	id,
	name: z.string(),
	fileName: z.string().nullish().transform((value) => value ?? ''),
	uploadPath: z.string().nullish().transform((value) => value ?? ''),
});
const page = z.object({
	list: z.array(material),
	pageInfo: z.object({ pageCount: integer, page: id.optional(), pageSize: integer.optional(), recordsCount: integer.optional() }),
});
const envelope = z.object({
	status: z.unknown().optional(),
	msg: z.string().nullish(),
	redirect: z.string().nullish(),
	result: z.unknown().optional(),
});
const recognition = z.object({
	choices: z.array(z.object({ message: z.object({ content: z.string().trim() }), finish_reason: z.string().optional() })).min(1),
});
const expired = /未登[录陆]|请(?:重新|先)?登[录陆]|(?:登[录陆]|会话|token).*(?:失效|过期|超时|无效|错误|expired|invalid)|(?:expired|invalid) token|not logged in/i;

export type Course = z.infer<typeof course>;
export type Material = z.infer<typeof material>;
export type Session = { token: string; jar: string };

// Workers AI prefixes binding errors with an internal code. Never propagate the upstream body.
function modelError(error: unknown): SyncError {
	if (error instanceof SyntaxError) return new SyncError('CAPTCHA_RESPONSE');
	const message = error instanceof Error ? error.message : '';
	const internalCode = error && typeof error === 'object' && 'internalCode' in error ? error.internalCode : undefined;
	const code = typeof internalCode === 'number' ? internalCode : Number(/^(\d{4}):/.exec(message)?.[1]);
	if (code === 3036) return new SyncError('CAPTCHA_QUOTA');
	if (code === 3040) return new SyncError('CAPTCHA_BUSY');
	if ([5004, 3003, 3006].includes(code)) return new SyncError('CAPTCHA_INPUT');
	if ([5007, 3042, 5028].includes(code)) return new SyncError('CAPTCHA_UNAVAILABLE');
	if ([5016, 5018, 3023, 3041, 5035].includes(code)) return new SyncError('CAPTCHA_ACCESS');
	if (code === 3007 || code === 3008 || (error instanceof Error && error.name === 'TimeoutError')) {
		return new SyncError('CAPTCHA_TIMEOUT');
	}
	const reference = /\binternal error; reference = ([a-z0-9]{24})\b/.exec(message)?.[1];
	if (reference) console.warn('CAPTCHA_MODEL', { reference });
	return new SyncError('CAPTCHA_MODEL');
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
	const result = schema.safeParse(data);
	if (!result.success) throw new SyncError('INVALID_RESPONSE');
	return result.data;
}

async function json(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		if (error instanceof SyntaxError) throw new SyncError('INVALID_RESPONSE');
		throw new SyncError('NETWORK', true);
	}
}

export class Platform {
	private readonly jar: CookieJar;
	private token: string;

	constructor(private readonly env: Env, session?: Session) {
		this.jar = session ? CookieJar.deserializeSync(session.jar) : new CookieJar();
		this.token = session?.token ?? '';
	}

	async session(): Promise<Session> {
		if (!this.token) throw new SyncError('SESSION_EXPIRED');
		return { token: this.token, jar: JSON.stringify(this.jar.serializeSync()) };
	}

	private async request(path: string, fields?: Record<string, string>): Promise<Response> {
		const url = BASE_URL + path;
		const cookie = this.jar.getCookieStringSync(url);
		let body: FormData | undefined;
		if (fields) {
			body = new FormData();
			for (const [key, value] of Object.entries(fields)) body.append(key, value);
		}
		// Do not forward credentials or session cookies to a redirect target.
		const response = await fetch(url, {
			method: body ? 'POST' : 'GET',
			headers: cookie ? { Cookie: cookie } : {},
			body,
			redirect: 'manual',
			signal: AbortSignal.timeout(15000),
		}).catch(() => {
			throw new SyncError('NETWORK', true);
		});
		for (const header of response.headers.getSetCookie()) {
			this.jar.setCookieSync(header, url, { ignoreError: true });
		}
		if (path === '/user/login.json' && [400, 401, 403].includes(response.status)) return response;
		if (!response.ok) {
			await response.body?.cancel();
			const status = response.status;
			if (path.startsWith('/api/') && (status === 401 || status === 403 || /\/user\/login/.test(response.headers.get('Location') ?? ''))) {
				throw new SyncError('SESSION_EXPIRED');
			}
			if (status === 408 || status === 429 || status >= 500) throw new SyncError('NETWORK', true);
			throw new SyncError('PLATFORM_HTTP');
		}
		return response;
	}

	private async captcha(): Promise<string | undefined> {
		if (typeof this.env.AI?.run !== 'function') throw new SyncError('CAPTCHA_BINDING');
		const response = await this.request('/service/code?r=' + Math.random());
		if (!/^image\/png\b/i.test(response.headers.get('Content-Type') ?? '')) {
			await response.body?.cancel();
			throw new SyncError('INVALID_RESPONSE');
		}
		const bytes = await response.bytes().catch(() => {
			throw new SyncError('NETWORK', true);
		});
		const url = 'data:image/png;base64,' + btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
		let output: unknown;
		try {
			output = await this.env.AI.run(this.env.CAPTCHA_MODEL, {
				messages: [
					{
						role: 'user',
						content: [
							{ type: 'text', text: 'Transcribe the four letters or digits in this image. Preserve case. Output only those four characters.' },
							{ type: 'image_url', image_url: { url } },
						],
					},
				],
				temperature: 0,
				chat_template_kwargs: { enable_thinking: false },
				max_completion_tokens: 16,
			}, { signal: AbortSignal.timeout(20000) });
		} catch (error) {
			throw modelError(error);
		}
		const choice = recognition.safeParse(output).data?.choices[0];
		if (!choice) throw new SyncError('CAPTCHA_RESPONSE');
		if (choice.finish_reason && choice.finish_reason !== 'stop') return;
		return /^[a-zA-Z0-9]{4}$/.test(choice.message.content) ? choice.message.content : undefined;
	}

	async login(): Promise<void> {
		const { STUDENT_ID: username, STUDENT_PASSWORD: password, CAPTCHA_MODEL } = this.env;
		if (!username || !password || !CAPTCHA_MODEL) throw new SyncError('CONFIGURATION');
		this.token = '';
		let rejected = false;
		for (let attempt = 0; attempt < 3; attempt++) {
			const code = await this.captcha();
			if (!code) continue;
			const response = await this.request('/user/login.json', { username, password, code, redirect: BASE_URL });
			const login = await json(response).catch((error) => {
				if (!response.ok && error instanceof SyncError && error.code === 'INVALID_RESPONSE') throw new SyncError('LOGIN_UNKNOWN');
				throw error;
			});
			const { redirect, msg } = parse(envelope, login);
			const token = redirect && URL.parse(redirect, BASE_URL)?.searchParams.get('token');
			if (response.ok && token) {
				this.token = token;
				return;
			}
			if (/验证码|校验码|captcha|verification code/i.test(msg ?? '')) {
				rejected = true;
				continue;
			}
			if (/账[号户]|帐[号户]|用户名|学号|密码|password|username|credentials/i.test(msg ?? '')) throw new SyncError('CREDENTIALS');
			throw new SyncError('LOGIN_UNKNOWN');
		}
		throw new SyncError(rejected ? 'CAPTCHA' : 'CAPTCHA_UNREADABLE');
	}

	private async api<T>(path: string, fields: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
		if (!this.token) throw new SyncError('SESSION_EXPIRED');
		const response = await this.request(path, { platform: 'Android', version: '1.4.8', token: this.token, ...fields });
		const data = await json(response);
		const { result, msg, status } = parse(envelope, data);
		if (expired.test(msg ?? '')) throw new SyncError('SESSION_EXPIRED');
		if (status === false && /课程已(?:经)?结束/.test(msg ?? '')) throw new SyncError('COURSE_ENDED');
		return parse(schema, result ?? data);
	}

	async courses(): Promise<Course[]> {
		return (await this.api('/api/course/list.json', { type: '0' }, courses)).list;
	}

	async nodes(courseId: number): Promise<Course[]> {
		const { list } = await this.api('/api/course/chapter.json', { courseId: String(courseId) }, chapters);
		return list.flatMap(({ nodeList }) => (nodeList ?? []).filter((item) => item.tabFile === true).map(({ id, name }) => ({ id, name })));
	}

	async materials(nodeId: number, pageNumber: number): Promise<{ list: Material[]; pageCount: number }> {
		const { list, pageInfo } = await this.api('/api/node/material.json', { nodeId: String(nodeId), page: String(pageNumber) }, page);
		if (pageInfo.page !== undefined && pageInfo.page !== pageNumber) throw new SyncError('INVALID_RESPONSE');
		return { list, pageCount: pageInfo.pageCount };
	}
}
