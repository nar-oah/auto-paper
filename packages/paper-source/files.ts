import { decodeHTMLStrict } from "entities";

export class UploadError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

export function safeName(name: string) {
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

export function imagePath(href: string, directory: string) {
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

export function pdfKey(courseId: number, version: string) {
	return `papers/${courseId}/${version}/paper.pdf`;
}
