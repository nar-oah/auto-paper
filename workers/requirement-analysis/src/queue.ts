import { Buffer } from "node:buffer";
import { z } from "zod";
import { analyze, AnalysisError } from "./analysis";
import { extractText } from "./extract";
import { ANALYSIS_VERSION, downloaded } from "./schedule";

const messageSchema = z.strictObject({ taskId: z.uuid() });
const deadLetterQueue = "auto-paper-requirement-analysis-dlq";

type Job = { sha256: string } & (
	| { fileKey: string; content: null }
	| { fileKey: null; content: string }
);

async function claim(env: Env, taskId: string, attempt: number) {
	// Drop obsolete jobs atomically with the claim. If this hash reappears later,
	// the producer will be able to schedule it again.
	const reference = `${downloaded} AND m.sha256 = document_analyses.sha256 LIMIT 1`;
	const [, claimed] = await env.DB.batch<Job>([
		env.DB.prepare(
			`DELETE FROM document_analyses WHERE task_id = ? AND version = ?
			AND status IN ('queued', 'running') AND NOT EXISTS (SELECT 1 ${reference})`,
		).bind(taskId, ANALYSIS_VERSION),
		env.DB.prepare(
			`UPDATE document_analyses SET status = 'running', attempts = ?, model = ?, updated_at = CURRENT_TIMESTAMP
			WHERE task_id = ? AND version = ? AND status IN ('queued', 'running') AND attempts < ?
			RETURNING sha256, (SELECT m.r2_key ${reference}) AS fileKey, (SELECT m.content ${reference}) AS content`,
		).bind(attempt, env.ANALYSIS_MODEL, taskId, ANALYSIS_VERSION, attempt),
	]);
	return claimed.results[0];
}

async function readFile(bucket: R2Bucket, fileKey: string) {
	const file = await bucket.get(fileKey);
	if (!file) {
		throw new AnalysisError("FILE_NOT_FOUND", true);
	}
	if (file.size > 16 * 1024 * 1024) {
		await file.body.cancel();
		throw new AnalysisError("FILE_TOO_LARGE");
	}
	return file.arrayBuffer();
}

async function readText(bucket: R2Bucket, { fileKey, content, sha256 }: Job) {
	const bytes =
		content === null ? await readFile(bucket, fileKey) : new TextEncoder().encode(content).buffer;
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	if (Buffer.from(digest).toString("hex") !== sha256) {
		throw new AnalysisError("HASH_MISMATCH");
	}
	if (content !== null) {
		return content;
	}
	try {
		return await extractText(bytes);
	} catch {
		throw new AnalysisError("PARSE_FAILED");
	}
}

async function consume(env: Env, message: Message, deadLetter: boolean) {
	const parsed = messageSchema.safeParse(message.body);
	if (!parsed.success) {
		return;
	}
	const { taskId } = parsed.data;
	if (deadLetter) {
		await env.DB.prepare(
			`UPDATE document_analyses SET status = 'failed', error = COALESCE(error, 'DEAD_LETTER'),
				updated_at = CURRENT_TIMESTAMP WHERE task_id = ? AND status IN ('queued', 'running')`,
		)
			.bind(taskId)
			.run();
		return;
	}
	const job = await claim(env, taskId, message.attempts);
	if (!job) {
		return;
	}
	const active = "WHERE task_id = ? AND status = 'running' AND attempts = ?";
	let result;
	try {
		const text = await readText(env.FILES, job.fileKey, job.sha256);
		result = await analyze(env, text);
	} catch (error) {
		const failure = error instanceof AnalysisError ? error : new AnalysisError("R2_READ", true);
		const update = await env.DB.prepare(
			`UPDATE document_analyses SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP ${active}`,
		)
			.bind(failure.retryable ? "queued" : "failed", failure.code, taskId, message.attempts)
			.run();
		if (failure.retryable && update.meta.changes) {
			message.retry({ delaySeconds: Math.min(300, 15 * 2 ** (message.attempts - 1)) });
		}
		return;
	}
	await env.DB.prepare(
		`UPDATE document_analyses SET status = 'succeeded', result = ?, error = NULL,
			updated_at = CURRENT_TIMESTAMP ${active}`,
	)
		.bind(JSON.stringify(result), taskId, message.attempts)
		.run();
}

export async function handleQueue(batch: MessageBatch, env: Env) {
	for (const message of batch.messages) {
		try {
			await consume(env, message, batch.queue === deadLetterQueue);
		} catch {
			// Let Queues redeliver D1 failures, including failures to finalize a DLQ job.
			message.retry({ delaySeconds: 30 });
		}
	}
}
