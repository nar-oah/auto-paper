// Puppeteer runs this function in Chromium after the print fonts have loaded.
export function layoutCoverTitle() {
	const course = document.querySelector<HTMLElement>(".cover-course");
	const line = document.querySelector<HTMLElement>(".cover-title-line");
	const text = line?.querySelector("span");
	if (!course || !line || !text) {
		throw new Error("Missing cover fields");
	}
	if (
		course.getBoundingClientRect().height >
		2 * Number.parseFloat(getComputedStyle(course).lineHeight)
	) {
		return "COURSE_NAME_TOO_LONG";
	}

	const title = text.textContent;
	const width = line.getBoundingClientRect().width;
	const measure = (value: string) => {
		text.textContent = value;
		return text.getBoundingClientRect().width;
	};
	if (measure(title) <= width) {
		return null;
	}

	// Balance both lines, preferring intact words and paired punctuation when possible.
	const words = new Intl.Segmenter("zh-CN", { granularity: "word" }).segment(title);
	let split = 0;
	let bestScore = Infinity;
	for (const { index } of new Intl.Segmenter("zh-CN").segment(title)) {
		if (index === 0) {
			continue;
		}
		const before = title.slice(0, index);
		const after = title.slice(index);
		const left = measure(before.trimEnd());
		if (left > width) {
			break;
		}
		const right = measure(after.trimStart());
		if (right > width) {
			continue;
		}
		const breaksWord =
			words.containing(index)?.index !== index ||
			(/[a-z0-9'’-]$/i.test(before) && /^[a-z0-9'’-]/i.test(after));
		const breaksPunctuation =
			/[\p{Ps}\p{Pi}—]\s*$/u.test(before) || /^[\p{Pe}\p{Pf}，。！？、：；…,.!?:;%％]/u.test(after);
		const score = Math.abs(left - right) + (breaksWord || breaksPunctuation ? width : 0);
		if (score <= bestScore) {
			bestScore = score;
			split = index;
		}
	}
	if (!split) {
		text.textContent = title;
		return "PAPER_TITLE_TOO_LONG";
	}

	text.textContent = title.slice(0, split).trimEnd();
	const second = document.createElement("div");
	second.className = line.className;
	second.textContent = title.slice(split).trimStart();
	line.insertAdjacentElement("afterend", second);
	return null;
}
