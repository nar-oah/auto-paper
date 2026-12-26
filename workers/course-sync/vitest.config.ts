import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			miniflare: {
				bindings: {
					STUDENT_ID: "",
					STUDENT_PASSWORD: "",
					SESSION_KEY: "",
					TEST_MIGRATIONS: await readD1Migrations("../../migrations"),
				},
			},
		}),
	],
	test: { setupFiles: ["./test/setup.ts"] },
});
