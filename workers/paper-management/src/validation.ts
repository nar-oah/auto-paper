import { decodeHTMLStrict } from "entities";
import { marked, Parser } from "marked";
import type { MarkedToken, Token, Tokens } from "marked";
import { isJpeg, isPng } from "./images";

const mib = 1024 * 1024;
const maxRequest = 17 * mib;

export class UploadError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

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

function safeName(name: string) {
	return (
		name.trim() === name &&
		name !== "" &&
		!/^(?:agents\.md|manifest\.json|__MACOSX)$/i.test(name) &&
		!name.startsWith("._") &&
		!/[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(name) &&
		!name.endsWith(".") &&
		new TextEncoder().encode(name).length <= 255
	);
}

function accepts(file: File, ...types: Array<string>) {
	const mime = file.type.split(";")[0].trim().toLowerCase();
	return !mime || mime === "application/octet-stream" || types.includes(mime);
}

function imagePath(href: string, directory: string) {
	const invalid = new UploadError(
		"INVALID_IMAGE_PATH",
		"图片只能使用 Markdown 同名目录内的相对路径。",
	);
	let path: string;
	try {
		path = decodeURIComponent(decodeHTMLStrict(href)).replace(/^\.\//, "");
	} catch {
		throw invalid;
	}
	const parts = path.split("/");
	if (
		href.includes("#") ||
		parts.length !== 2 ||
		parts[0] !== directory ||
		!safeName(parts[1]) ||
		!/\.(png|jpe?g)$/i.test(parts[1])
	) {
		throw invalid;
	}
	return path;
}

const visible = /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u;

function hasBodyText(item: Token): boolean {
	// No custom lexer extensions. Skip headings and image alt text, including their children.
	const token = item as MarkedToken;
	switch (token.type) {
		case "heading":
		case "image":
			return false;
		case "table":
			return [token.header, ...token.rows].some((row) =>
				row.some((cell) => cell.tokens.some(hasBodyText)),
			);
		case "list":
			return token.items.some(hasBodyText);
		case "code":
		case "codespan":
		case "escape":
			return visible.test(token.text);
		case "text":
			return token.tokens
				? token.tokens.some(hasBodyText)
				: visible.test(decodeHTMLStrict(token.raw));
		default:
			return "tokens" in token && token.tokens.some(hasBodyText);
	}
}

function parseMarkdown(bytes: ArrayBuffer, directory: string) {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new UploadError("INVALID_MARKDOWN", "Markdown 必须使用 UTF-8 编码。");
	}
	if (!/^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]+$/u.test(text)) {
		throw new UploadError("INVALID_MARKDOWN", "Markdown 为空或含非法字符。");
	}
	const tokens = marked.lexer(text);
	const heading = tokens.find(
		(token): token is Tokens.Heading => token.type === "heading" && token.depth === 1,
	);
	const badTitle = new UploadError("INVALID_TITLE", "请用唯一的一级标题填写最终论文标题。");
	if (!heading) {
		throw badTitle;
	}
	const paths = new Set<string>();
	void marked.walkTokens(tokens, (token) => {
		if (token.type === "heading" && token.depth === 1 && token !== heading) {
			throw badTitle;
		}
		if (token.type === "image" && typeof token.href === "string") {
			paths.add(imagePath(token.href, directory));
			if (paths.size > 20) {
				throw new UploadError("FILE_TOO_LARGE", "每门课最多 20 张图片。", 413);
			}
		}
		if (token.type === "html" && /<\s*(img|picture|source|svg|image|h1|base)\b/i.test(token.raw)) {
			throw new UploadError("INVALID_HTML", "请使用 Markdown 标题和图片语法。");
		}
		if (token.type === "text" && !token.tokens?.length && /!\[[^\]\n]*\][([]/.test(token.raw)) {
			throw new UploadError("INVALID_IMAGE_PATH", "请检查图片的引用语法和路径。");
		}
	});
	const parser = new Parser();
	parser.textRenderer.html = () => "";
	parser.textRenderer.image = () => "";
	parser.textRenderer.text = (token) =>
		token.type === "text" ? decodeHTMLStrict(token.raw) : token.text;
	const title = parser
		.parseInline(heading.tokens, parser.textRenderer)
		.replaceAll("\n", " ")
		.trim();
	if (!visible.test(title) || /\p{Cc}/u.test(title)) {
		throw badTitle;
	}
	if (!tokens.some(hasBodyText)) {
		throw new UploadError("INVALID_MARKDOWN", "请在标题之外提供论文正文。");
	}
	return { title, paths };
}

async function readImage(file: File) {
	const png = /\.png$/i.test(file.name);
	const contentType = png ? "image/png" : "image/jpeg";
	const bytes = await file.arrayBuffer();
	const valid = png ? isPng(bytes) : isJpeg(bytes);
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
