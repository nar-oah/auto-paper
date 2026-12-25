import { schedule } from '../../requirement-analysis/src/schedule';
import { storeDocument, wordExtension } from './documents';
import { syncError, SyncError } from './errors';
import { Platform, type Course, type Material } from './platform';
import { activeRevision, recordError, type Task } from './repository';
import { seal, unseal } from './session';

interface Cursor {
	nodes?: Course[];
	node: number;
	page: number;
	offset: number;
	failed?: boolean;
	renewed?: boolean;
	pendingAnalysis?: { sha256: string; nodeId: number; materialId: number };
}

function materialRow(
	db: D1Database, task: Task, node: Course, file: Material, extension: 'doc' | 'docx',
	stored?: Awaited<ReturnType<typeof storeDocument>>,
) {
	return db.prepare(`
		INSERT INTO materials (course_id, node_id, node_name, id, name, file_name, upload_path, extension,
			r2_key, sha256, size, status, last_run_id)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${activeRevision}
		ON CONFLICT (course_id, node_id, id) DO UPDATE SET
			node_name = excluded.node_name, name = excluded.name, file_name = excluded.file_name,
			upload_path = excluded.upload_path, extension = excluded.extension, r2_key = excluded.r2_key,
			sha256 = excluded.sha256, size = excluded.size, status = excluded.status,
			last_run_id = excluded.last_run_id, synced_at = CURRENT_TIMESTAMP
	`).bind(
		task.course_id, node.id, node.name, file.id, file.name, file.fileName, file.uploadPath, extension,
		stored?.key ?? null, stored?.sha256 ?? null, stored?.size ?? null, stored ? 'downloaded' : 'failed', task.run_id,
		task.id, task.revision,
	);
}

// Reserve 22 calls for authentication, task state, session, queue and status aggregation.
// Publication includes claiming an analysis, sending it and recording a failure in both services.
const SCAN_BUDGET = 28;
const ANALYSIS_COST = 4;
const DOCUMENT_COST = 3 + 2 + 1 + ANALYSIS_COST; // GETs, R2, material row, publication

async function scan(
	env: Env, task: Task, platform: Platform, cursor: Cursor, writes: D1PreparedStatement[], lastAttempt: boolean,
): Promise<boolean> {
	const courseId = task.course_id!;
	let remaining = SCAN_BUDGET;
	async function publish(pending: NonNullable<Cursor['pendingAnalysis']>) {
		try {
			await schedule(env, { source: 'sync', hashes: [pending.sha256] });
		} catch {
			if (!lastAttempt) {
				cursor.pendingAnalysis = pending;
				throw new SyncError('ANALYSIS_QUEUE_SEND', true);
			}
			writes.push(recordError(env.DB, task, 'ANALYSIS_QUEUE_SEND', pending.nodeId, pending.materialId));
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
		if (remaining <= DOCUMENT_COST) return false;
		const node = cursor.nodes[cursor.node];
		const { list, pageCount } = await platform.materials(node.id, cursor.page);
		remaining--;
		while (cursor.offset < list.length) {
			if (remaining < DOCUMENT_COST) return false;
			const file = list[cursor.offset];
			let extension: 'doc' | 'docx' | null = null;
			let stored: Awaited<ReturnType<typeof storeDocument>> | undefined;
			try {
				extension = wordExtension(file.fileName, file.uploadPath);
				if (extension) {
					remaining -= DOCUMENT_COST;
					stored = await storeDocument(env.FILES, courseId, node.id, file, extension);
				}
			} catch (error) {
				const failure = syncError(error);
				if (failure.retryable && !lastAttempt) throw failure;
				writes.push(recordError(env.DB, task, failure.code, node.id, file.id));
				if (!extension) remaining--;
				if (extension || failure.code !== 'FILE_TYPE_UNKNOWN') cursor.failed = true;
			}
			// The independent analysis consumer may start as soon as the queue accepts the message.
			if (extension) {
				const result = await materialRow(env.DB, task, node, file, extension, stored).run();
				if (!result.meta.changes) return true;
			}
			cursor.offset++;
			if (stored) await publish({ sha256: stored.sha256, nodeId: node.id, materialId: file.id });
		}
		cursor.offset = 0;
		if (cursor.page < pageCount) cursor.page++;
		else {
			cursor.node++;
			cursor.page = 1;
		}
	}
	return true;
}

export async function processCourse(env: Env, task: Task, lastAttempt: boolean) {
	if (!task.session) throw new SyncError('SESSION_INVALID');
	const cursor: Cursor = task.cursor ? JSON.parse(task.cursor) : { node: 0, page: 1, offset: 0 };
	const platform = new Platform(env, await unseal(env.SESSION_KEY, task.run_id, task.session));
	const writes: D1PreparedStatement[] = [];
	let done = false;
	let failure: SyncError | undefined;
	try {
		done = await scan(env, task, platform, cursor, writes, lastAttempt);
	} catch (error) {
		failure = syncError(error);
		if (failure.code === 'COURSE_ENDED') {
			// The school closes all material nodes together when the course ends.
			done = true;
			failure = undefined;
		} else if (failure.code === 'SESSION_EXPIRED' && !cursor.renewed) {
			// Refresh before yielding, so other queued courses see the new session.
			await platform.login();
			cursor.renewed = true;
			failure = undefined;
		}
	}
	const session = await seal(env.SESSION_KEY, task.run_id, await platform.session());
	writes.push(env.DB.prepare(`
		UPDATE sync_runs SET session = ?, touched_at = CURRENT_TIMESTAMP WHERE id = ? AND ${activeRevision}
	`).bind(session, task.run_id, task.id, task.revision));
	return { cursor: JSON.stringify(cursor), writes, done, failure, failed: cursor.failed };
}
