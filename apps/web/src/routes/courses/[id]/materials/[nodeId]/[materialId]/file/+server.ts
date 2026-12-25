import { env } from 'cloudflare:workers';
import type { RequestHandler } from './$types';

function downloadError(status: number, message: string) {
	return new Response(message, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export const GET: RequestHandler = async ({ params }) => {
	const { id, nodeId, materialId } = params;
	const valid = [id, nodeId, materialId].every(
		(value) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
	);
	if (!valid) return downloadError(400, '无效的文档地址。');

	try {
		const file = await env.COURSE_SYNC.fetch(
			`https://course-sync/courses/${id}/materials/${nodeId}/${materialId}/file`
		);
		if (
			!file.ok ||
			!file.body ||
			!file.headers.get('Content-Disposition')?.startsWith('attachment;')
		) {
			await file.body?.cancel();
			if (file.status === 404) return downloadError(404, '文档原件不存在或尚未下载。');
			const status = file.status >= 400 && file.status < 500 ? file.status : 502;
			return downloadError(status, '无法下载文档，请稍后重试。');
		}

		const headers = new Headers({
			'Cache-Control': 'private, no-store',
			'X-Content-Type-Options': 'nosniff'
		});
		for (const name of ['Content-Type', 'Content-Disposition', 'Content-Length']) {
			const value = file.headers.get(name);
			if (value) headers.set(name, value);
		}
		return new Response(file.body, { headers });
	} catch {
		return downloadError(502, '无法下载文档，请稍后重试。');
	}
};
