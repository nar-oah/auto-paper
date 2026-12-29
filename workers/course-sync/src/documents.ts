import { getPublicSuffix } from "tough-cookie";
import { SyncError } from "./errors";
import type { Material } from "./platform";

type Extension = "doc" | "docx";

export const MAX_FILE_SIZE = 16 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function downloadUrl(url: URL | null, origin: string): URL {
	const domain = getPublicSuffix(new URL(origin).hostname, { ignoreError: true });
	if (
		!url ||
		url.protocol !== "https:" ||
		!domain ||
		url.host !== "s3." + domain ||
		url.username ||
		url.password
	) {
		throw new SyncError("UNSAFE_DOWNLOAD_URL");
	}
	return url;
}

function suffix(name: string): string | undefined {
	return /\.([a-z][a-z0-9]*)$/i.exec(name.trim())?.[1].toLowerCase();
}

function pathSuffix(url: URL) {
	try {
		return suffix(decodeURIComponent(url.pathname));
	} catch {
		throw new SyncError("UNSAFE_DOWNLOAD_URL");
	}
}

export function wordExtension(
	fileName: string,
	uploadPath: string,
	origin: string,
): Extension | null {
	const name = suffix(fileName);
	const url = URL.parse(uploadPath);
	const path = url && pathSuffix(url);
	if ((!name && !path) || (name && path && name !== path)) {
		throw new SyncError("FILE_TYPE_UNKNOWN");
	}
	const extension = path ?? name;
	if (extension !== "doc" && extension !== "docx") {
		return null;
	}
	downloadUrl(url, origin);
	return extension;
}

async function readFile(response: Response): Promise<Uint8Array> {
	const length = Number(response.headers.get("Content-Length"));
	const mime = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
	if (
		length > MAX_FILE_SIZE ||
		!response.body ||
		/^(text\/html|application\/(json|pdf)|video\/|image\/)/.test(mime ?? "")
	) {
		await response.body?.cancel();
		throw new SyncError(length > MAX_FILE_SIZE ? "FILE_TOO_LARGE" : "INVALID_FILE");
	}

	// The length header may be absent, compressed or inaccurate.
	let bytes = new Uint8Array(length > 0 ? length : 0);
	let size = 0;
	// oxlint-disable-next-line typescript/no-unsafe-assignment -- Fetch bodies stream bytes, but workerd declares ReadableStream<any>.
	const body: ReadableStream<Uint8Array> = response.body;
	for await (const chunk of body) {
		const end = size + chunk.byteLength;
		if (end > MAX_FILE_SIZE) {
			throw new SyncError("FILE_TOO_LARGE");
		}
		if (end > bytes.length) {
			const larger = new Uint8Array(Math.min(MAX_FILE_SIZE, Math.max(end, bytes.length * 2)));
			larger.set(bytes);
			bytes = larger;
		}
		bytes.set(chunk, size);
		size = end;
	}
	if (!size) {
		throw new SyncError("INVALID_FILE");
	}
	return bytes.subarray(0, size);
}

async function download(uploadPath: string, extension: Extension, origin: string) {
	let url = downloadUrl(URL.parse(uploadPath), origin);
	const signal = AbortSignal.timeout(30_000);
	for (let redirects = 0; ; redirects++) {
		const path = pathSuffix(url);
		if (path && path !== extension) {
			throw new SyncError("FILE_TYPE_UNKNOWN");
		}

		// The bucket checks the referring site. Never send session headers or a page URL.
		const response = await fetch(url.href, {
			headers: { Referer: origin + "/" },
			redirect: "manual",
			signal,
			cache: "no-store",
		});
		if (response.status === 200) {
			return readFile(response);
		}
		await response.body?.cancel();
		if (REDIRECTS.has(response.status)) {
			const location = response.headers.get("Location");
			if (!location || redirects >= 2) {
				throw new SyncError("DOWNLOAD_REDIRECT");
			}
			url = downloadUrl(URL.parse(location, url), origin);
		} else if (response.status === 408 || response.status === 429 || response.status >= 500) {
			throw new SyncError("DOWNLOAD_UNAVAILABLE", true);
		} else {
			throw new SyncError("DOWNLOAD_REJECTED");
		}
	}
}

export async function documentHash(bytes: Uint8Array) {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const sha256 = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return { digest, sha256 };
}

export async function storeDocument(
	bucket: R2Bucket,
	courseId: number,
	nodeId: number,
	material: Material,
	extension: Extension,
	origin: string,
) {
	const bytes = await download(material.uploadPath, extension, origin).catch((error: unknown) => {
		throw error instanceof SyncError ? error : new SyncError("DOWNLOAD_NETWORK", true);
	});
	return saveDocument(bucket, courseId, nodeId, material.id, extension, bytes);
}

export async function saveDocument(
	bucket: R2Bucket,
	courseId: number,
	nodeId: number,
	materialId: number,
	extension: Extension,
	bytes: Uint8Array,
) {
	const { digest, sha256 } = await documentHash(bytes);
	const key = `requirements/${courseId}/${nodeId}/${materialId}/${sha256}.${extension}`;
	try {
		if (!(await bucket.head(key))) {
			await bucket.put(key, bytes, {
				sha256: digest,
				onlyIf: new Headers({ "If-None-Match": "*" }),
			});
		}
	} catch {
		throw new SyncError("R2_WRITE", true);
	}
	return { key, sha256, size: bytes.byteLength };
}
