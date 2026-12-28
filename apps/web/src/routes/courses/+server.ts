import { env } from 'cloudflare:workers';
import type { RequestHandler } from './$types';

const headers = { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' };

function failure(status: number, message: string) {
	return Response.json({ ok: false, error: { message } }, { status, headers });
}

export const POST: RequestHandler = async ({ request }) => {
	if (request.headers.get('Origin') !== new URL(request.url).origin)
		return failure(403, '请从课程页操作。');
	const init = {
		method: 'POST',
		headers: { 'Content-Type': request.headers.get('Content-Type') ?? '' },
		body: request.body,
		duplex: 'half' as const
	};
	try {
		const response = await env.COURSE_SYNC.fetch('https://course-sync/courses', init);
		return new Response(response.body, { status: response.status, headers });
	} catch {
		return failure(502, '无法确认课程是否已添加，请刷新核对后重试。');
	}
};
