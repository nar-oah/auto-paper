import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

async function verify(port) {
	const request = async (path, method = "GET") => {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, {
			method,
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		const body = await response.json();
		if (!response.ok || !body.ok) {
			throw new Error(body.error?.code);
		}
		return body.data;
	};

	const { id } = await request("/sync", "POST");
	const deadline = Date.now() + 30 * 60 * 1000;
	let progress;
	while (Date.now() < deadline) {
		await delay(2000);
		const run = await request(`/sync/${id}`);
		const { status, totalCourses, processedCourses, succeededCourses, failedCourses, error } = run;
		const summary = JSON.stringify({
			status,
			totalCourses,
			processedCourses,
			succeededCourses,
			failedCourses,
			error,
		});
		if (progress !== summary) {
			console.log(summary);
		}
		progress = summary;
		if (status === "running") {
			continue;
		}
		const errors = await request(`/sync/${id}/errors`);
		console.log("课程与错误码", [
			...new Set(
				errors.map(({ source, courseId, code }) => `${source ?? "-"} ${courseId ?? "-"} ${code}`),
			),
		]);
		if (status !== "succeeded") {
			return false;
		}
		const courses = (await request("/courses")).filter((course) => course.source !== "manual");
		console.log(
			"课程数",
			courses.length,
			"候选资料数",
			courses.reduce((sum, c) => sum + c.candidateCount, 0),
		);
		return (
			courses.length === totalCourses &&
			courses.every((c) => c.lastRunId === id && c.syncStatus === "succeeded")
		);
	}
	console.error("等待同步超时");
	return false;
}

try {
	const { values } = parseArgs({ options: { port: { type: "string", default: "8787" } } });
	const port = Number(values.port);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error("INVALID_PORT");
	}
	if (!(await verify(port))) {
		process.exitCode = 1;
	}
} catch (error) {
	const known = ["SYNC_IN_PROGRESS", "RUN_NOT_FOUND", "INTERNAL_ERROR"];
	if (error.code?.startsWith("ERR_PARSE_ARGS_") || error.message === "INVALID_PORT") {
		console.error("用法：pnpm run verify:sync [--port 8787]。请先单独启动本地同步服务。");
	} else {
		console.error(
			"联调未完成，请检查本地同步服务、数据库迁移和运行中的批次。",
			known.includes(error.message) ? error.message : "",
		);
	}
	process.exitCode = 1;
}
