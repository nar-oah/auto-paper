import { z } from "zod";
import { SyncError } from "./errors";
import type { Session } from "./platform";

const encoder = new TextEncoder();
const sessionSchema = z.object({
	origin: z.string().min(1),
	token: z.string().min(1),
	jar: z.string().min(1),
});

export function secretBytes(secret: string) {
	const bytes = encoder.encode(secret);
	if (bytes.length < 32) {
		throw new SyncError("SESSION_KEY_INVALID");
	}
	return bytes;
}

async function sessionKey(secret: string) {
	const digest = await crypto.subtle.digest("SHA-256", secretBytes(secret));
	return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(
	secret: string,
	runId: string,
	session: Session & { origin: string },
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const encrypted = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: encoder.encode(runId) },
		await sessionKey(secret),
		encoder.encode(JSON.stringify(session)),
	);
	let binary = String.fromCharCode(...iv);
	for (const byte of new Uint8Array(encrypted)) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

export async function unseal(secret: string, runId: string, value: string) {
	const key = await sessionKey(secret);
	try {
		const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
		const decrypted = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(runId) },
			key,
			bytes.slice(12),
		);
		return sessionSchema.parse(JSON.parse(new TextDecoder().decode(decrypted)));
	} catch {
		throw new SyncError("SESSION_INVALID");
	}
}
