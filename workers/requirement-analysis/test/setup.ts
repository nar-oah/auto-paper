import { applyD1Migrations, reset } from "cloudflare:test";
import type { D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vite-plus/test";

declare global {
	namespace Cloudflare {
		interface Env {
			TEST_MIGRATIONS: Array<D1Migration>;
		}
	}
}

beforeEach(async () => {
	await reset();
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
