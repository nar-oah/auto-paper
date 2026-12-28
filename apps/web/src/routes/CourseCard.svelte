<script lang="ts">
	import { resolve } from '$app/paths';
	import type { ActionData } from './$types';
	import type { Course, PaperAction } from './paper';
	import AnalysisFeedback from './AnalysisFeedback.svelte';
	import RequirementDetails from './RequirementDetails.svelte';
	import SyncStatus from './SyncStatus.svelte';

	const colors = [
		'bg-blue-50 text-blue-600',
		'bg-violet-50 text-violet-600',
		'bg-teal-50 text-teal-600',
		'bg-orange-50 text-orange-600'
	];

	let {
		course,
		index,
		busy = false,
		submitting = null,
		feedback = null,
		onPaper
	}: {
		course: Course;
		index: number;
		busy?: boolean;
		submitting?: string | null;
		feedback?: ActionData;
		onPaper?: (action: PaperAction) => Promise<boolean> | undefined;
	} = $props();

	let generating = $state(false);
	let generated = $state<string>();
	let pdfReady = $derived(
		course.paper && (course.paper.pdfReady || generated === course.paper.version)
	);

	async function generate() {
		const version = course.paper?.version;
		generating = true;
		generated = undefined;
		try {
			if (await onPaper?.('generate')) generated = version;
		} finally {
			generating = false;
		}
	}
</script>

<article
	class="min-w-0 flex flex-col rounded-2xl border border-[#e2e8f2] bg-white shadow-[0_3px_12px_#18336406]"
>
	<header class="flex items-start gap-3 p-5 sm:p-6">
		<div
			class="size-11 flex shrink-0 items-center justify-center rounded-xl {colors[
				index % colors.length
			]}"
		>
			<svg
				aria-hidden="true"
				viewBox="0 0 24 24"
				width="25"
				height="25"
				fill="none"
				stroke="currentColor"
				stroke-width="1.7"
				stroke-linejoin="round"
			>
				<path d="M6 3.5h14v17H6A2 2 0 0 1 4 18.5v-13a2 2 0 0 1 2-2Z" />
				<path d="M4 18.5a2 2 0 0 1 2-2h14M11 3.5v8l2.5-1.8 2.5 1.8v-8" />
			</svg>
		</div>
		<div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
			<h2 class="m-0 text-lg font-semibold leading-6">{course.name}</h2>
			<p class="mb-0 mt-1 text-xs text-slate-500 leading-4">
				{course.sourceName} · 课程 ID {course.id}
			</p>
		</div>
		{#if course.source !== 'manual'}
			<SyncStatus status={course.syncStatus} />
		{/if}
	</header>
	{#if course.paperReady}
		<div class="mx-5 mb-4 rounded-xl bg-slate-50 px-3.5 py-3 text-sm leading-5 sm:mx-6">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<span class="text-slate-600">{course.paper ? '论文源文件' : '尚未上传论文'}</span>
				<label
					class="flex cursor-pointer items-center gap-1.5 font-medium"
					title={course.submittedAt ? '提交于 ' + course.submittedAt : '标记提交不会上传论文'}
				>
					<input
						type="checkbox"
						checked={course.submitted}
						disabled={busy}
						class="m-0 size-4 cursor-pointer accent-blue-600"
						onchange={(event) => {
							event.currentTarget.checked = course.submitted;
							void onPaper?.('submission');
						}}
					/>
					已提交
				</label>
			</div>
			{#if course.paper}
				<p class="mb-0 mt-2 font-medium [overflow-wrap:anywhere]">{course.paper.title}</p>
				<p class="mb-0 mt-1 text-xs text-slate-500 tabular-nums">
					上传于 {course.paper.uploadedAt}
				</p>
				<div class="mt-3 flex flex-wrap items-center gap-3" aria-live="polite">
					<button
						class="cursor-pointer rounded-lg bg-blue-600 px-3 py-1.5 text-sm text-white font-medium hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
						type="button"
						disabled={busy}
						onclick={generate}
					>
						{generating ? '正在生成 PDF…' : pdfReady ? '重新生成 PDF' : '生成 PDF'}
					</button>
					{#if pdfReady}
						<button
							class="cursor-pointer bg-transparent p-0 text-sm text-blue-700 font-medium hover:underline disabled:opacity-60"
							type="button"
							disabled={busy}
							onclick={() => onPaper?.('pdf')}
						>
							下载 PDF
						</button>
						{#if generated === course.paper.version}
							<span class="text-xs text-emerald-700">生成成功</span>
						{/if}
					{/if}
				</div>
			{/if}
			<div class="mt-2 flex flex-wrap gap-x-4 gap-y-1">
				<button
					class="cursor-pointer bg-transparent p-0 text-sm text-blue-700 hover:underline disabled:opacity-60"
					type="button"
					disabled={busy}
					onclick={() => onPaper?.('upload')}
				>
					{course.paper ? '重新上传' : '上传论文'}
				</button>
				{#if course.paper}
					<button
						class="cursor-pointer bg-transparent p-0 text-sm text-blue-700 hover:underline disabled:opacity-60"
						type="button"
						disabled={busy}
						onclick={() => onPaper?.('download')}
					>
						下载源文件
					</button>
					<button
						class="ml-auto cursor-pointer bg-transparent p-0 text-sm text-red-700 hover:underline disabled:opacity-60"
						type="button"
						disabled={busy}
						onclick={() => onPaper?.('delete')}
					>
						删除
					</button>
				{/if}
			</div>
		</div>
	{/if}
	<div class="mx-5 flex flex-1 flex-col border-t border-slate-100 pt-4 sm:mx-6">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h3 class="m-0 flex items-center gap-2 text-sm font-medium">
				{#if course.requirementCount}
					<span class="text-emerald-700">已获取论文要求</span>
					<span
						class="rounded-md bg-emerald-50 px-1.5 text-xs text-emerald-700 font-semibold leading-5"
					>
						{course.requirementCount} 份
					</span>
				{:else if !course.materials || course.materials.some((file) => file.downloaded && file.analysisStatus === 'unavailable')}
					<span class="text-red-700">论文要求加载失败</span>
				{:else}
					<span class="text-slate-600">暂未获取论文要求</span>
				{/if}
			</h3>
			<span class="text-xs text-slate-500">候选资料 {course.candidateCount}</span>
		</div>
		{#if course.materials === null}
			<p class="my-auto py-6 text-center text-sm text-red-700">资料列表加载失败，请刷新重试</p>
		{:else if course.materials.length === 0}
			<p class="my-auto flex items-center justify-center gap-2 py-7 text-sm text-slate-500">
				<svg
					aria-hidden="true"
					width="20"
					height="20"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.6"
					stroke-linejoin="round"
				>
					<path
						d="M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18"
					/>
				</svg>
				暂无候选资料
			</p>
		{:else}
			<ul class="my-2 list-none p-0">
				{#each course.materials as file (`${file.nodeId}:${file.kind}:${file.id}`)}
					<li class="py-2.5">
						<div class="flex items-center gap-3">
							<svg
								aria-hidden="true"
								class="shrink-0"
								width="27"
								height="32"
								viewBox="0 0 27 32"
								fill="none"
							>
								<path
									d="M6 1h11l8 8v20a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2"
									fill="#EDF4FF"
									stroke="#ADC9FA"
								/>
								<path d="M17 1v6a2 2 0 0 0 2 2h6" fill="#C6DDFF" stroke="#ADC9FA" />
								<rect y="12" width="18" height="15" rx="3" fill="#3775EA" />
								<path
									d={file.extension ? 'm4.5 16 2 7L9 16l2.5 7 2-7' : 'M4 17h10M4 21h7'}
									stroke="white"
									stroke-width="1.6"
									stroke-linecap="round"
									stroke-linejoin="round"
								/>
							</svg>
							<div class="min-w-0 flex-1">
								<div class="text-sm leading-5 [overflow-wrap:anywhere]">{file.name}</div>
								<div
									class="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 leading-4"
								>
									{file.extension?.toUpperCase() ?? (file.kind === 'exam' ? '考试' : '作业')}
									<span class="size-0.75 rounded-full bg-slate-300"></span>
									{#if !file.downloaded}
										<span class="text-red-700">{file.extension ? '下载失败' : '获取失败'}</span>
									{:else if file.requirement}
										<span class="text-emerald-700">已识别论文要求</span>
									{:else if file.analysisStatus === 'succeeded'}
										已分析，未发现论文要求
									{:else if file.analysisStatus === 'failed'}
										<span class="text-red-700">
											{file.quotaExceeded ? '分析失败，AI 额度不足' : '分析失败'}
										</span>
									{:else if file.analysisStatus === 'unavailable'}
										<span class="text-red-700">
											{file.invalidResult ? '分析结果格式异常，请联系管理员' : '分析结果加载失败'}
										</span>
									{:else if file.analysisStatus === 'queued' || file.analysisStatus === 'running'}
										<span class="text-blue-700">
											{file.analysisStatus === 'queued' ? '等待分析' : '分析中'}
										</span>
									{:else}
										未分析
									{/if}
								</div>
							</div>
							{#if file.downloaded && file.extension}
								<a
									href={resolve('/courses/[id]/materials/[nodeId]/[materialId]/file', {
										id: String(course.id),
										nodeId: String(file.nodeId),
										materialId: String(file.id)
									})}
									data-sveltekit-reload
									aria-label={`下载原件：${file.name}`}
									title="下载原件"
									class="size-9 flex shrink-0 items-center justify-center rounded-lg text-blue-600 transition-colors hover:bg-blue-50 focus-visible:outline-blue-600"
								>
									<svg
										aria-hidden="true"
										width="19"
										height="19"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										stroke-width="1.8"
										stroke-linecap="round"
										stroke-linejoin="round"
									>
										<path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
									</svg>
								</a>
							{/if}
						</div>
						{#if file.content}
							<details class="mt-2 text-sm text-slate-700 leading-6 [overflow-wrap:anywhere]">
								<summary class="cursor-pointer text-blue-700 focus-visible:outline-blue-600">
									查看原文
								</summary>
								<p class="mb-0 mt-1 whitespace-pre-wrap">{file.content}</p>
							</details>
						{/if}
						{#if file.requirement}
							<RequirementDetails requirement={file.requirement} />
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</div>
	<footer
		class="flex flex-wrap items-center gap-1.5 px-5 pb-5 text-xs text-slate-500 tabular-nums sm:px-6"
	>
		<svg
			aria-hidden="true"
			width="14"
			height="14"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.8"
			stroke-linecap="round"
			stroke-linejoin="round"
		>
			<circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
		</svg>
		更新于 {course.updatedAt}
		<button
			type="submit"
			form="reanalyze"
			name="target"
			value={course.id}
			disabled={busy || !course.canAnalyze}
			title="只处理尚未分析、分析失败或未发现论文要求的资料"
			class="ml-auto shrink-0 cursor-pointer rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-sm text-blue-700 font-medium leading-5 transition-colors hover:bg-blue-50 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
		>
			{submitting === String(course.id) ? '正在提交…' : '重新分析'}
		</button>
		<div class="w-full leading-5 empty:hidden" aria-live="polite">
			{#if feedback?.target === String(course.id)}
				<AnalysisFeedback {feedback} />
			{/if}
		</div>
	</footer>
</article>
