import { WorkerEntrypoint } from "cloudflare:workers";
import { imageDimensions } from "@auto-paper/paper-source/images";

const fontTypes = new Map([
	["fonts/simsun.ttc", "font/collection"],
	["fonts/simhei.ttf", "font/ttf"],
	["fonts/times.ttf", "font/ttf"],
	["fonts/timesbd.ttf", "font/ttf"],
]);

const missing = () => new Response(null, { status: 404 });

// This capability is scoped to the images of a single validated paper version.
export class PaperResources extends WorkerEntrypoint<Env, { images: Array<string> }> {
	override async fetch(request: Request) {
		const url = new URL(request.url);

		if (request.method !== "GET" || url.origin !== "http://paper.internal" || url.search) {
			return missing();
		}
		const key = url.pathname.slice(1);
		const headers = new Headers({
			"Cache-Control": "private, no-store",
			"Access-Control-Allow-Origin": "null",
			"X-Content-Type-Options": "nosniff",
		});
		const font = fontTypes.get(key);
		if (font) {
			const file = await this.env.FILES.get(key);
			if (!file) {
				return missing();
			}
			headers.set(
				"Content-Type",
				file.httpMetadata?.contentType === "font/ttf" ? "font/ttf" : font,
			);
			return new Response(file.body, { headers });
		}
		const index = /^images\/(0|[1-9]\d*)$/.exec(key);
		const path = index && this.ctx.props.images[Number(index[1])];
		if (!path) {
			return missing();
		}
		const file = await this.env.FILES.get(path);
		if (!file || file.size > 5 * 1024 * 1024) {
			return missing();
		}
		const bytes = await file.arrayBuffer();
		const dimensions = imageDimensions(path, bytes);
		if (!dimensions) {
			return missing();
		}
		headers.set("Content-Type", dimensions.type === "png" ? "image/png" : "image/jpeg");
		return new Response(bytes, { headers });
	}
}
