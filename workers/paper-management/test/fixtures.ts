import { env } from "cloudflare:workers";

export async function seedCourse(id = 1, name = "管理学原理") {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT OR IGNORE INTO sync_runs (id, status, catalog_ready) VALUES ('run', 'succeeded', 1)",
		),
		env.DB.prepare("INSERT INTO courses (id, name, last_run_id) VALUES (?, ?, 'run')").bind(
			id,
			name,
		),
	]);
}
