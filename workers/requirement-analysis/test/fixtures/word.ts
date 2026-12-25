/// <reference types="vite/client" />
import { Buffer } from "node:buffer";
import binary from "./requirements.doc?url&inline";
import xml from "./requirements.docx?url&inline";

function decode(url: string) {
	return Uint8Array.from(Buffer.from(url.split(",")[1], "base64")).buffer;
}

// Original test documents. AppKit wrote the binary DOC. The hand-authored
// OOXML places the UTF-8 bytes of 文 across a 4 KiB XML chunk boundary.
export const doc = decode(binary);
export const docx = decode(xml);
