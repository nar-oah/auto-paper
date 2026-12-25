<script lang="ts">
	import type { ActionData } from './$types';

	let { feedback }: { feedback: NonNullable<ActionData> } = $props();
</script>

{#if feedback.queued}
	<span class="text-blue-700">已提交 {feedback.queued} 个分析任务。</span>
{:else if !feedback.error}
	<span class="text-slate-600">没有需要分析的文档。</span>
{/if}
{#if feedback.error}
	<span class="text-red-700">{feedback.error}</span>
{/if}
