import { defineConfig } from "vite-plus";
export default defineConfig({
	test: { environment: "node", include: ["verify/*.test.ts"], testTimeout: 30_000 },
});
