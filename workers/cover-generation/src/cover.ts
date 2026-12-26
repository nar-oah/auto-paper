/// <reference types="vite/client" />
import { Buffer } from "node:buffer";
import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";
import { academicTerm, paperTitleLines } from "./fields";
import templateUrl from "./templates/cover.docx?url&inline";

const template = Buffer.from(templateUrl.split(",")[1], "base64");

export function renderCover(courseName: string, title: string, date: Date): ArrayBuffer {
	const lines = paperTitleLines(title);
	// Rendering mutates the archive, so only the original template bytes are shared.
	const document = new Docxtemplater(new PizZip(template), {
		delimiters: { start: "{{", end: "}}" },
		paragraphLoop: true,
		errorLogging: false,
	});
	document.render({ course_name: courseName, ...lines, ...academicTerm(date) });
	return document.toArrayBuffer();
}
