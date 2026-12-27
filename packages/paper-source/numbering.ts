import { UploadError } from "./files";

function chinese(value: number, leading = true): string {
	const digits = "零一二三四五六七八九";
	if (value < 10) {
		return digits[value];
	}
	const position = Math.min(4, Math.floor(Math.log10(value)));
	const unit = 10 ** position;
	const name = "个十百千万"[position];
	const rest = value % unit;
	const prefix = leading && value < 20 ? "" : chinese(Math.floor(value / unit));
	return prefix + name + (rest ? (rest < unit / 10 ? "零" : "") + chinese(rest, false) : "");
}

// Preserve years and quantities which are part of the heading.
const prefixes = [
	/^第\s*[一二三四五六七八九十百千零〇两\d]+\s*[篇章节]/u,
	/^(?:[一二三四五六七八九十百千零〇]+[、.．]|[（(][一二三四五六七八九十百千零〇\d]+[）)])/u,
	/^\d{1,3}(?:[.．]\d{1,3})+[.．、]?(?=\s|\p{Script=Han}|$)/u,
	/^\d{1,3}(?:[、)）]|[.．](?!\d)|(?=\s))/u,
];

export function chapterNumbers() {
	let major = 0;
	let minor = 0;
	let sub = 0;
	return (level: 1 | 2 | 3, text: string) => {
		const normalized = text.normalize("NFKC");
		if (prefixes.some((pattern) => pattern.test(normalized))) {
			throw new UploadError("INVALID_HEADING", "请去掉手动添加的章节编号：" + text);
		}
		switch (level) {
			case 1:
				minor = sub = 0;
				return text === "结论" ? text : chinese(++major) + "、" + text;
			case 2:
				sub = 0;
				return "（" + chinese(++minor) + "）" + text;
			case 3:
				return ++sub + ". " + text;
		}
	};
}
