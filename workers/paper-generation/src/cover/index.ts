import { escapeHtml } from "../escape";
import logo from "./logo.png?url&inline";
export { default as coverCss } from "./cover.css?raw";
export { layoutCoverTitle } from "./title";

const calendar = new Intl.DateTimeFormat("en", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "numeric",
});

export function academicTerm(date: Date) {
	const parts = calendar.formatToParts(date);
	const year = Number(parts.find((part) => part.type === "year")?.value);
	const month = Number(parts.find((part) => part.type === "month")?.value);
	const start = month >= 9 ? year : year - 1;
	return `${start}-${start + 1}学年第${month >= 2 && month <= 8 ? 2 : 1}学期`;
}

const details = [
	["学院", "金融学院"],
	["专业", "金融学"],
	["班级", "金融国际231"],
	["学号", "23131116"],
	["学生姓名", "王淏冉"],
	["成绩", ""],
];

export function renderCover(courseName: string, title: string, date: Date) {
	return `<section class="cover">
		<div class="cover-logo"><img src="${logo}" alt="北京金融科技学院"></div>
		<div class="cover-heading">
			<div class="cover-course">${escapeHtml(courseName)}</div>
			<div>论文</div>
			<div class="cover-term">${academicTerm(date)}</div>
		</div>
		<div class="cover-title">
			<div>题目</div>
			<div><div class="cover-title-line"><span>${escapeHtml(title)}</span></div></div>
		</div>
		<dl class="cover-details">${details
			.map(([label, value]) => `<dt><span>${label}</span>：</dt><dd>${value}</dd>`)
			.join("")}</dl>
	</section>`;
}
