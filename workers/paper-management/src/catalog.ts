import { currentCatalog } from "@auto-paper/analysis-schedule/current";
import { z } from "zod";
import { failure, success } from "./http";

export { currentCatalog } from "@auto-paper/analysis-schedule/current";

type Status = {
	courseId: number;
	submitted: number;
	submittedAt: string | null;
};
type Paper = {
	version: string;
	title: string;
	fileName: string;
	uploadedAt: string;
};

export async function listPapers(db: D1Database) {
	const { results } = await db
		.prepare(
			`SELECT c.id AS courseId, c.submitted, c.submitted_at AS submittedAt,
			p.version, p.title, p.file_name AS fileName, p.uploaded_at AS uploadedAt
		FROM courses c LEFT JOIN papers p ON p.course_id = c.id
		WHERE c.last_run_id = ${currentCatalog} ORDER BY c.id`,
		)
		.all<Status & Paper>();
	return success(
		results.map(({ courseId, submitted, submittedAt, ...paper }) => ({
			courseId,
			submitted: !!submitted,
			submittedAt,
			paper: paper.version ? paper : null,
		})),
	);
}

const submission = z.strictObject({ submitted: z.boolean() });

export async function setSubmission(request: Request, db: D1Database, courseId: number) {
	const parsed = submission.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		return failure(400, "INVALID_SUBMISSION", "请指定是否已提交。");
	}
	const status = await db
		.prepare(
			`UPDATE courses SET submitted = ?1,
			submitted_at = CASE WHEN ?1 = 1 THEN coalesce(submitted_at, CURRENT_TIMESTAMP) END
		WHERE id = ?2 AND last_run_id = ${currentCatalog}
		RETURNING id AS courseId, submitted, submitted_at AS submittedAt`,
		)
		.bind(Number(parsed.data.submitted), courseId)
		.first<Status>();
	return status
		? success({ ...status, submitted: !!status.submitted })
		: failure(404, "COURSE_NOT_FOUND", "当前课程不存在，请刷新后重试。");
}
