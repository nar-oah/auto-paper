<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { refreshAll } from '$app/navigation';
	import campus from '#lib/assets/campus.svg';
	import logo from '#lib/assets/favicon.svg';
	import type { ActionData, PageProps, SubmitFunction } from './$types';
	import AnalysisFeedback from './AnalysisFeedback.svelte';
	import CourseCard from './CourseCard.svelte';
	import SyncStatus from './SyncStatus.svelte';
	import ManualCourse from './ManualCourse.svelte';
	import PaperTools from './PaperTools.svelte';
	import type { Course, PaperAction } from './paper';
	import { isSyncing } from './sync';

	let { data, form }: PageProps = $props();
	let refreshing = $state(false);
	let submitting = $state<string | null>(null);
	let networkError = $state<ActionData>(null);
	let feedback = $derived(submitting ? null : (networkError ?? form));
	let paperTools = $state<{ run(action: PaperAction, course: Course): Promise<boolean> }>();
	let manualBusy = $state(false);
	let paperBusy = $state(false);
	let busy = $derived(refreshing || submitting !== null || paperBusy || manualBusy);
	let groups = $derived.by(() => {
		const courses = data.courses ?? [];
		return [
			{ name: '待编写', items: courses.filter((c) => c.paperReady && !c.submitted && !c.paper) },
			{ name: '待提交', items: courses.filter((c) => c.paperReady && !c.submitted && c.paper) },
			{ name: '论文状态待刷新', items: courses.filter((c) => !c.paperReady) },
			{ name: '已提交', items: courses.filter((c) => c.submitted) }
		].filter((group) => group.items.length);
	});
	let syncBeforeRefresh = $state(untrack(() => !!form?.syncMessage));
	let syncing = $derived(isSyncing(data.latest, syncBeforeRefresh));
	let analyzing = $derived(data.courses?.some((course) => course.analyzing));
	let visibilityState = $state<DocumentVisibilityState>();

	const submit: SubmitFunction = ({ formElement, formData, cancel }) => {
		const target = formElement.id === 'sync' ? 'sync' : formData.get('target');
		if (busy || typeof target !== 'string' || (target === 'sync' && syncing)) return cancel();
		submitting = target;
		networkError = null;
		return async ({ result, update }) => {
			try {
				if (result.type === 'error') {
					const error = '无法确认提交结果，请刷新后重试。';
					networkError = target === 'sync' ? { syncError: error } : { target, queued: 0, error };
					return;
				}
				syncBeforeRefresh = syncing || (target === 'sync' && result.type === 'success');
				await update({ refreshAll: true });
			} finally {
				submitting = null;
			}
		};
	};

	function enhanceForm(element: HTMLFormElement) {
		const action = enhance(element, submit);
		return () => action.destroy();
	}

	async function refresh() {
		if (busy) return;
		syncBeforeRefresh = syncing;
		refreshing = true;
		try {
			await refreshAll();
		} finally {
			refreshing = false;
		}
	}

	$effect(() => {
		if ((!syncing && !analyzing) || busy || visibilityState !== 'visible') return;
		const timer = setTimeout(() => void refresh(), 5000);
		return () => clearTimeout(timer);
	});
</script>

<svelte:document bind:visibilityState />

<svelte:head>
	<title>我的课程 · Auto Paper</title>
</svelte:head>

<div class="min-h-screen bg-[#f5f8fd] text-[#192641]">
	<header class="border-b border-[#e2e9f5] bg-white">
		<div
			class="mx-auto min-h-16 max-w-[1264px] flex flex-wrap items-center gap-3 px-4 py-3 sm:min-h-18 sm:px-8"
		>
			<div class="mr-auto flex items-center gap-2 text-xl font-bold tracking-tight">
				<img src={logo} alt="" width="36" height="36" />
				Auto Paper
			</div>
			<form
				id="sync"
				method="POST"
				action="?/sync"
				{@attach enhanceForm}
				class="order-last grow sm:order-none sm:grow-0"
			>
				<button
					type="submit"
					disabled={busy || syncing}
					title="同步课程和资料，可能启动考试或作业计时"
					class="w-full cursor-pointer rounded-lg border border-blue-200 bg-white px-3.5 py-2 text-sm text-blue-700 font-medium leading-5 shadow-sm transition-colors hover:bg-blue-50 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-60"
				>
					{submitting === 'sync' ? '正在提交…' : syncing ? '同步中…' : '同步课程'}
				</button>
			</form>
			<form
				id="reanalyze"
				method="POST"
				action="?/reanalyze"
				{@attach enhanceForm}
				class="order-last grow sm:order-none sm:grow-0"
			>
				<button
					type="submit"
					name="target"
					value="all"
					disabled={busy || !data.courses?.some((course) => course.canAnalyze)}
					title="只处理尚未分析、分析失败或未发现论文要求的资料"
					class="w-full cursor-pointer rounded-lg bg-blue-600 px-3.5 py-2 text-sm text-white font-medium leading-5 shadow-sm transition-colors hover:bg-blue-700 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-60"
				>
					{submitting === 'all' ? '正在提交…' : '重新分析全部课程'}
				</button>
			</form>
			<button
				type="button"
				onclick={refresh}
				disabled={busy}
				class="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-700 font-medium leading-5 shadow-sm transition-colors hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700 focus-visible:outline-blue-600 disabled:cursor-wait disabled:opacity-70"
			>
				<svg
					aria-hidden="true"
					class={refreshing ? 'motion-safe:animate-spin' : ''}
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.8"
					stroke-linecap="round"
					stroke-linejoin="round"
				>
					<path
						d="M20 5v6h-6m-10 8v-6h6M4.6 8a8 8 0 0 1 14.2-.8L20 11M4 13l1.2 3.8a8 8 0 0 0 14.2-.8"
					/>
				</svg>
				{refreshing ? '刷新中…' : '刷新数据'}
			</button>
		</div>
	</header>

	<main class="bg-[linear-gradient(180deg,#eaf2ff,transparent_320px)]">
		<div class="mx-auto max-w-[1264px] px-4 pb-12 sm:px-8">
			<div class="relative flex items-center justify-between py-8 sm:min-h-42 sm:py-10">
				<div class="md:max-w-[55%]">
					<div class="flex items-center gap-3">
						<h1 class="m-0 text-[28px] font-bold leading-tight sm:text-[32px]">我的课程</h1>
						{#if data.courses}
							<span class="rounded-full bg-[#dce9ff] px-3 py-1 text-sm text-[#295ac3] font-medium">
								共 {data.courses.length} 门
							</span>
						{/if}
					</div>
					<div
						class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-slate-600"
						aria-live="polite"
					>
						{#if data.latest}
							<span class="tabular-nums">
								最近同步 {data.latest.time ?? '暂无记录'}
							</span>
							<SyncStatus status={data.latest.status} />
						{:else}
							最近同步状态加载失败
						{/if}
					</div>
					<div aria-live="polite" class="text-sm leading-6">
						{#if syncing}
							<div class="text-blue-700">
								{feedback?.syncMessage ?? '正在同步课程。'}数据将自动刷新。
							</div>
						{/if}
						{#each data.latest?.issues ?? [] as issue (issue)}
							<div class="text-amber-800">{issue}</div>
						{/each}
						{#if feedback?.syncError}
							<div class="text-red-700">{feedback.syncError}</div>
						{:else if feedback?.target && (feedback.target === 'all' || !data.courses?.some((course) => String(course.id) === feedback.target))}
							<AnalysisFeedback {feedback} />
						{/if}
						{#if data.analysisError}
							<div class="text-red-700">{data.analysisError}</div>
						{/if}
						{#if analyzing}
							<span class="text-blue-700">正在分析资料，结果将自动刷新。</span>
						{/if}
					</div>
				</div>
				<img
					src={campus}
					alt=""
					class="absolute bottom-3 right-0 hidden w-[43%] max-w-[450px] md:block"
				/>
			</div>

			<ManualCourse {busy} bind:pending={manualBusy} />
			{#if data.courses && data.courses.length}
				<PaperTools courses={data.courses} {busy} bind:pending={paperBusy} bind:this={paperTools} />
				{#each groups as group (group.name)}
					<section class="mb-8">
						<h2 class="mb-3 mt-0 flex items-center gap-2 text-lg font-semibold">
							{group.name}
							<span
								class="rounded-full bg-slate-200/70 px-2 text-xs text-slate-600 tabular-nums leading-5"
							>
								{group.items.length}
							</span>
						</h2>
						<div class="grid items-start gap-5 md:grid-cols-2 xl:grid-cols-3">
							{#each group.items as course, index (course.id)}
								<CourseCard
									{course}
									{index}
									{busy}
									{submitting}
									{feedback}
									onPaper={(action: PaperAction) => paperTools?.run(action, course)}
								/>
							{/each}
						</div>
					</section>
				{/each}
			{:else}
				<section
					class="flex flex-col items-center rounded-2xl border border-[#e2e8f2] bg-white px-5 py-18 text-center shadow-[0_3px_12px_#18336406] sm:py-24"
				>
					<svg
						aria-hidden="true"
						width="100"
						height="78"
						viewBox="0 0 100 78"
						fill="none"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<ellipse cx="50" cy="69" rx="44" ry="5" fill="#EEF4FF" />
						<path
							d="M12 60V20a5 5 0 0 1 5-5h19l8 8h32a5 5 0 0 1 5 5v32"
							fill="#9FC3FF"
							stroke="#6498FA"
							stroke-width="1.5"
						/>
						<g transform="rotate(9 55 29)" stroke-width="1.5">
							<rect x="33" y="6" width="43" height="53" rx="4" fill="#fff" stroke="#82AEFF" />
							<path d="M42 17h16m-16 7h25m-25 7h20" stroke="#C1D8FF" stroke-width="3" />
						</g>
						<path
							d="M12 61v-2l7-22a5 5 0 0 1 5-3h62a4 4 0 0 1 4 5l-7 23a6 6 0 0 1-6 4H17a5 5 0 0 1-5-5Z"
							fill="#DBEAFF"
							stroke="#79A8FC"
							stroke-width="1.5"
						/>
						{#if !data.courses}
							<circle cx="78" cy="56" r="13" fill="#fff" stroke="#EF8F86" stroke-width="2" />
							<path d="M78 50v7m0 4v.1" stroke="#E86354" stroke-width="3" />
						{/if}
					</svg>
					<h2 class="mb-2 mt-5 text-lg font-semibold">
						{data.courses ? '暂无课程' : '课程加载失败'}
					</h2>
					<p class="m-0 text-sm text-slate-500 leading-6">
						{data.courses
							? '同步课程或手动添加课程后，可在这里查看资料和论文要求。'
							: '暂时无法获取课程列表，请稍后刷新重试。'}
					</p>
				</section>
			{/if}
		</div>
	</main>
</div>

<style>
	:global(body) {
		margin: 0;
		font-family: system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
	}
	:global(*),
	:global(*::before),
	:global(*::after) {
		box-sizing: border-box;
		border-width: 0;
		border-style: solid;
	}
	:global(button) {
		font-family: inherit;
	}
</style>
