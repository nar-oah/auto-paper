import { describe, expect, it } from "vite-plus/test";
import { seal, unseal } from "../src/session";

describe("临时会话", () => {
	const key = crypto.randomUUID();
	const session = { origin: "https://school.example", token: "mock-token", jar: '{"cookies":[]}' };

	it("每次使用独立随机 IV，密文仅能在对应批次解密", async () => {
		const ciphertext = await seal(key, "a", session);
		expect(ciphertext).not.toContain(session.token);
		expect(ciphertext).not.toContain(session.jar);
		expect(await seal(key, "a", session)).not.toBe(ciphertext);
		expect(await unseal(key, "a", ciphertext)).toEqual(session);
		await expect(unseal(key, "b", ciphertext)).rejects.toThrow("SESSION_INVALID");
		await expect(unseal(crypto.randomUUID(), "a", ciphertext)).rejects.toThrow("SESSION_INVALID");
		await expect(unseal(key, "a", ciphertext.slice(0, -4))).rejects.toThrow("SESSION_INVALID");
		await expect(seal("short", "a", session)).rejects.toThrow("SESSION_KEY_INVALID");
	});
});
