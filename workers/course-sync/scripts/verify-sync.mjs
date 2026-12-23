import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { unstable_startWorker } from 'wrangler';

function wrangler(...args) {
	return JSON.parse(execFileSync('wrangler', [...args, '--json'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }));
}

function restBinding() {
	const { accounts } = wrangler('whoami');
	const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.length === 1 ? accounts[0].id : undefined);
	if (!account) throw new Error('ACCOUNT_REQUIRED');
	const { token } = wrangler('auth', 'token');
	if (!token) throw new Error('AUTH');
	return {
		type: 'fetcher',
		async fetcher(request) {
			const { model, input } = await request.json();
			const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`;
			return fetch(url, {
				method: 'POST',
				headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
				body: JSON.stringify(input),
				redirect: 'error',
				signal: AbortSignal.timeout(20000),
			});
		},
	};
}

async function verify() {
	const rest = process.argv.includes('--rest');
	const serve = process.argv.includes('--serve');
	console.log('Workers AI', rest ? 'REST' : 'Binding');
	const worker = await unstable_startWorker({
		config: './wrangler.jsonc',
		envFiles: [process.env.SCHOOL_VARS ?? '.dev.vars'],
		dev: { server: { hostname: '127.0.0.1', port: serve ? 8787 : 0 }, watch: false, inspector: false, ...(rest && { remote: false }) },
		...(rest && { entrypoint: './scripts/rest-worker.mjs', bindings: { LOCAL_AI: restBinding() } }),
	});
	try {
		await worker.ready;
		if (serve) {
			console.log('本地服务已启动', (await worker.url).origin);
			await new Promise((resolve) => {
				process.once('SIGINT', resolve);
				process.once('SIGTERM', resolve);
			});
			return true;
		}
		const request = async (path, method = 'GET') => {
			const response = await worker.fetch(new URL(path, await worker.url), { method });
			const body = await response.json();
			if (!body.ok) throw new Error(body.error.code);
			return body.data;
		};
		const { id } = await request('/sync', 'POST');
		const deadline = Date.now() + 30 * 60 * 1000;
		let progress;
		while (Date.now() < deadline) {
			await delay(2000);
			const run = await request('/sync/' + id);
			const { status, totalCourses, processedCourses, succeededCourses, failedCourses, error } = run;
			const summary = JSON.stringify({ status, totalCourses, processedCourses, succeededCourses, failedCourses, error });
			if (progress !== summary) console.log(summary);
			progress = summary;
			if (status === 'running') continue;
			const errors = await request('/sync/' + id + '/errors');
			console.log('课程与错误码', [...new Set(errors.map(({ courseId, code }) => `${courseId ?? '-'} ${code}`))]);
			if (status !== 'succeeded') return false;
			const courses = await request('/courses');
			console.log('课程数', courses.length, '候选附件数', courses.reduce((sum, c) => sum + c.candidateCount, 0));
			return courses.length === totalCourses && courses.every((c) => c.lastRunId === id && c.syncStatus === 'succeeded');
		}
		console.error('等待同步超时');
		return false;
	} finally {
		await worker.dispose();
	}
}

try {
	if (!(await verify())) process.exitCode = 1;
} catch (error) {
	const known = ['ACCOUNT_REQUIRED', 'AUTH', 'SYNC_IN_PROGRESS', 'QUEUE_SEND', 'INTERNAL'];
	console.error('联调未完成，请检查 Wrangler 授权、本地迁移和运行中的批次。', known.includes(error.message) ? error.message : '');
	process.exitCode = 1;
}
