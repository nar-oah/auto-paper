import { SyncError } from "./errors";

export type AssessmentKind = "exam" | "work";
export type Assessment = {
	id: number;
	name: string;
	kind: AssessmentKind;
	courseId: number;
	nodeId: number;
	assessmentId: number | null;
	flag: number | null | undefined;
};

function decode(value: string) {
	const entities: Record<string, string> = {
		nbsp: " ",
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
	};
	return value.replaceAll(
		/&(nbsp|amp|lt|gt|quot|apos|#(?:x[\da-f]+|\d+));/gi,
		(match, name: string) => {
			if (!name.startsWith("#")) {
				return entities[name.toLowerCase()];
			}
			const cp =
				name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
			return cp > 0 && cp <= 0x10_ff_ff ? String.fromCodePoint(cp) : match;
		},
	);
}

// Navigation is limited to this task's start and paper pages. Never follow a form action.
export function assessmentPath(link: string, entry: URL, task: Assessment, start: boolean) {
	const url = URL.parse(link, entry);
	const path = "/api/" + task.kind;
	const allowed = start
		? [path + "/start.json", path + "/start"]
		: [path + ".json", path, path + "/index.json", path + "/index"];
	if (
		!url ||
		url.origin !== entry.origin ||
		url.username ||
		url.password ||
		!allowed.includes(url.pathname)
	) {
		throw new SyncError(start ? "INVALID_START_URL" : "INVALID_PAPER_URL");
	}
	const ids = {
		nodeId: task.nodeId,
		[task.kind + "Id"]: task.assessmentId,
		courseId: task.courseId,
	};
	for (const [key, expected] of Object.entries(ids)) {
		const values = url.searchParams.getAll(key);
		if (start && key !== "courseId" && !values.length) {
			throw new SyncError("INCOMPLETE_START_URL");
		}
		if (values.some((value) => value !== String(expected))) {
			throw new SyncError("TARGET_MISMATCH");
		}
	}
	return url.pathname + url.search;
}

const html = (value: string) =>
	new Response(value, { headers: { "Content-Type": "text/html; charset=utf-8" } });

export async function readPage(body: string, token: string) {
	let startHref = "";
	const cleaned = await new HTMLRewriter()
		.on("#start-btn", {
			element(el) {
				startHref = decode(el.getAttribute("href") ?? "").trim();
			},
		})
		.on("script, style, noscript, input, textarea, select, button, template", {
			element(el) {
				el.remove();
			},
		})
		.on("br, p, div, li, tr, h1, h2, h3, h4", {
			element(el) {
				el.before("\n");
				el.after("\n");
			},
		})
		.on("td, th", {
			element(el) {
				el.before(" ");
			},
		})
		.transform(html(body))
		.text();
	if (startHref) {
		return { startHref, content: "" };
	}

	// Read only the question after removing controls and inserting the paragraph breaks.
	const parts: Array<string> = [];
	await new HTMLRewriter()
		.on(".topic-item .content, form .content", {
			text(chunk) {
				parts.push(chunk.text);
			},
		})
		.transform(html(cleaned))
		.text();
	const content = decode(parts.join(""))
		.replaceAll(token, "[REDACTED]")
		.replaceAll(encodeURIComponent(token), "[REDACTED]")
		.replaceAll(/([?&](?:token|sid|session)=)[^&#\s]+/gi, "$1[REDACTED]")
		.replaceAll(/[ \t\u00a0]+/g, " ")
		.replaceAll(/\s*\n\s*/g, "\n")
		.trim();
	return { startHref, content };
}
