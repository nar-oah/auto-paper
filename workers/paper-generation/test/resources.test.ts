import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

const host = "http://paper.internal";
const png = Uint8Array.from(
	atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	),
	(char) => char.charCodeAt(0),
);

function resources(...images: Array<string>) {
	return createExecutionContext().exports.PaperResources({ props: { images } });
}

it("streams only the four private font keys and declares the collection MIME type", async () => {
	const binding = resources();
	for (const name of ["simsun.ttc", "simhei.ttf", "times.ttf", "timesbd.ttf"]) {
		const path = "/fonts/" + name;
		expect((await binding.fetch(host + path)).status).toBe(404);
		await env.FILES.put("fonts/" + name, name);
		const response = await binding.fetch(host + path);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(
			name.endsWith(".ttc") ? "font/collection" : "font/ttf",
		);
		expect(response.headers.get("Cache-Control")).toContain("no-store");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("null");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(name);
	}
});

it("keeps image indices scoped to the exact assets for one render", async () => {
	const key = "papers/1/v1/论文/模型.png";
	await env.FILES.put(key, png);
	await env.FILES.put("fonts/secret.ttf", "private");
	await env.FILES.put("fonts/times.ttf", "private");
	const binding = resources(key);
	const image = await binding.fetch(host + "/images/0");
	expect(image.headers.get("Content-Type")).toBe("image/png");
	expect(new Uint8Array(await image.arrayBuffer())).toEqual(png);
	expect((await resources().fetch(host + "/images/0")).status).toBe(404);
	for (const url of [
		"https://paper.internal/images/0",
		"http://other.internal/images/0",
		host + "/" + key,
		host + "/fonts/secret.ttf",
		host + "/fonts/times.ttf?redirect=1",
		host + "/images/00",
		host + "/images/0?version=v2",
		host + "/images/1",
		host + "/images/-1",
		host + "/images/0/extra",
	]) {
		const response = await binding.fetch(url);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("");
	}
	expect((await binding.fetch(host + "/images/0", { method: "POST" })).status).toBe(404);
});

it("rejects missing, corrupt, mismatched and oversized image objects", async () => {
	await env.FILES.put("bad.png", "not an image");
	await env.FILES.put("wrong.jpg", png);
	await env.FILES.put("large.png", new Uint8Array(5 * 1024 * 1024 + 1));
	const binding = resources("missing.png", "bad.png", "wrong.jpg", "large.png");
	for (let i = 0; i < 4; i++) {
		expect((await binding.fetch(host + "/images/" + i)).status).toBe(404);
	}
});
