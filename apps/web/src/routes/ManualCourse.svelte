<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';

	let { busy, pending = $bindable(false) }: { busy: boolean; pending: boolean } = $props();

	let dialog: HTMLDialogElement;
	let error = $state('');
	let message = $state('');
	let warning = $state(false);

	async function add(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		if (busy || pending) return;
		const form = event.currentTarget;
		const body = new FormData(form);
		const name = body.get('name');
		if (typeof name !== 'string' || !name.trim()) {
			error = '请填写课程名称。';
			return;
		}
		pending = true;
		error = '';
		try {
			const response = await fetch(resolve('/courses'), { method: 'POST', body });
			const result = await response.json<
				| { ok: true; data: { analysisWarning: boolean } }
				| { ok: false; error: { message?: string } }
			>();
			if (!result.ok) {
				error = result.error.message ?? '添加课程失败，请刷新核对后重试。';
				return;
			}
			form.reset();
			dialog.close();
			warning = result.data.analysisWarning;
			message = warning
				? `已添加「${name.trim()}」，分析任务提交失败，请在课程卡片中重新分析。`
				: `已添加「${name.trim()}」。`;
			await refreshAll().catch(() => {
				warning = true;
				message += '课程列表刷新失败，请手动刷新数据。';
			});
		} catch {
			error = '无法确认课程是否已添加，请刷新核对后重试。';
		} finally {
			pending = false;
		}
	}
</script>

<div class="mb-3 flex flex-wrap items-center gap-3">
	<button
		type="button"
		class="cursor-pointer rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm text-blue-700 font-medium leading-5 shadow-sm hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-60"
		disabled={busy}
		onclick={() => {
			message = '';
			error = '';
			dialog.showModal();
		}}
	>
		手动添加课程
	</button>
	<span
		aria-live="polite"
		class="text-sm [overflow-wrap:anywhere] {warning ? 'text-amber-800' : 'text-emerald-700'}"
	>
		{message}
	</span>
</div>

<dialog
	bind:this={dialog}
	aria-labelledby="manual-heading"
	class="w-[90%] max-w-md rounded-2xl bg-white p-6 text-[#192641] shadow-xl backdrop:bg-slate-900/35"
	oncancel={(event) => {
		if (pending) event.preventDefault();
	}}
>
	<form method="POST" enctype="multipart/form-data" onsubmit={add} class="grid gap-4 text-sm">
		<h2 id="manual-heading" class="m-0 text-lg font-semibold">手动添加课程</h2>
		<label class="grid gap-2">
			课程名称
			<input
				type="text"
				name="name"
				required
				class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus-visible:outline-blue-600"
				disabled={pending}
			/>
		</label>
		<label class="grid gap-2">
			论文要求文档
			<input
				type="file"
				name="file"
				accept=".doc,.docx"
				required
				class="w-full text-slate-600"
				disabled={pending}
			/>
			<span class="text-slate-500">支持 .doc、.docx，最大 16 MiB。添加后将自动分析。</span>
		</label>
		{#if error}<div class="text-red-700" role="alert">{error}</div>{/if}
		<div class="flex justify-end gap-3">
			<button
				type="button"
				class="cursor-pointer rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm text-blue-700 hover:bg-blue-50 disabled:opacity-60"
				disabled={pending}
				onclick={() => dialog.close()}
			>
				取消
			</button>
			<button
				type="submit"
				class="cursor-pointer rounded-lg bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-60"
				disabled={busy}
			>
				{pending ? '正在添加…' : '添加课程'}
			</button>
		</div>
	</form>
</dialog>
