import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	// The local Service Binding forwards the Web Worker’s request Host to Vite.
	server: { host: "127.0.0.1", port: 8787, strictPort: true, allowedHosts: ["course-sync"] },
	plugins: [
		cloudflare({
			persistState: { path: "../../.cloudflare/state" },
			remoteBindings: process.env.SYNC_REMOTE_AI === "1",
		}),
	],
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		rules: { eqeqeq: ["error", "always", { null: "ignore" }] },
		overrides: [
			{
				// Keep test fixtures scoped to the suites that use them.
				files: ["test/**"],
				rules: { "unicorn/consistent-function-scoping": "off" },
			},
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**", "scripts/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
});
