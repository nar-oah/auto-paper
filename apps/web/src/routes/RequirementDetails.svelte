<script lang="ts">
	import type { PaperRequirement } from './analysis.server';

	let { requirement }: { requirement: PaperRequirement } = $props();
</script>

<details
	open
	class="mt-3 rounded-xl bg-[#f5f8fd] px-4 text-sm text-slate-700 leading-6 [overflow-wrap:anywhere]"
>
	<summary class="cursor-pointer py-2.5 text-blue-700 font-medium focus-visible:outline-blue-600">
		论文要求
	</summary>
	<div class="space-y-3 pb-4">
		{#if requirement.titles.length}
			<div>
				<h4 class="m-0 text-slate-800 font-semibold">论文题目</h4>
				<ol class="m-0 list-decimal pl-5">
					{#each requirement.titles as title, index (index)}
						<li class="whitespace-pre-line">{title}</li>
					{/each}
				</ol>
			</div>
		{/if}
		{#if requirement.requirements.length}
			<div>
				<h4 class="m-0 text-slate-800 font-semibold">写作与提交要求</h4>
				<ul class="m-0 list-disc pl-5">
					{#each requirement.requirements as item, index (index)}
						<li class="whitespace-pre-line">{item}</li>
					{/each}
				</ul>
			</div>
		{/if}
		<dl
			class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-[#dfe7f2] pt-3"
		>
			<dt class="text-slate-500">提交地点</dt>
			<dd class="m-0 whitespace-pre-line">{requirement.submissionLocation ?? '未说明'}</dd>
			<dt class="text-slate-500">接收人</dt>
			<dd class="m-0 whitespace-pre-line">{requirement.submissionRecipient ?? '未说明'}</dd>
			<dt class="text-slate-500">提交时间</dt>
			<dd class="m-0 whitespace-pre-line">{requirement.submissionTime ?? '未说明'}</dd>
		</dl>
	</div>
</details>
