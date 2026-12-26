export function success(data: unknown, status = 200) {
	return Response.json({ ok: true, data }, { status, headers: { "Cache-Control": "no-store" } });
}

export function failure(status: number, code: string, message?: string) {
	return Response.json(
		{ ok: false, error: { code, message } },
		{ status, headers: { "Cache-Control": "no-store" } },
	);
}

export function methodNotAllowed(allow: string) {
	const response = failure(405, "METHOD_NOT_ALLOWED");
	response.headers.set("Allow", allow);
	return response;
}
