export const MiB = 1024 * 1024;

class ArchiveError extends Error {}

function checkSize(count: number, bytes: number) {
	if (count > 500 || bytes > 64 * MiB)
		throw new ArchiveError('一次最多选择 500 项，压缩前后均不能超过 64 MiB。');
}

function checkPath(path: string) {
	if (
		path.length > 1024 ||
		/[\\:]/.test(path) ||
		path.includes('\0') ||
		path.split('/').some((part) => !part || part === '.' || part === '..')
	)
		throw new ArchiveError('文件中含有绝对路径或非法路径。');
}

async function extract(archive: File) {
	const { unzipSync, Unzip, UnzipInflate } = await import('fflate');
	const bytes = new Uint8Array(await archive.arrayBuffer());
	const sizes = new Map<string, number>();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	const filenameDecoder = (data: Uint8Array) => decoder.decode(data);
	let total = 0;
	// Read only the central directory first. Never allocate buffers based on untrusted sizes.
	unzipSync(bytes, {
		filenameDecoder,
		filter({ name, originalSize, attrs }) {
			checkSize(sizes.size + 1, (total += originalSize));
			checkPath(name.replace(/\/$/, ''));
			if (sizes.has(name) || attrs >>> 28 === 10)
				throw new ArchiveError('ZIP 中含有重复路径或符号链接。');
			sizes.set(name, originalSize);
			return false;
		}
	});

	const files = new Map<string, File>();
	const stream = new Unzip((entry) => {
		const path = entry.name;
		const size = sizes.get(path);
		if (size === undefined) throw new ArchiveError('ZIP 文件目录不一致。');
		const parts: BlobPart[] = [];
		let received = 0;
		entry.ondata = (error, chunk, final) => {
			if (error) throw error;
			received += chunk.byteLength;
			if (received > size || (final && received !== size))
				throw new ArchiveError('ZIP 解压后的文件大小与目录不符。');
			parts.push(chunk.slice());
			if (!final) return;
			sizes.delete(path);
			if (!path.endsWith('/'))
				files.set(path, new File(parts, path.slice(path.lastIndexOf('/') + 1)));
		};
		entry.start();
	});
	stream.filenameDecoder = filenameDecoder;
	stream.register(UnzipInflate);
	// Bound each inflate step even when a forged directory understates the expanded size.
	const step = 4096;
	for (let i = 0; i < bytes.length; i += step)
		stream.push(bytes.subarray(i, i + step), i + step >= bytes.length);
	if (sizes.size) throw new ArchiveError('ZIP 文件不完整。');
	return files;
}

export async function paperFiles(input: File[]) {
	checkSize(
		input.length,
		input.reduce((size, file) => size + file.size, 0)
	);
	let files = new Map<string, File>();
	if (input.length === 1 && /\.zip$/i.test(input[0].name)) {
		try {
			files = await extract(input[0]);
		} catch (error) {
			if (error instanceof ArchiveError) throw error;
			throw new Error('ZIP 解压失败，请检查压缩包是否完整且未加密。', { cause: error });
		}
	} else {
		for (const file of input) {
			const path = file.webkitRelativePath || file.name;
			checkPath(path);
			if (files.has(path)) throw new Error('所选文件中含有重复路径。');
			files.set(path, file);
		}
	}

	// Drop OS metadata before finding the common wrapper of a ZIP or directory selection.
	const entries = [...files].filter(
		([path]) => !/(?:^|\/)(?:__MACOSX\/|\._|\.DS_Store$|Thumbs\.db$)/i.test(path)
	);
	let prefix = entries[0]?.[0] ?? '';
	prefix = prefix.slice(0, prefix.lastIndexOf('/') + 1);
	while (prefix && !entries.every(([path]) => path.startsWith(prefix)))
		prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
	return new Map(entries.map(([path, file]) => [path.slice(prefix.length), file]));
}
