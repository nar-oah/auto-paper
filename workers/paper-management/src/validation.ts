import { parseMarkdown, safeName, UploadError } from "@auto-paper/paper-source";
import { imageDimensions } from "@auto-paper/paper-source/images";

export { UploadError };

const mib = 1024 * 1024;
const maxRequest = 17 * mib;

async function readForm(request: Request) {
	const type = request.headers.get("Content-Type") ?? "";
	if (!request.body || !/^multipart\/form-data\s*;/i.test(type)) {
		throw new UploadError("INVALID_FORM", "请选择 Markdown 文件及其配图。");
	}
	const tooLarge = new UploadError("FILE_TOO_LARGE", "上传请求不能超过 17 MiB。", 413);
	if (Number(request.headers.get("Content-Length")) > maxRequest) {
		throw tooLarge;
	}

	// Service bindings can forward an unbounded stream without a Content-Length.
	let size = 0;
	const body = request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > maxRequest) {
					throw tooLarge;
				}
				controller.enqueue(chunk);
			},
		}),
	);
	try {
		return await new Response(body, { headers: { "Content-Type": type } }).formData();
	} catch {
		if (size > maxRequest) {
			throw tooLarge;
		}
		throw new UploadError("INVALID_FORM", "无法读取上传文件，请重新选择。");
	}
}

function accepts(file: File, ...types: Array<string>) {
	const mime = file.type.split(";")[0].trim().toLowerCase();
	return !mime || mime === "application/octet-stream" || types.includes(mime);
}

async function readImage(file: File) {
	const png = /\.png$/i.test(file.name);
	const contentType = png ? "image/png" : "image/jpeg";
	const bytes = await file.arrayBuffer();
	const valid = imageDimensions(file.name, bytes);
	if (!accepts(file, contentType) || !valid) {
		throw new UploadError("INVALID_IMAGE", "图片内容必须与 PNG 或 JPEG 文件类型一致。");
	}
	return { contentType, bytes };
}

export async function readUpload(request: Request) {
	const form = await readForm(request);
	const files = form.getAll("markdown");
	const images = form.getAll("images");
	const file = files[0];
	if (
		files.length !== 1 ||
		typeof file === "string" ||
		Array.from(form.keys()).some((key) => key !== "markdown" && key !== "images")
	) {
		throw new UploadError("INVALID_FORM", "每门课程只能上传一份 Markdown 和对应的图片。");
	}
	const directory = file.name.slice(0, -3);
	if (
		!safeName(directory) ||
		!safeName(file.name) ||
		!/\.md$/i.test(file.name) ||
		!accepts(file, "text/markdown", "text/x-markdown", "text/plain")
	) {
		throw new UploadError("INVALID_MARKDOWN", "请上传文件名有效的 .md 文件。");
	}
	if (file.size > mib || images.length > 20) {
		throw new UploadError("FILE_TOO_LARGE", "Markdown 不能超过 1 MiB，每门课最多 20 张图片。", 413);
	}
	const markdown = await file.arrayBuffer();
	const { title, paths } = parseMarkdown(markdown, directory);
	const assets = [];
	let size = file.size;
	for (const image of images) {
		if (typeof image === "string" || !safeName(image.name) || !/\.(png|jpe?g)$/i.test(image.name)) {
			throw new UploadError("INVALID_IMAGE", "图片仅支持 PNG 和 JPEG。");
		}
		size += image.size;
		if (image.size > 5 * mib || size > 16 * mib) {
			throw new UploadError(
				"FILE_TOO_LARGE",
				"单张图片不能超过 5 MiB，每门课合计不能超过 16 MiB。",
				413,
			);
		}
		const path = directory + "/" + image.name;
		if (!paths.delete(path)) {
			throw new UploadError("UNEXPECTED_IMAGE", "发现重复或未被论文引用的图片：" + image.name);
		}
		assets.push({ path, ...(await readImage(image)) });
	}
	if (paths.size) {
		throw new UploadError("MISSING_IMAGE", "缺少论文引用的图片：" + Array.from(paths).join("、"));
	}
	return { title, fileName: file.name, markdown, assets };
}
