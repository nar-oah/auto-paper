import { MiB, paperFiles } from './paper-files';

type Course = {
	id: number;
	name: string;
	submitted: boolean;
	paper: { version: string } | null;
};

export type PaperImport =
	{ fileName: string; error: string } | { fileName: string; courseId: number; body: FormData };

const markdown = /^[^/]+\.md$/i;

async function readManifest(file: File) {
	if (file.size > MiB) throw new Error('manifest.json 不能超过 1 MiB。');
	const invalid = new Error('manifest.json 格式有误或包含重复的课程 ID、文件名。');
	let manifest: unknown;
	try {
		manifest = JSON.parse(
			new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
		);
	} catch {
		throw invalid;
	}
	if (
		!manifest ||
		typeof manifest !== 'object' ||
		!('courses' in manifest) ||
		!Array.isArray(manifest.courses)
	)
		throw invalid;
	const byFile = new Map<string, number>();
	const ids = new Set<number>();
	for (const row of manifest.courses as unknown[]) {
		if (!row || typeof row !== 'object' || !('courseId' in row) || !('fileName' in row))
			throw invalid;
		const { courseId, fileName } = row;
		if (
			typeof courseId !== 'number' ||
			!Number.isSafeInteger(courseId) ||
			courseId <= 0 ||
			typeof fileName !== 'string' ||
			!markdown.test(fileName) ||
			byFile.has(fileName) ||
			ids.has(courseId)
		)
			throw invalid;
		byFile.set(fileName, courseId);
		ids.add(courseId);
	}
	return byFile;
}

export async function preparePapers(
	files: File[],
	courses: Course[],
	targetId?: number
): Promise<PaperImport[]> {
	const entries = await paperFiles(files);
	const paths = [...entries.keys()];
	if (paths.some((path) => /(?:^|\/)manifest\.json$/i.test(path) && path !== 'manifest.json'))
		throw new Error('请将唯一的 manifest.json 和所有 Markdown 放在同一目录下。');
	const manifestFile = entries.get('manifest.json');
	const manifest = manifestFile && (await readManifest(manifestFile));
	const papers = paths.filter((path) => markdown.test(path) && !/^AGENTS\.md$/i.test(path));
	if (!papers.length) throw new Error('未找到论文 Markdown，请将 .md 文件放在同一目录下。');
	if (targetId !== undefined && papers.length !== 1) throw new Error('单门课程只能选择一篇论文。');

	return papers.map((fileName) => {
		const stem = fileName.slice(0, -3);
		if (papers.some((name) => name !== fileName && name.slice(0, -3) === stem))
			return { fileName, error: '有多份同名 Markdown，无法确定对应文件。' };
		const id = manifest ? manifest.get(fileName) : targetId;
		if (manifest && (id === undefined || (targetId !== undefined && targetId !== id)))
			return { fileName, error: '文件名或所选课程与 manifest.json 不符。' };
		const matches = courses.filter((course) =>
			id === undefined ? course.name === stem : course.id === id
		);
		if (!matches.length) return { fileName, error: '当前课程中未找到匹配项。' };
		if (matches.length > 1) return { fileName, error: '课程重名，请使用原始 manifest.json 关联。' };
		const course = matches[0];
		if (targetId === undefined && (course.submitted || course.paper))
			return {
				fileName,
				error:
					(course.submitted ? '课程已提交' : '论文已上传') + '，已跳过。请在课程卡片中单独上传。'
			};
		const source = entries.get(fileName)!;
		if (source.size > MiB) return { fileName, error: 'Markdown 不能超过 1 MiB。' };
		const body = new FormData();
		body.set('markdown', source, fileName);
		let count = 0;
		let size = source.size;
		for (const [path, image] of entries) {
			if (!path.startsWith(stem + '/')) continue;
			if (path !== stem + '/' + image.name || !/\.(png|jpe?g)$/i.test(image.name))
				return { fileName, error: '同名目录下只能直接存放 PNG 或 JPEG 图片。' };
			size += image.size;
			if (++count > 20 || image.size > 5 * MiB || size > 16 * MiB)
				return {
					fileName,
					error: '每门最多 20 张图片，每张不超过 5 MiB，源文件合计不超过 16 MiB。'
				};
			body.append('images', image, image.name);
		}
		return { fileName, courseId: course.id, body };
	});
}
