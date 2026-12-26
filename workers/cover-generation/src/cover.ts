/// <reference types="vite/client" />
import { Buffer } from "node:buffer";
import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";
import { academicTerm } from "./fields";
import templateUrl from "./templates/cover.docx?url&inline";

const template = Buffer.from(templateUrl.split(",")[1], "base64");

export function renderCover(courseName: string, title: string, date: Date): ArrayBuffer {
	// Rendering mutates the archive, so only the original template bytes are shared.
	const document = new Docxtemplater(new PizZip(template), {
		delimiters: { start: "{{", end: "}}" },
		errorLogging: false,
	});
	document.render({ course_name: courseName, paper_title: title, ...academicTerm(date) });
	return document.toArrayBuffer();
}
