<script lang="ts">
	const statuses = {
		succeeded: { label: '同步成功', color: 'bg-emerald-50 text-emerald-700' },
		running: { label: '同步中', color: 'bg-blue-50 text-blue-700' },
		queued: { label: '等待同步', color: 'bg-slate-100 text-slate-600' },
		partial: { label: '部分成功', color: 'bg-amber-50 text-amber-700' },
		failed: { label: '同步失败', color: 'bg-red-50 text-red-700' }
	};

	let { status }: { status: keyof typeof statuses } = $props();
</script>

<span
	class="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium leading-4 {statuses[
		status
	].color}"
>
	<span class="size-1.5 rounded-full bg-current"></span>
	{statuses[status].label}
</span>
