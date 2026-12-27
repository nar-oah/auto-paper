import { decodeHTMLStrict } from "entities";
import { marked } from "marked";
import type { Token, Tokens } from "marked";
import { imagePath, UploadError } from "./files";
import { chapterNumbers } from "./numbering";
import { checkCitations, checkReference } from "./references";

export { pdfKey, safeName, UploadError } from "./files";

export type PaperBlock =
	| { kind: "abstract" | "keywords" | "body" | "references" | "reference" | "source"; text: string }
	| { kind: "heading"; level: 1 | 2 | 3; text: string }
	| { kind: "image"; path: string; caption: string }
	| { kind: "table"; header: Array<string>; rows: Array<Array<string>>; caption: string };

type BlockToken = Tokens.Heading | Tokens.Paragraph | Tokens.Table;

const visible = /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u;
const badLabel =
	/^(?:【?(?:摘\s*要|关\s*键\s*[词字]|参\s*考\s*文\s*献)】?|(?:图表?|表)?(?:资料|数据)?来源)(?=[:：\s]|$)/mu;
const captionPrefix = /^[图表](?:[题名]?\s*[:：]|\s*[\d一二三四五六七八九十]+|\s+|$)/u;

function unsupported(token: Token): never {
	throw new UploadError(
		"UNSUPPORTED_MARKDOWN",
		"不支持此 Markdown 结构，请删除原始 HTML、手动排版或特殊标记：" + token.raw.slice(0, 40),
	);
}

// Keep URLs as inert text, including GFM's automatic links in bibliography entries.
function plain(tokens: Array<Token>) {
	let value = "";
	for (const token of tokens) {
		if (token.type === "text" && !token.tokens) {
			value += decodeHTMLStrict(token.raw);
		} else if (token.type === "escape" || (token.type === "link" && token.autolink)) {
			value += token.text;
		} else {
			unsupported(token);
		}
	}
	if (/!\[[^\]\n]*\][([]/u.test(value)) {
		throw new UploadError("INVALID_IMAGE_PATH", "请检查图片的引用语法和路径。");
	}
	if (/[\t\r\u3000]|\*\*/u.test(value)) {
		throw new UploadError("UNSUPPORTED_MARKDOWN", "请去掉手动排版、加粗标记或 HTML 标签。");
	}
	return value;
}

function read(bytes: ArrayBuffer) {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new UploadError("INVALID_MARKDOWN", "Markdown 必须使用 UTF-8 编码。");
	}
	if (
		!/^[\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]+$/u.test(text) ||
		/^ +\S/mu.test(text)
	) {
		throw new UploadError("INVALID_MARKDOWN", "Markdown 为空、含非法字符或手动缩进。");
	}
	return marked.lexer(text).filter((token): token is BlockToken => {
		if (token.type === "space") {
			return false;
		}
		if (token.type === "heading" || token.type === "paragraph" || token.type === "table") {
			return true;
		}
		return unsupported(token);
	});
}

function introduction(tokens: Array<BlockToken>, blocks: Array<PaperBlock>) {
	const first = tokens[0];
	if (first?.type !== "paragraph") {
		throw new UploadError("INVALID_ABSTRACT", "请在标题后填写“摘要：内容”。");
	}
	const [abstract, adjacent, duplicate] = plain(first.tokens).split(/\n(?=关键词：)/u);
	if (
		!abstract.startsWith("摘要：") ||
		!visible.test(abstract.slice(3)) ||
		badLabel.test(abstract.slice(3))
	) {
		throw new UploadError("INVALID_ABSTRACT", "请在标题后填写“摘要：内容”。");
	}
	const second = tokens[1];
	const keywords = adjacent ?? (second?.type === "paragraph" ? plain(second.tokens) : "");
	if (
		duplicate !== undefined ||
		!keywords.startsWith("关键词：") ||
		/[、，,;\n]/u.test(keywords) ||
		keywords
			.slice(4)
			.split("；")
			.some((word) => !visible.test(word))
	) {
		throw new UploadError(
			"INVALID_KEYWORDS",
			"请在摘要后填写“关键词：词语；词语”，用中文分号分隔。",
		);
	}
	blocks.push(
		{ kind: "abstract", text: abstract.replaceAll("\n", " ") },
		{ kind: "keywords", text: keywords },
	);
	return adjacent ? 1 : 2;
}

const cell = ({ tokens }: Tokens.TableCell) => plain(tokens);

function tableBlock(table: Tokens.Table, caption: string) {
	const header = table.header.map(cell);
	const rows = table.rows.map((row) => row.map(cell));
	const lines = table.raw.trimEnd().split("\n").slice(2);
	// GFM silently drops excess cells. Reject rows that would lose data or bypass validation.
	for (const line of lines) {
		const cells = line
			.trim()
			.replaceAll(/\\./gu, "")
			.replaceAll(/^\||\|$/gu, "")
			.split("|");
		if (cells.length > header.length) {
			throw new UploadError("INVALID_TABLE", "表格数据列多于表头，请检查分隔符及竖线转义。");
		}
	}
	// Without a blank separator GFM treats a following source as a padded table row.
	const last = lines.at(-1);
	const source =
		last?.startsWith("资料来源：") && !last.includes("|") ? rows.pop()?.[0] : undefined;
	if (!rows.length || !header.some((text) => visible.test(text))) {
		throw new UploadError("INVALID_TABLE", "GFM 表格必须有表头和数据行。");
	}
	return { block: { kind: "table" as const, caption, header, rows }, source };
}

export function parseMarkdown(bytes: ArrayBuffer, directory: string) {
	const [heading, ...tokens] = read(bytes);
	if (heading?.type !== "heading" || heading.depth !== 1 || !heading.raw.startsWith("#")) {
		throw new UploadError("INVALID_TITLE", "请用唯一的一级标题（#）填写最终论文标题。");
	}
	const title = plain(heading.tokens).trim();
	if (!visible.test(title) || /[\p{Cc}\p{Default_Ignorable_Code_Point}]|\s{2}/u.test(title)) {
		throw new UploadError("INVALID_TITLE", "论文标题须为可见文本，请去掉连续空格和隐藏字符。");
	}
	const blocks: Array<PaperBlock> = [];
	const paths = new Set<string>();
	const number = chapterNumbers();
	let level = 0;
	let figures = 0;
	let tables = 0;
	let references = false;
	let entries = 0;

	function source(text: string) {
		if (
			!text.startsWith("资料来源：") ||
			!visible.test(text.slice(5)) ||
			badLabel.test(text.slice(5))
		) {
			throw new UploadError("INVALID_SOURCE", "请在对应图表下方填写独立的“资料来源：内容”。");
		}
		blocks.push({ kind: "source", text });
	}

	for (let i = introduction(tokens, blocks); i < tokens.length; i++) {
		const token = tokens[i];
		const previous = blocks.at(-1);
		if (previous?.kind === "image" || previous?.kind === "table") {
			source(token.type === "paragraph" ? plain(token.tokens) : "");
			continue;
		}
		if (references) {
			if (token.type !== "paragraph") {
				throw new UploadError(
					"INVALID_REFERENCE",
					"参考文献应位于文末，条目使用 [1]、[2] 连续编号。",
				);
			}
			for (const text of plain(token.tokens).split("\n")) {
				checkReference(text, ++entries);
				blocks.push({ kind: "reference", text });
			}
			continue;
		}
		if (token.type === "heading") {
			if (token.depth === 1) {
				throw new UploadError("INVALID_TITLE", "论文只能有一个一级标题（#）。");
			}
			const text = plain(token.tokens).trim();
			const depth = token.depth - 1;
			if (
				(depth !== 1 && depth !== 2 && depth !== 3) ||
				depth > level + 1 ||
				!visible.test(text) ||
				!token.raw.startsWith("##")
			) {
				throw new UploadError(
					"INVALID_HEADING",
					"章节须按 ##、###、#### 层级书写，不能跳级或留空。",
				);
			}
			if (depth === 1 && text === "参考文献") {
				references = true;
				blocks.push({ kind: "references", text });
			} else {
				if (depth !== 1 && text === "结论") {
					throw new UploadError("INVALID_HEADING", "请用 ## 结论 作为结论标题。");
				}
				if (badLabel.test(text)) {
					throw new UploadError(
						"INVALID_HEADING",
						"摘要和关键词使用段落，参考文献使用 ## 参考文献。",
					);
				}
				blocks.push({ kind: "heading", level: depth, text: number(depth, text) });
				level = depth;
			}
			continue;
		}
		if (token.type === "table") {
			throw new UploadError("INVALID_TABLE", "请在 GFM 表格前以独立段落填写“表：表名”。");
		}
		const [image, ...rest] = token.tokens;
		if (image?.type === "image" && typeof image.href === "string") {
			const path = imagePath(image.href, directory);
			const name = plain(image.tokens ?? []).trim();
			if (
				!visible.test(name) ||
				captionPrefix.test(name.normalize("NFKC")) ||
				image.title ||
				name.includes("\n")
			) {
				throw new UploadError(
					"INVALID_FIGURE",
					"图片描述仅填写图名，请勿添加图号、前缀或额外标题。",
				);
			}
			paths.add(path);
			if (paths.size > 20) {
				throw new UploadError("FILE_TOO_LARGE", "每门课最多 20 张图片。", 413);
			}
			blocks.push({ kind: "image", path, caption: "图" + ++figures + " " + name });
			if (rest.length) {
				const tail = plain(rest);
				source(tail.startsWith("\n") ? tail.slice(1) : "");
			}
			continue;
		}
		const text = plain(token.tokens);
		const next = tokens[i + 1];
		if (text.startsWith("表：")) {
			const name = text.slice(2).trim();
			if (
				next?.type !== "table" ||
				!visible.test(name) ||
				captionPrefix.test(name.normalize("NFKC")) ||
				text.includes("\n")
			) {
				throw new UploadError(
					"INVALID_TABLE",
					"请用独立的“表：表名”段落紧接 GFM 表格，不添加表号。",
				);
			}
			const table = tableBlock(next, "表" + ++tables + " " + name);
			blocks.push(table.block);
			if (table.source) {
				source(table.source);
			}
			i++;
			continue;
		}
		if (!visible.test(text) || badLabel.test(text) || /^(?:图|表)[:：]/mu.test(text)) {
			throw new UploadError(
				"INVALID_MARKDOWN",
				"请检查正文空段、重复标签、图表标题或资料来源位置。",
			);
		}
		blocks.push({ kind: "body", text: text.replaceAll("\n", " ") });
	}
	if (blocks.at(-1)?.kind === "image" || blocks.at(-1)?.kind === "table") {
		source("");
	}
	if (!blocks.some((block) => block.kind === "body")) {
		throw new UploadError("INVALID_MARKDOWN", "请在摘要和关键词之外提供可见的论文正文。");
	}
	checkCitations(blocks, entries);
	return { title, paths, blocks };
}
