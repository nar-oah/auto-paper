import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			miniflare: {
				bindings: { TEST_MIGRATIONS: await readD1Migrations("../../migrations") },
			},
		}),
	],
	test: {
		css: { include: [/.+/] },
		include: ["test/**/*.test.ts"],
		setupFiles: ["./test/setup.ts"],
	},
});
