import { env } from "cloudflare:workers";

export default {
	fetch(): Response {
		return new Response(`Hello ${env.WORLD}!`);
	},
} satisfies ExportedHandler;
