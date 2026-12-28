import { getPublicSuffix } from "tough-cookie";
import { z } from "zod";
import { SyncError } from "./errors";

export const platformIds = ["online", "labor", "publicWelfare"] as const;
export type PlatformId = (typeof platformIds)[number];

const labels = {
	online: "在线课程测评考试平台",
	labor: "劳动课程测评考试平台",
	publicWelfare: "公益课程平台",
};
const discovery = z.object({
	status: z.literal("success").optional(),
	data: z.record(z.string(), z.unknown()),
});

// Login credentials may only be sent to HTTPS origins from the school's links.
function platformOrigin(value: unknown) {
	if (typeof value !== "string" || !/^https:\/\/[^/\\\s]/i.test(value.trim())) {
		return null;
	}
	const url = URL.parse(value);
	if (
		!url ||
		url.username ||
		url.password ||
		url.port ||
		!z.regexes.domain.test(url.hostname) ||
		/\.(?:local|localhost|internal)$/.test(url.hostname) ||
		!getPublicSuffix(url.hostname, { ignoreError: true })
	) {
		return null;
	}
	return url.origin;
}

export async function discoverPlatforms(): Promise<Record<PlatformId, string | null>> {
	const url = new URL("https://api.microlink.io/");
	url.searchParams.set("url", "https://www.bjbuft.edu.cn/index.htm");
	url.searchParams.set("meta", "false");
	for (const id of platformIds) {
		url.searchParams.set(`data.${id}.selector`, `a:contains("${labels[id]}")`);
		url.searchParams.set(`data.${id}.attr`, "href");
	}
	try {
		const response = await fetch(url.href, {
			cache: "no-store",
			redirect: "manual",
			signal: AbortSignal.timeout(45_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new SyncError("PLATFORM_DISCOVERY", true);
		}
		const { data } = discovery.parse(await response.json());
		return {
			online: platformOrigin(data.online),
			labor: platformOrigin(data.labor),
			publicWelfare: platformOrigin(data.publicWelfare),
		};
	} catch {
		throw new SyncError("PLATFORM_DISCOVERY", true);
	}
}
