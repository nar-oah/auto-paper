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
const envelope = z.object({ msg: z.string().nullish(), redirect: z.string().nullish(), result: z.unknown().optional() });
const recognition = z.object({ response: z.string().trim().regex(/^[a-zA-Z0-9]{4}$/) });
const expired = /未登[录陆]|请(?:重新|先)?登[录陆]|(?:登[录陆]|会话|token).*(?:失效|过期|超时|无效|错误|expired|invalid)|(?:expired|invalid) token|not logged in/i;

export type Course = z.infer<typeof course>;
export type Material = z.infer<typeof material>;
export type Session = { token: string; jar: string };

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
		const response = await this.request('/service/code?r=' + Math.random());
		if (!/^image\/png\b/i.test(response.headers.get('Content-Type') ?? '')) {
			await response.body?.cancel();
			throw new SyncError('INVALID_RESPONSE');
		}
		const bytes = await response.bytes().catch(() => {
			throw new SyncError('NETWORK', true);
		});
		const url = 'data:image/png;base64,' + btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
		const output = await this.env.AI.run(this.env.CAPTCHA_MODEL, {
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
			max_tokens: 16,
		}).catch(() => {
			throw new SyncError('CAPTCHA_MODEL');
		});
		return recognition.safeParse(output).data?.response;
	}

	async login(): Promise<void> {
		const { STUDENT_ID: username, STUDENT_PASSWORD: password, CAPTCHA_MODEL } = this.env;
		if (!username || !password || !CAPTCHA_MODEL) throw new SyncError('CONFIGURATION');
		this.token = '';
		for (let attempt = 0; attempt < 3; attempt++) {
			const code = await this.captcha();
			if (!code) continue;
			const response = await this.request('/user/login.json', { username, password, code, redirect: BASE_URL });
			const { redirect, msg } = parse(envelope, await json(response));
			const token = redirect && URL.parse(redirect)?.searchParams.get('token');
			if (response.ok && token) {
				this.token = token;
				return;
			}
			if (/验证码|校验码|captcha|verification code/i.test(msg ?? '')) continue;
			if (/账[号户]|帐[号户]|用户名|学号|密码|password|username|credentials/i.test(msg ?? '')) throw new SyncError('CREDENTIALS');
			throw new SyncError('LOGIN_UNKNOWN');
		}
		throw new SyncError('CAPTCHA');
	}

	private async api<T>(path: string, fields: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
		if (!this.token) throw new SyncError('SESSION_EXPIRED');
		const response = await this.request(path, { platform: 'Android', version: '1.4.8', token: this.token, ...fields });
		const data = await json(response);
		const { result, msg } = parse(envelope, data);
		if (expired.test(msg ?? '')) throw new SyncError('SESSION_EXPIRED');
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
