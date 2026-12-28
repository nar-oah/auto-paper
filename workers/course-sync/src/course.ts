import { schedule } from "@auto-paper/analysis-schedule";
import type { Assessment } from "./assessment";
import { documentHash, storeDocument, wordExtension } from "./documents";
import { syncError, SyncError } from "./errors";
import { Platform } from "./platform";
import type { Material, Source } from "./platform";
import { activeRevision, recordError } from "./repository";
import type { Task } from "./repository";
import { seal, unseal } from "./session";

interface Cursor {
	nodes?: Array<Source>;
	node: number;
	page: number;
	offset: number;
	failed?: boolean;
	renewed?: boolean;
	startedId?: number;
	pendingAnalysis?: { sha256: string; nodeId: number; materialId: number; kind: Source["kind"] };
}

type Stored = { key?: string; content?: string; sha256: string; size: number };

function materialRow(
	db: D1Database,
	task: Task,
	node: Source,
	item: Material | Assessment,
	extension: "doc" | "docx" | null,
	stored?: Stored,
) {
	const file = "fileName" in item ? item : null;
	return db
		.prepare(`
		INSERT INTO materials (course_id, node_id, node_name, kind, id, name, file_name, upload_path, extension,
			r2_key, content, sha256, size, status, last_run_id)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${activeRevision}
		ON CONFLICT (course_id, node_id, kind, id) DO UPDATE SET
			node_name = excluded.node_name, name = excluded.name, file_name = excluded.file_name,
			upload_path = excluded.upload_path, extension = excluded.extension, r2_key = excluded.r2_key,
			content = excluded.content, sha256 = excluded.sha256, size = excluded.size, status = excluded.status,
			last_run_id = excluded.last_run_id, synced_at = CURRENT_TIMESTAMP
			WHERE excluded.status = 'downloaded' OR materials.status = 'failed'
				OR materials.last_run_id IS NOT (SELECT previous_run_id FROM courses WHERE id = excluded.course_id)
	`)
		.bind(
			task.course_id,
			node.id,
			node.name,
			node.kind ?? "material",
			item.id,
			item.name,
			file?.fileName ?? null,
			file?.uploadPath ?? null,
			extension,
			stored?.key ?? null,
			stored?.content ?? null,
			stored?.sha256 ?? null,
			stored?.size ?? null,
			stored ? "downloaded" : "failed",
			task.run_id,
			task.id,
			task.revision,
		);
}

// Reserve 22 calls for authentication, task state, session, queue and status aggregation.
// Publication includes claiming an analysis, sending it and recording a failure in both services.
const SCAN_BUDGET = 28;
const ANALYSIS_COST = 4;
// Before the material row and publication: 3 GETs + 2 R2 calls, or 4 school requests + a start checkpoint.
const ITEM_COST = 5 + 1 + ANALYSIS_COST;

async function scan(
	env: Env,
	task: Task,
	platform: Platform,
	cursor: Cursor,
	writes: Array<D1PreparedStatement>,
	lastAttempt: boolean,
): Promise<boolean> {
	// oxlint-disable-next-line typescript/no-non-null-assertion -- Only course tasks enter the scan.
	const courseId = task.remote_id!;
	let remaining = SCAN_BUDGET;
	async function markStarted(assessmentId: number) {
		// Persist before the state-changing GET, even if delivery is interrupted and the list still shows flag 0.
		if (cursor.startedId === assessmentId) {
			throw new SyncError("IN_PROGRESS_NO_PROMPT");
		}
		const result = await env.DB.prepare(`
			UPDATE sync_tasks SET cursor = ? WHERE id = ? AND ${activeRevision}
		`)
			.bind(JSON.stringify({ ...cursor, startedId: assessmentId }), task.id, task.id, task.revision)
			.run();
		if (!result.meta.changes) {
			throw new SyncError("TASK_CLOSED");
		}
		cursor.startedId = assessmentId;
	}
	function itemFailure(error: unknown) {
		const failure = syncError(error);
		if (
			failure.code === "SESSION_EXPIRED" ||
			failure.code === "COURSE_ENDED" ||
			(failure.retryable && !lastAttempt)
		) {
			throw failure;
		}
		return failure.code;
	}
	async function publish(pending: NonNullable<Cursor["pendingAnalysis"]>) {
		try {
			await schedule(env, { source: "sync", hashes: [pending.sha256] });
		} catch {
			if (!lastAttempt) {
				cursor.pendingAnalysis = pending;
				throw new SyncError("ANALYSIS_QUEUE_SEND", true);
			}
			writes.push(
				recordError(
					env.DB,
					task,
					"ANALYSIS_QUEUE_SEND",
					pending.nodeId,
					pending.materialId,
					pending.kind,
				),
			);
		}
		delete cursor.pendingAnalysis;
	}
	if (cursor.pendingAnalysis) {
		remaining -= ANALYSIS_COST;
		await publish(cursor.pendingAnalysis);
	}
	if (!cursor.nodes) {
		cursor.nodes = await platform.nodes(courseId);
		remaining--;
	}
	while (cursor.node < cursor.nodes.length) {
		const node = cursor.nodes[cursor.node];
		const kind = node.kind ?? "material"; // Older cursors only contain attachment nodes.
		const assessment = kind !== "material";
		if (remaining <= ITEM_COST) {
			return false;
		}
		remaining--;
		let list: Array<Material | Assessment>;
		let pageCount = 1;
		if (assessment) {
			try {
				list = await platform.assessments(kind, node.id, courseId);
			} catch (error) {
				const code = itemFailure(error);
				if (code !== "ASSESSMENT_NOT_OPEN") {
					writes.push(recordError(env.DB, task, code, node.id, null, kind));
					cursor.failed = true;
					remaining--;
				}
				list = [];
			}
		} else {
			({ list, pageCount } = await platform.materials(node.id, cursor.page));
		}
		while (cursor.offset < list.length) {
			if (remaining < ITEM_COST) {
				return false;
			}
			const item = list[cursor.offset];
			let extension: "doc" | "docx" | null = null;
			let stored: Stored | undefined;
			try {
				if ("flag" in item) {
					if (item.flag !== 0 && item.flag !== 1) {
						cursor.offset++;
						continue;
					}
					remaining -= ITEM_COST;
					const content = await platform.assessmentContent(item, markStarted);
					const bytes = new TextEncoder().encode(content);
					const { sha256 } = await documentHash(bytes);
					stored = { content, sha256, size: bytes.byteLength };
				} else {
					extension = wordExtension(item.fileName, item.uploadPath, platform.origin);
					if (extension) {
						remaining -= ITEM_COST;
						stored = await storeDocument(
							env.FILES,
							task.course_id!,
							node.id,
							item,
							extension,
							platform.origin,
						);
					}
				}
			} catch (error) {
				const code = itemFailure(error);
				writes.push(recordError(env.DB, task, code, node.id, item.id, kind));
				if (!assessment && !extension) {
					remaining--;
				}
				if (extension || code !== "FILE_TYPE_UNKNOWN") {
					cursor.failed = true;
				}
			}
			// The independent analysis consumer may start as soon as the queue accepts the message.
			if (assessment || extension) {
				const result = await materialRow(env.DB, task, node, item, extension, stored).run();
				if (!result.meta.changes && stored) {
					return true;
				}
			}
			cursor.offset++;
			if (stored) {
				await publish({ sha256: stored.sha256, nodeId: node.id, materialId: item.id, kind });
			}
		}
		delete cursor.startedId;
		cursor.offset = 0;
		if (cursor.page < pageCount) {
			cursor.page++;
		} else {
			cursor.node++;
			cursor.page = 1;
		}
	}
	return true;
}

export async function processCourse(env: Env, task: Task, lastAttempt: boolean) {
	if (!task.session || !task.source || !task.remote_id || !task.course_id) {
		throw new SyncError("SESSION_INVALID");
	}
	// oxlint-disable-next-line typescript/no-unsafe-assignment -- Resume the cursor persisted by this Worker.
	const cursor: Cursor = task.cursor ? JSON.parse(task.cursor) : { node: 0, page: 1, offset: 0 };
	const context = task.run_id + ":" + task.source;
	const credentials = await unseal(env.SESSION_KEY, context, task.session);
	const platform = new Platform(env, credentials.origin, credentials);
	const writes: Array<D1PreparedStatement> = [];
	let done = false;
	let failure: SyncError | undefined;
	try {
		done = await scan(env, task, platform, cursor, writes, lastAttempt);
	} catch (error) {
		failure = syncError(error);
		if (failure.code === "COURSE_ENDED") {
			// The school closes all material nodes together when the course ends.
			done = true;
			failure = undefined;
		} else if (failure.code === "SESSION_EXPIRED" && !cursor.renewed) {
			// Refresh before yielding, so other queued courses see the new session.
			await platform.login();
			cursor.renewed = true;
			failure = undefined;
		}
	}
	const session = await seal(env.SESSION_KEY, context, {
		origin: platform.origin,
		...(await platform.session()),
	});
	writes.push(
		env.DB.prepare(`
		UPDATE sync_runs SET session = json_set(session, ?, ?), touched_at = CURRENT_TIMESTAMP WHERE id = ? AND ${activeRevision}
	`).bind("$." + task.source, session, task.run_id, task.id, task.revision),
	);
	return { cursor: JSON.stringify(cursor), writes, done, failure, failed: cursor.failed };
}
