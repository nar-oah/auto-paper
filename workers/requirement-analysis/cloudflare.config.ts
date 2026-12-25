import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "auto-paper-requirement-analysis",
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
			ANALYSIS_MODEL: bindings.text("@cf/google/gemma-4-26b-a4b-it"),
			AI: bindings.ai({
				dev: { remote: true },
			}),
			DB: bindings.d1({
				name: "auto-paper-db",
				id: "1b2c7d6f-3a1a-4f54-9d4e-d9de429315d2",
			}),
			FILES: bindings.r2({
				name: "auto-paper-files",
			}),
			ANALYSIS_QUEUE: bindings.queue({
				name: "auto-paper-requirement-analysis",
			}),
		},
		triggers: [
			triggers.queue({
				name: "auto-paper-requirement-analysis",
				maxBatchSize: 1,
				maxConcurrency: 1,
				maxRetries: 3,
				deadLetterQueue: "auto-paper-requirement-analysis-dlq",
			}),
			triggers.queue({
				name: "auto-paper-requirement-analysis-dlq",
				maxBatchSize: 1,
				maxConcurrency: 1,
				maxRetries: 3,
			}),
		],
	},
});
