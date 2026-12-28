import { z } from "zod";
import { processCourse } from "./course";
import { SyncError, syncError } from "./errors";
import { Platform } from "./platform";
import { discoverPlatforms, platformIds } from "./platforms";
import { abortPlatform, abortRun, finishTask, loadTask, saveCatalog } from "./repository";
import type { Catalog, Task } from "./repository";
import { seal, secretBytes } from "./session";

const messageSchema = z.strictObject({ taskId: z.uuid(), revision: z.int().nonnegative() });
const DEAD_LETTER_QUEUE = "auto-paper-course-sync-dlq";
const MAX_RETRIES = 3;

export async function expireStaleSync(db: D1Database) {
	// Release the lock if neither the consumer nor the DLQ managed to finish a lost job.
	const stale = await db
		.prepare(`
		SELECT id FROM sync_runs WHERE status = 'running' AND touched_at < datetime('now', '-2 hours')
	`)
		.first<string>("id");
	if (stale) {
		await abortRun(db, stale, "SYNC_TIMEOUT", "stale");
	}
}

export async function startSync(env: Env) {
	const db = env.DB;
	await expireStaleSync(db);

	const id = crypto.randomUUID();
	const taskId = crypto.randomUUID();
	const [, , active] = await db.batch<{ id: string }>([
		db.prepare("INSERT OR IGNORE INTO sync_runs (id, status) VALUES (?, 'running')").bind(id),
		db
			.prepare(`
			INSERT INTO sync_tasks (id, run_id, type)
			SELECT ?, id, 'discover' FROM sync_runs WHERE id = ?
		`)
			.bind(taskId, id),
		db.prepare("SELECT id FROM sync_runs WHERE status = 'running'"),
	]);
	if (active.results[0].id !== id) {
		return { id: active.results[0].id, created: false };
	}
	try {
		await env.SYNC_QUEUE.send({ taskId, revision: 0 });
	} catch {
		await abortRun(db, id, "QUEUE_SEND");
		throw new SyncError("QUEUE_SEND");
	}
	return { id, created: true };
}

// With one consumer, the next message cannot start until this invocation exits.
// Send before committing the new revision: a failed send leaves the old message retryable.
async function continueTask(
	env: Env,
	task: Task,
	cursor: string,
	writes: Array<D1PreparedStatement> = [],
) {
	await env.SYNC_QUEUE.send({ taskId: task.id, revision: task.revision + 1 });
	await env.DB.batch([
		...writes,
		env.DB.prepare(`
			UPDATE sync_tasks SET cursor = ?, revision = revision + 1, status = 'running', error = NULL
			WHERE id = ? AND revision = ? AND status IN ('queued', 'running')
		`).bind(cursor, task.id, task.revision),
	]);
}

async function discover(env: Env, task: Task) {
	if (!task.catalog_ready) {
		secretBytes(env.SESSION_KEY);
		const addresses = await discoverPlatforms();
		const catalogs = await Promise.all(
			platformIds.map(async (source): Promise<Catalog> => {
				try {
					const origin = addresses[source];
					if (!origin) {
						throw new SyncError("INVALID_PLATFORM_URL");
					}
					const platform = new Platform(env, origin);
					await platform.login();
					const courses = await platform.courses();
					return {
						source,
						courses: [...new Map(courses.map((course) => [course.id, course])).values()],
						session: await seal(env.SESSION_KEY, task.run_id + ":" + source, {
							origin,
							...(await platform.session()),
						}),
					};
				} catch (error) {
					const { code } = syncError(error);
					console.warn("Platform discovery failed", { runId: task.run_id, source, code });
					return { source, error: code };
				}
			}),
		);
		await saveCatalog(env.DB, task, catalogs);
	}

	// Retry publication using the original task IDs, even when sendBatch failed ambiguously.
	const { results } = await env.DB.prepare(`
		SELECT id, course_id FROM sync_tasks WHERE run_id = ? AND course_id > ? ORDER BY course_id LIMIT 101
	`)
		.bind(task.run_id, Number(task.cursor))
		.all<{ id: string; course_id: number }>();
	const chunk = results.slice(0, 100);
	if (chunk.length) {
		await env.SYNC_QUEUE.sendBatch(chunk.map(({ id }) => ({ body: { taskId: id, revision: 0 } })));
	}
	if (results.length > chunk.length) {
		// oxlint-disable-next-line typescript/no-non-null-assertion -- A further page implies a full chunk.
		return continueTask(env, task, String(chunk.at(-1)!.course_id));
	}
	await finishTask(env.DB, task, null);
}

async function failOrRetry(
	env: Env,
	task: Task,
	message: Message,
	failure: SyncError,
	cursor = task.cursor,
	writes: Array<D1PreparedStatement> = [],
) {
	console.warn("Sync task failed", {
		runId: task.run_id,
		source: task.source,
		courseId: task.course_id,
		code: failure.code,
		attempt: message.attempts,
	});
	if (!failure.retryable) {
		const authFailures = [
			"CREDENTIALS",
			"CONFIGURATION",
			"LOGIN_UNKNOWN",
			"SESSION_INVALID",
			"SESSION_KEY_INVALID",
		];
		if (
			task.source &&
			(failure.code.startsWith("CAPTCHA") || authFailures.includes(failure.code))
		) {
			await abortPlatform(env.DB, task, failure.code);
		} else {
			await finishTask(env.DB, task, failure.code, writes);
		}
		return;
	}
	await env.DB.batch([
		...writes,
		env.DB.prepare(`
			UPDATE sync_tasks SET retries = retries + ?, error = ?, cursor = ?
			WHERE id = ? AND revision = ? AND status = 'running'
		`).bind(message.attempts <= MAX_RETRIES ? 1 : 0, failure.code, cursor, task.id, task.revision),
	]);
	// The queue routes the last unsuccessful delivery to the configured DLQ.
	message.retry({ delaySeconds: Math.min(60, 5 * 2 ** (message.attempts - 1)) });
}

async function consume(env: Env, message: Message, deadLetter: boolean) {
	const parsed = messageSchema.safeParse(message.body);
	if (!parsed.success) {
		return;
	}
	const task = await loadTask(env.DB, parsed.data.taskId, parsed.data.revision);
	if (!task) {
		return;
	} // Already finished, stale revision, or a closed run.
	if (deadLetter) {
		await finishTask(env.DB, task, task.error ?? "DEAD_LETTER");
		return;
	}
	await env.DB.batch([
		env.DB.prepare(
			"UPDATE sync_tasks SET status = 'running' WHERE id = ? AND status = 'queued'",
		).bind(task.id),
		env.DB.prepare("UPDATE sync_runs SET touched_at = CURRENT_TIMESTAMP WHERE id = ?").bind(
			task.run_id,
		),
	]);
	try {
		if (task.type === "discover") {
			return await discover(env, task);
		}
		const result = await processCourse(env, task, message.attempts > MAX_RETRIES);
		if (result.failure) {
			return await failOrRetry(env, task, message, result.failure, result.cursor, result.writes);
		}
		if (result.done) {
			if (result.failed) {
				console.warn("Material sync failed", {
					runId: task.run_id,
					source: task.source,
					courseId: task.course_id,
				});
			}
			return await finishTask(
				env.DB,
				task,
				result.failed ? "MATERIAL_FAILURES" : null,
				result.writes,
			);
		}
		await continueTask(env, task, result.cursor, result.writes);
	} catch (error) {
		const failure = syncError(error);
		await failOrRetry(
			env,
			task,
			message,
			failure.code === "SESSION_EXPIRED" ? new SyncError("SESSION_EXPIRED", true) : failure,
		);
	}
}

export async function handleQueue(batch: MessageBatch, env: Env) {
	for (const message of batch.messages) {
		try {
			await consume(env, message, batch.queue === DEAD_LETTER_QUEUE);
		} catch {
			// Binding failures may contain SQL or network details. Retry without logging them.
			message.retry({ delaySeconds: 30 });
		}
	}
}
