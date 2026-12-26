import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';
import { preparePapers } from './paper-import';

const course = { id: 1, name: '管理学原理', submitted: false, paper: null };
const other = { ...course, id: 2, name: '文学' };
const courses = [course, other];
const source = '# 论文标题\n\n正文';

function file(path: string, content: BlobPart = source) {
	const value = new File([content], path.slice(path.lastIndexOf('/') + 1));
	if (path.includes('/')) Object.defineProperty(value, 'webkitRelativePath', { value: path });
	return value;
}

function errorContaining(text: string) {
	const error: unknown = expect.stringContaining(text);
	return { error };
}

function manifest(...ids: number[]) {
	return JSON.stringify({ courses: ids.map((courseId) => ({ courseId, fileName: '文学.md' })) });
}

function archive(entries: Record<string, string>) {
	return file(
		'论文.zip',
		zipSync(
			Object.fromEntries(Object.entries(entries).map(([name, data]) => [name, strToU8(data)]))
		)
	);
}

it('prefers manifest IDs over current names, groups direct children and skips reserved files', async () => {
	const text = source + '\n![图](./文学/图 1.png)';
	const result = await preparePapers(
		[
			archive({
				'导出/AGENTS.md': '说明',
				'导出/manifest.json': manifest(1),
				'导出/文学.md': text,
				'导出/文学/图 1.png': 'png',
				'导出/文学/图2.JPEG': 'jpeg',
				'导出/文学/._图 1.png': 'AppleDouble',
				'__MACOSX/导出/文学.md': '',
				'导出/管理学原理.md': source
			})
		],
		courses
	);
	expect(result).toMatchObject([{ courseId: 1, fileName: '文学.md' }, errorContaining('manifest')]);
	const paper = result[0];
	if ('error' in paper) throw new Error(paper.error);
	const body = paper.body;
	expect([...body.keys()]).toEqual(['markdown', 'images', 'images']);
	expect(await (body.get('markdown') as File).text()).toBe(text);
	expect((body.getAll('images') as File[]).map((image) => image.name)).toEqual([
		'图 1.png',
		'图2.JPEG'
	]);
});

it('accepts directories without images, single Markdown and large ZIP entries across chunks', async () => {
	const directory = [
		file('课程/文学.md'),
		file('课程/管理学原理.md'),
		file('课程/管理学原理/x.jpg')
	];
	expect(await preparePapers(directory, courses)).toMatchObject([{ courseId: 2 }, { courseId: 1 }]);
	expect(await preparePapers([file('文学.md')], courses)).toMatchObject([{ courseId: 2 }]);
	const data = new Uint8Array(13000).fill(42);
	const zipped = zipSync(
		{ '课程/文学.md': strToU8(source), '课程/文学/x.png': data },
		{ level: 0 }
	);
	const [result] = await preparePapers([file('papers.ZIP', zipped)], courses);
	if ('error' in result) throw new Error(result.error);
	expect(await (result.body.get('images') as File).bytes()).toEqual(data);
});

it('matches exact names only, isolates ambiguity and refuses duplicates', async () => {
	const results = await preparePapers(
		[file('管理学原理.md'), file(' 文学.md'), file('文学.md')],
		[...courses, { ...course, id: 3 }]
	);
	expect(results).toMatchObject([
		errorContaining('重名'),
		errorContaining('未找到'),
		{ courseId: 2 }
	]);
	expect(await preparePapers([file('文学.md'), file('文学.MD')], courses)).toMatchObject([
		errorContaining('同名'),
		errorContaining('同名')
	]);
});

it('blocks submitted courses and replacements in batches, allowing explicit single-course choices only', async () => {
	const locked = [
		{ ...course, submitted: true },
		{ ...other, paper: { version: 'old' } }
	];
	expect(await preparePapers([file('管理学原理.md'), file('文学.md')], locked)).toMatchObject([
		errorContaining('已提交'),
		errorContaining('已上传')
	]);
	expect(await preparePapers([file('任意名称.md')], locked, 2)).toMatchObject([{ courseId: 2 }]);
	expect(
		await preparePapers([file('文学.md'), file('manifest.json', manifest(1))], locked, 2)
	).toMatchObject([errorContaining('manifest')]);
	await expect(preparePapers([file('文学.md'), file('管理学原理.md')], locked, 2)).rejects.toThrow(
		'一篇'
	);
});

it.each([
	'{',
	'{}',
	manifest(0),
	manifest(1, 2),
	'{"courses":[{"courseId":2,"fileName":"文学.md"},{"courseId":2,"fileName":"别名.md"}]}'
])('never guesses when the manifest is invalid %#', async (json) => {
	await expect(
		preparePapers([file('文学.md'), file('manifest.json', json)], courses)
	).rejects.toThrow('manifest');
});

it.each(['文学/x.gif', '文学/sub/x.png'])(
	'rejects an unsupported image %s without affecting another course',
	async (path) => {
		expect(
			await preparePapers([file('文学.md'), file(path), file('管理学原理.md')], courses)
		).toMatchObject([errorContaining('PNG'), { courseId: 1 }]);
	}
);

it.each(['../文学.md', '/文学.md', '文学/../x.png', 'C:/文学.md', '文学\\x.png'])(
	'rejects unsafe archive and directory paths %s',
	async (path) => {
		await expect(preparePapers([archive({ [path]: source })], courses)).rejects.toThrow('路径');
		await expect(preparePapers([file(path)], courses)).rejects.toThrow('路径');
	}
);

it('checks total file count, per-paper limits and invalid ZIP files', async () => {
	const many = Array.from({ length: 501 }, (_, i) => [i + '.md', ''] as const);
	await expect(preparePapers([archive(Object.fromEntries(many))], courses)).rejects.toThrow('500');
	await expect(preparePapers([file('invalid.zip')], courses)).rejects.toThrow('ZIP');
	const images = Array.from({ length: 21 }, (_, i) => file('文学/' + i + '.png'));
	expect(
		await preparePapers(
			[file('文学.md'), ...images, file('管理学原理.md', new Uint8Array(1024 * 1024 + 1))],
			courses
		)
	).toMatchObject([errorContaining('20'), errorContaining('1 MiB')]);
});

it('bounds the actual inflated output even when the ZIP directory lies about the size', async () => {
	const bytes = zipSync({ '文学.md': new Uint8Array(128 * 1024) });
	const view = new DataView(bytes.buffer);
	const centralDirectory = view.getUint32(bytes.length - 6, true);
	view.setUint32(22, 1, true);
	view.setUint32(centralDirectory + 24, 1, true);
	await expect(preparePapers([file('lying.zip', bytes)], courses)).rejects.toThrow('文件大小');
});

it('does not fall back to names when the manifest is misplaced', async () => {
	await expect(
		preparePapers([file('文学.md'), file('sub/manifest.json', manifest(1))], courses)
	).rejects.toThrow('manifest');
});

it('checks aggregate declared ZIP size before extraction', async () => {
	const bytes = zipSync({ '文学.md': strToU8(source) }, { level: 0 });
	const view = new DataView(bytes.buffer);
	const centralDirectory = view.getUint32(bytes.length - 6, true);
	view.setUint32(centralDirectory + 24, 64 * 1024 * 1024 + 1, true);
	await expect(preparePapers([file('too-large.zip', bytes)], courses)).rejects.toThrow('64 MiB');
});
