<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import {
		batchPdfs,
		deletePaper,
		download,
		downloadPdf,
		generatePdf,
		toggleSubmission,
		uploadPapers,
		type Course,
		type PaperAction,
		type UploadResult
	} from './paper';

	let {
		courses,
		busy,
		pending = $bindable(false)
	}: {
		courses: Course[];
		busy: boolean;
		pending: boolean;
	} = $props();

	let dialog = $state<HTMLDialogElement>();
	let documents: HTMLInputElement;
	let directory: HTMLInputElement;
	let target = $state<Course>();
	let results = $state<UploadResult[]>([]);
	let error = $state('');
	let skipped = $state('');
	let batchMessage = $state('');
	let batchErrors = $state<string[]>([]);
	let ready = $derived(courses.every((course) => course.paperReady));

	function choose(course?: Course) {
		target = course;
		error = '';
		results = [];
		dialog?.showModal();
	}

	async function perform(operation: () => Promise<boolean>) {
		if (busy || pending) return false;
		pending = true;
		error = '';
		skipped = '';
		batchMessage = '';
		batchErrors = [];
		try {
			if (await operation()) {
				await refreshAll();
				if (target) target = courses.find((course) => course.id === target?.id) ?? target;
			}
			return true;
		} catch (e) {
			error = e instanceof Error ? e.message : '操作失败，请刷新后重试。';
			return false;
		} finally {
			pending = false;
		}
	}

	function upload(input: HTMLInputElement) {
		const files = Array.from(input.files ?? []);
		input.value = '';
		if (!files.length || busy) return;
		results = [];
		void perform(() => uploadPapers(files, courses, target, (result) => results.push(result)));
	}

	function batch(action: 'generate' | 'pdf') {
		return perform(() =>
			batchPdfs(courses, action, (message, failure) => {
				batchMessage = message;
				if (failure) batchErrors.push(failure);
			})
		);
	}

	async function save(course?: Course) {
		skipped = await download(courses, course);
		return false;
	}

	export async function run(action: PaperAction, course: Course) {
		if (action === 'upload') {
			choose(course);
			return true;
		}
		return perform(async () => {
			if (action === 'download') return save(course);
			if (action === 'delete') return deletePaper(course);
			if (action === 'pdf') {
				await downloadPdf(course);
				return false;
			}
			if (action === 'generate') await generatePdf(course);
			else await toggleSubmission(course);
			return true;
		});
	}
</script>

<div class="mb-6 flex flex-wrap items-center gap-3">
	<button
		type="button"
		class="cursor-pointer rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm text-blue-700 font-medium leading-5 shadow-sm hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-60"
		disabled={busy || !ready}
		onclick={() => perform(() => save())}
	>
		下载全部需求
	</button>
	<button
		type="button"
		class="cursor-pointer rounded-lg bg-blue-600 px-4 py-2 text-sm text-white font-medium leading-5 shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
		disabled={busy || !ready}
		onclick={() => choose()}
	>
		批量上传论文
	</button>
	<button
		type="button"
		class="cursor-pointer rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm text-blue-700 font-medium leading-5 shadow-sm hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-60"
		disabled={busy || !ready}
		onclick={() => batch('generate')}
	>
		批量生成 PDF
	</button>
	<button
		type="button"
		class="cursor-pointer rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm text-blue-700 font-medium leading-5 shadow-sm hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-60"
		disabled={busy || !ready}
		onclick={() => batch('pdf')}
	>
		批量下载 PDF
	</button>
	<span class="text-sm text-slate-600">批量操作仅处理未提交的课程，上传和生成均跳过已有文件。</span>
	<div class="w-full text-sm leading-6 empty:hidden" aria-live="polite">
		{#if !ready}
			<div class="text-red-700">
				论文和提交状态加载不完整，请刷新后再操作。课程资料与分析仍可使用。
			</div>
		{/if}
		{#if batchMessage}
			<div class="text-blue-700">{batchMessage}</div>
		{/if}
		{#if batchErrors.length}
			<ul class="m-0 max-h-48 list-none overflow-auto p-0 text-red-700 [overflow-wrap:anywhere]">
				{#each batchErrors as failure, index (index)}
					<li>{failure}</li>
				{/each}
			</ul>
		{/if}
		{#if skipped}
			<div class="text-amber-800">{skipped}</div>
		{/if}
	</div>
</div>

{#if error && !dialog?.open}
	<div
		role="alert"
		class="fixed bottom-5 left-1/2 z-10 max-h-48 w-[90%] max-w-lg overflow-auto rounded-xl border border-red-200 bg-white p-4 text-sm text-red-700 leading-6 shadow-lg -translate-x-1/2"
	>
		<button
			type="button"
			class="float-right ml-2 cursor-pointer bg-transparent text-red-700"
			onclick={() => (error = '')}
		>
			关闭
		</button>
		{error}
	</div>
{/if}

<dialog
	bind:this={dialog}
	aria-labelledby="paper-heading"
	class="w-[90%] max-w-md rounded-2xl bg-white p-6 text-[#192641] shadow-xl backdrop:bg-slate-900/35"
	oncancel={(event) => {
		if (pending) event.preventDefault();
	}}
	onclose={() => (error = '')}
>
	<div class="flex items-start justify-between gap-2">
		<h2 id="paper-heading" class="m-0 text-lg font-semibold [overflow-wrap:anywhere]">
			{target ? `${target.paper ? '重新上传' : '上传论文'} · ${target.name}` : '批量上传论文'}
		</h2>
		<button
			type="button"
			class="shrink-0 cursor-pointer bg-transparent text-sm text-slate-600 hover:text-blue-700 disabled:opacity-50"
			disabled={pending}
			onclick={() => dialog?.close()}
		>
			关闭
		</button>
	</div>
	<p class="text-sm text-slate-600 leading-6">
		{target
			? '请选择这门课程的单份论文。'
			: '保留 manifest.json 或按课程名为 Markdown 文件命名。已有论文或已提交的课程会跳过。'}
		请按需求包内的 AGENTS.md 编写论文。PNG、JPEG 图片放在与 Markdown 同名的目录中，含图时请选择文件夹或
		ZIP。
	</p>
	<input
		hidden
		type="file"
		accept=".md,.zip"
		bind:this={documents}
		onchange={() => upload(documents)}
	/>
	<input
		hidden
		type="file"
		webkitdirectory
		bind:this={directory}
		onchange={() => upload(directory)}
	/>
	<div class="flex flex-wrap gap-3">
		<button
			type="button"
			disabled={busy}
			class="cursor-pointer rounded-lg bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-60"
			onclick={() => documents.click()}
		>
			选择 Markdown 或 ZIP
		</button>
		<button
			type="button"
			disabled={busy}
			class="cursor-pointer rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm text-blue-700 hover:bg-blue-50 disabled:opacity-60"
			onclick={() => directory.click()}
		>
			选择文件夹
		</button>
	</div>
	<div aria-live="polite" class="text-sm leading-6 [overflow-wrap:anywhere]">
		{#if pending}<p class="mb-0 text-blue-700">正在处理论文…</p>{/if}
		{#if error}<p class="mb-0 text-red-700">{error}</p>{/if}
		{#if results.length}
			<ul class="mb-0 max-h-56 list-none overflow-auto p-0">
				{#each results as result, index (index)}
					<li class={result.error ? 'text-red-700' : 'text-emerald-700'}>
						{result.fileName}：{result.error ?? '上传成功'}
					</li>
				{/each}
			</ul>
		{/if}
	</div>
</dialog>
