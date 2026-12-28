import { env } from 'cloudflare:workers';

const base = 'https://paper-management';

type PaperState = {
	courseId: number;
	submitted: boolean;
	submittedAt: string | null;
	paper: {
		version: string;
		title: string;
		fileName: string;
		uploadedAt: string;
		pdfReady: boolean;
	} | null;
};

export async function loadPaperStates() {
	const response = await env.PAPER_MANAGEMENT.fetch(base + '/papers');
	const result = await response.json<{ ok: boolean; data: PaperState[] }>();
	if (!response.ok || !result.ok || !Array.isArray(result.data)) return null;
	return new Map(result.data.map((state) => [state.courseId, state]));
}

function failure(status: number, message: string) {
	return Response.json(
		{ ok: false, error: { message } },
		{ status, headers: { 'Cache-Control': 'private, no-store' } }
	);
}

export async function paperRequest(
	request: Request,
	resource: 'paper' | 'submission' | 'requirements.zip' | 'generate' | 'pdf',
	id?: string
) {
	const { method } = request;
	if (method !== 'GET' && request.headers.get('Origin') !== new URL(request.url).origin)
		return failure(403, '请从课程页操作。');
	if (
		resource !== 'requirements.zip' &&
		(!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
	)
		return failure(400, '无效的课程编号。');

	const path = resource === 'requirements.zip' ? '/requirements.zip' : `/courses/${id}/${resource}`;
	const generation = resource === 'generate' || resource === 'pdf';
	const headers = new Headers();
	for (const name of generation
		? ['X-Confirm-Paper', 'X-Paper-Batch']
		: ['Content-Type', 'X-Confirm-Paper']) {
		const value = request.headers.get(name);
		if (value) headers.set(name, value);
	}
	try {
		// The local binding uses Node fetch, which requires duplex for streamed request bodies.
		const init = { method, headers, body: request.body, duplex: 'half' as const };
		const response = generation
			? await env.PAPER_GENERATION.fetch('https://paper-generation' + path, { method, headers })
			: await env.PAPER_MANAGEMENT.fetch(base + path, init);
		const resultHeaders = new Headers({
			'Cache-Control': 'private, no-store',
			'X-Content-Type-Options': 'nosniff'
		});
		for (const name of [
			'Content-Type',
			'Content-Disposition',
			'X-Skipped-Courses',
			'X-Empty-Courses'
		]) {
			const value = response.headers.get(name);
			if (value) resultHeaders.set(name, value);
		}
		return new Response(response.body, { status: response.status, headers: resultHeaders });
	} catch {
		return failure(
			502,
			generation
				? '无法连接论文生成服务，请刷新核对状态后重试。'
				: '无法连接论文管理服务，请刷新核对状态后重试。'
		);
	}
}
