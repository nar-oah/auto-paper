import { CookieJar } from "tough-cookie";
import { z } from "zod";
import { assessmentPath, readPage } from "./assessment";
import type { Assessment, AssessmentKind } from "./assessment";
import { SyncError } from "./errors";

const BASE_URL = "https://canvards.taiskeji.com";
const integer = z
	.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
	.pipe(z.int().nonnegative());
const id = integer.pipe(z.number().positive());
const course = z.object({ id, name: z.string() });
const courses = z.object({ list: z.array(course) });
const node = course.extend({
	tabFile: z.unknown().optional(),
	tabExam: z.unknown().optional(),
	tabWork: z.unknown().optional(),
});
const chapters = z.object({ list: z.array(z.object({ nodeList: z.array(node).nullish() })) });
const assessmentList = z.object({
	list: z.array(
		z.object({
			id,
			title: z.string(),
			courseId: id.nullish(),
			nodeId: id.nullish(),
			url: z.string().nullish(),
			flag: z
				.union([
					z.int(),
					z
						.string()
						.regex(/^-?\d+$/)
						.transform(Number)
						.pipe(z.int()),
				])
				.nullish(),
		}),
	),
	pageInfo: z.object({ pageCount: integer }).nullish(),
});
const material = z.object({
	id,
	name: z.string(),
	fileName: z
		.string()
		.nullish()
		.transform((value) => value ?? ""),
	uploadPath: z
		.string()
		.nullish()
		.transform((value) => value ?? ""),
});
const page = z.object({
	list: z.array(material),
	pageInfo: z.object({
		pageCount: integer,
		page: id.optional(),
		pageSize: integer.optional(),
		recordsCount: integer.optional(),
	}),
});
const envelope = z.object({
	_code: z.unknown().optional(),
	status: z.unknown().optional(),
	msg: z.string().nullish(),
	redirect: z.string().nullish(),
	result: z.unknown().optional(),
});
const recognition = z.object({
	choices: z
		.array(
			z.object({
				message: z.object({ content: z.string().trim() }),
				finish_reason: z.string().optional(),
			}),
		)
		.min(1),
});
const expired =
	/未登[录陆]|请(?:重新|先)?登[录陆]|(?:登[录陆]|会话|token).*(?:失效|过期|超时|无效|错误|expired|invalid)|(?:expired|invalid) token|not logged in/i;

export type Course = z.infer<typeof course>;
export type Source = Course & { kind: "material" | AssessmentKind };
export type Material = z.infer<typeof material>;
export type Session = { token: string; jar: string };

// Workers AI prefixes binding errors with an internal code. Never propagate the upstream body.
function modelError(error: unknown): SyncError {
	if (error instanceof SyntaxError) {
		return new SyncError("CAPTCHA_RESPONSE");
	}
	const message = error instanceof Error ? error.message : "";
	const internalCode =
		error && typeof error === "object" && "internalCode" in error ? error.internalCode : undefined;
	const code =
		typeof internalCode === "number" ? internalCode : Number(/^(\d{4}):/.exec(message)?.[1]);
	if (code === 3036) {
		return new SyncError("CAPTCHA_QUOTA");
	}
	if (code === 3040) {
		return new SyncError("CAPTCHA_BUSY");
	}
	if ([5004, 3003, 3006].includes(code)) {
		return new SyncError("CAPTCHA_INPUT");
	}
	if ([5007, 3042, 5028].includes(code)) {
		return new SyncError("CAPTCHA_UNAVAILABLE");
	}
	if ([5016, 5018, 3023, 3041, 5035].includes(code)) {
		return new SyncError("CAPTCHA_ACCESS");
	}
	if (code === 3007 || code === 3008 || (error instanceof Error && error.name === "TimeoutError")) {
		return new SyncError("CAPTCHA_TIMEOUT");
	}
	const reference = /\binternal error; reference = ([a-z0-9]{24})\b/.exec(message)?.[1];
	if (reference) {
		console.warn("CAPTCHA_MODEL", { reference });
	}
	return new SyncError("CAPTCHA_MODEL");
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
	const result = schema.safeParse(data);
	if (!result.success) {
		throw new SyncError("INVALID_RESPONSE");
	}
	return result.data;
}

function checkResponse(data: unknown) {
	const response = parse(envelope, data);
	const { msg, status } = response;
	if (expired.test(msg ?? "")) {
		throw new SyncError("SESSION_EXPIRED");
	}
	if (status === false && /课程已(?:经)?结束/.test(msg ?? "")) {
		throw new SyncError("COURSE_ENDED");
	}
	return response;
}

// oxlint-disable-next-line quality/no-unknown-returns -- Each endpoint validates its own response schema.
async function json(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new SyncError("INVALID_RESPONSE");
		}
		throw new SyncError("NETWORK", true);
	}
}

export class Platform {
	private readonly jar: CookieJar;
	private token: string;

	constructor(
		private readonly env: Env,
		session?: Session,
	) {
		this.jar = session ? CookieJar.deserializeSync(session.jar) : new CookieJar();
		this.token = session?.token ?? "";
	}

	async session(): Promise<Session> {
		if (!this.token) {
			throw new SyncError("SESSION_EXPIRED");
		}
		return { token: this.token, jar: JSON.stringify(this.jar.serializeSync()) };
	}

	private async request(
		path: string,
		fields?: Record<string, string> | string,
		headers: Record<string, string> = {},
	): Promise<Response> {
		const url = BASE_URL + path;
		const cookie = this.jar.getCookieStringSync(url);
		let body: FormData | string | undefined;
		if (typeof fields === "string") {
			body = fields;
		} else if (fields) {
			body = new FormData();
			for (const [key, value] of Object.entries(fields)) {
				body.append(key, value);
			}
		}
		// Do not forward credentials or session cookies to a redirect target.
		const response = await fetch(url, {
			method: body ? "POST" : "GET",
			headers: cookie ? { ...headers, Cookie: cookie } : headers,
			body,
			redirect: "manual",
			cache: "no-store",
			signal: AbortSignal.timeout(15_000),
		}).catch(() => {
			throw new SyncError("NETWORK", true);
		});
		for (const header of response.headers.getSetCookie()) {
			this.jar.setCookieSync(header, url, { ignoreError: true });
		}
		if (path === "/user/login.json" && [400, 401, 403].includes(response.status)) {
			return response;
		}
		if (!response.ok) {
			await response.body?.cancel();
			const status = response.status;
			if (
				path.startsWith("/api/") &&
				(status === 401 ||
					status === 403 ||
					/\/user\/login/.test(response.headers.get("Location") ?? ""))
			) {
				throw new SyncError("SESSION_EXPIRED");
			}
			if (status === 408 || status === 429 || status >= 500) {
				throw new SyncError("NETWORK", true);
			}
			throw new SyncError("PLATFORM_HTTP");
		}
		return response;
	}

	private async captcha(): Promise<string | undefined> {
		if (typeof this.env.AI?.run !== "function") {
			throw new SyncError("CAPTCHA_BINDING");
		}
		const response = await this.request("/service/code?r=" + Math.random());
		if (!/^image\/png\b/i.test(response.headers.get("Content-Type") ?? "")) {
			await response.body?.cancel();
			throw new SyncError("INVALID_RESPONSE");
		}
		const bytes = await response.bytes().catch(() => {
			throw new SyncError("NETWORK", true);
		});
		const url =
			"data:image/png;base64," +
			btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
		let output: unknown;
		try {
			output = await this.env.AI.run(
				this.env.CAPTCHA_MODEL,
				{
					messages: [
						{
							role: "user",
							content: [
								{
									type: "text",
									text: "Transcribe the four letters or digits in this image. Preserve case. Output only those four characters.",
								},
								{ type: "image_url", image_url: { url } },
							],
						},
					],
					temperature: 0,
					chat_template_kwargs: { enable_thinking: false },
					max_completion_tokens: 16,
				},
				{ signal: AbortSignal.timeout(20_000) },
			);
		} catch (error) {
			throw modelError(error);
		}
		const choice = recognition.safeParse(output).data?.choices[0];
		if (!choice) {
			throw new SyncError("CAPTCHA_RESPONSE");
		}
		if (choice.finish_reason && choice.finish_reason !== "stop") {
			return;
		}
		return /^[a-zA-Z0-9]{4}$/.test(choice.message.content) ? choice.message.content : undefined;
	}

	async login(): Promise<void> {
		const { STUDENT_ID: username, STUDENT_PASSWORD: password, CAPTCHA_MODEL } = this.env;
		if (!username || !password || !CAPTCHA_MODEL) {
			throw new SyncError("CONFIGURATION");
		}
		this.token = "";
		let rejected = false;
		for (let attempt = 0; attempt < 3; attempt++) {
			const code = await this.captcha();
			if (!code) {
				continue;
			}
			const response = await this.request("/user/login.json", {
				username,
				password,
				code,
				redirect: BASE_URL,
			});
			const login = await json(response).catch((error: unknown) => {
				if (!response.ok && error instanceof SyncError && error.code === "INVALID_RESPONSE") {
					throw new SyncError("LOGIN_UNKNOWN");
				}
				throw error;
			});
			const { redirect, msg } = parse(envelope, login);
			const token = redirect && URL.parse(redirect, BASE_URL)?.searchParams.get("token");
			if (response.ok && token) {
				this.token = token;
				return;
			}
			if (/验证码|校验码|captcha|verification code/i.test(msg ?? "")) {
				rejected = true;
				continue;
			}
			if (/账[号户]|帐[号户]|用户名|学号|密码|password|username|credentials/i.test(msg ?? "")) {
				throw new SyncError("CREDENTIALS");
			}
			throw new SyncError("LOGIN_UNKNOWN");
		}
		throw new SyncError(rejected ? "CAPTCHA" : "CAPTCHA_UNREADABLE");
	}

	private async api<T>(
		path: string,
		fields: Record<string, string>,
		schema: z.ZodType<T>,
	): Promise<T> {
		if (!this.token) {
			throw new SyncError("SESSION_EXPIRED");
		}
		const response = await this.request(path, {
			platform: "Android",
			version: "1.4.8",
			token: this.token,
			...fields,
		});
		const data = await json(response);
		const { result, msg, status, _code } = checkResponse(data);
		if (
			(path === "/api/node/exam.json" || path === "/api/node/work.json") &&
			((status !== undefined && status !== true) ||
				(_code !== undefined && _code !== 0 && _code !== "0"))
		) {
			if (/未开始|未开放|未到.*时间/.test(msg ?? "")) {
				throw new SyncError("ASSESSMENT_NOT_OPEN");
			}
			throw new SyncError("INVALID_RESPONSE");
		}
		return parse(schema, result ?? data);
	}

	async courses(): Promise<Array<Course>> {
		return (await this.api("/api/course/list.json", { type: "0" }, courses)).list;
	}

	async nodes(courseId: number): Promise<Array<Source>> {
		const { list } = await this.api(
			"/api/course/chapter.json",
			{ courseId: String(courseId) },
			chapters,
		);
		const sources: Array<Source> = [];
		for (const chapter of list) {
			for (const { id, name, tabFile, tabExam, tabWork } of chapter.nodeList ?? []) {
				if (tabFile === true) {
					sources.push({ id, name, kind: "material" });
				}
				if (tabExam === true) {
					sources.push({ id, name, kind: "exam" });
				}
				if (tabWork === true) {
					sources.push({ id, name, kind: "work" });
				}
			}
		}
		return sources;
	}

	async materials(
		nodeId: number,
		pageNumber: number,
	): Promise<{ list: Array<Material>; pageCount: number }> {
		const { list, pageInfo } = await this.api(
			"/api/node/material.json",
			{ nodeId: String(nodeId), page: String(pageNumber) },
			page,
		);
		if (pageInfo.page !== undefined && pageInfo.page !== pageNumber) {
			throw new SyncError("INVALID_RESPONSE");
		}
		return { list, pageCount: pageInfo.pageCount };
	}

	async assessments(
		kind: AssessmentKind,
		nodeId: number,
		courseId: number,
	): Promise<Array<Assessment>> {
		const { list, pageInfo } = await this.api(
			"/api/node/" + kind + ".json",
			{ nodeId: String(nodeId) },
			assessmentList,
		);
		if (pageInfo && pageInfo.pageCount > 1) {
			throw new SyncError("ASSESSMENT_PAGINATION");
		}
		return list.map((item) => {
			if (
				(item.nodeId != null && item.nodeId !== nodeId) ||
				(item.courseId != null && item.courseId !== courseId)
			) {
				throw new SyncError("INVALID_RESPONSE");
			}
			// The link contains the paper ID, distinct from the row ID, and may also contain a token.
			const ref = item.url ? URL.parse(item.url, BASE_URL)?.searchParams.get(kind + "Id") : null;
			return {
				id: item.id,
				name: item.title,
				kind,
				nodeId,
				courseId,
				flag: item.flag,
				assessmentId: id.safeParse(ref).data ?? null,
			};
		});
	}

	async assessmentContent(
		task: Assessment,
		onStart: (assessmentId: number) => Promise<void>,
	): Promise<string> {
		if (!this.token) {
			throw new SyncError("SESSION_EXPIRED");
		}
		if (task.flag !== 0 && task.flag !== 1) {
			throw new SyncError("ASSESSMENT_NOT_AVAILABLE");
		}
		if (!task.assessmentId) {
			throw new SyncError("INVALID_RESPONSE");
		}
		const entry = new URL("/api/" + task.kind + ".json", BASE_URL);
		entry.searchParams.set("nodeId", String(task.nodeId));
		entry.searchParams.set(task.kind + "Id", String(task.assessmentId));
		entry.searchParams.set("token", this.token);
		const detail = async (paperPath?: string) => {
			const path = entry.pathname + entry.search;
			const response = paperPath
				? await this.request(paperPath)
				: task.kind === "exam"
					? await this.request(path, "{}", { "Content-Type": "application/json; charset=utf-8" })
					: await this.request(path, {});
			const body = await response.text().catch(() => {
				throw new SyncError("NETWORK", true);
			});
			if (/^\s*[[{]/.test(body)) {
				checkResponse(await json(new Response(body)));
				throw new SyncError("INVALID_RESPONSE");
			}
			return readPage(body, this.token);
		};
		const landing = await detail();
		if (landing.content) {
			return landing.content;
		}
		if (task.flag === 1) {
			throw new SyncError("IN_PROGRESS_NO_PROMPT");
		}
		if (!landing.startHref) {
			throw new SyncError("START_BUTTON_MISSING");
		}
		const start = assessmentPath(landing.startHref, entry, task, true);

		// This GET changes school state. Never replay it after an ambiguous response.
		await onStart(task.assessmentId);
		const data = await this.request(start, undefined, {
			Accept: "application/json, text/javascript, */*; q=0.01",
			"X-Requested-With": "XMLHttpRequest",
		})
			.then(json)
			.catch((error: unknown) => {
				if (error instanceof SyncError && error.code === "SESSION_EXPIRED") {
					throw error;
				}
				throw new SyncError("START_OUTCOME_UNKNOWN");
			});
		const { status, _code, result } = checkResponse(data);
		if (status !== true || (_code != null && _code !== 0 && _code !== "0")) {
			throw new SyncError(status === false ? "START_REJECTED" : "START_OUTCOME_UNKNOWN");
		}
		const link = z.object({ url: z.string() }).safeParse(result).data?.url;
		if (link?.trim()) {
			const paper = await detail(assessmentPath(link, entry, task, false));
			if (paper.content) {
				return paper.content;
			}
		}
		const paper = await detail();
		if (!paper.content) {
			throw new SyncError("PROMPT_NOT_FOUND");
		}
		return paper.content;
	}
}
