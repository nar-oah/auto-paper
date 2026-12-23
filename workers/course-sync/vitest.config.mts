import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.jsonc' },
			remoteBindings: false,
			miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations('./migrations') } },
		}),
	],
	test: { setupFiles: ['./test/setup.ts'] },
});
