import { strToU8, zipSync } from "fflate";

export function archive(
	files: Record<string, Uint8Array>,
	courses: Array<{ courseId: number; fileName: string; title?: string; version?: string }>,
	name: string,
) {
	files["manifest.json"] = strToU8(JSON.stringify({ courses }, null, 2));
	return new Response(zipSync(files, { level: 0 }), {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="${name}"`,
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
