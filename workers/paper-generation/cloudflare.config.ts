import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "auto-paper-paper-generation",
		compatibilityDate: "2026-12-17",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		workersDev: false,
		previewUrls: false,
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		env: {
			DB: bindings.d1({
				name: "auto-paper-db",
				id: "1b2c7d6f-3a1a-4f54-9d4e-d9de429315d2",
			}),
			FILES: bindings.r2({ name: "auto-paper-files" }),
			BROWSER: bindings.browser(),
		},
	},
});
