import type { PageData } from './$types';

export function isSyncing(
	latest: Pick<NonNullable<PageData['latest']>, 'status' | 'time'> | null,
	previous: boolean
) {
	const status = latest?.status;
	if (status === 'running') return true;
	if (status === 'succeeded' || status === 'partial' || status === 'failed') return false;
	// A failed lookup or an empty history cannot confirm that a known run finished.
	return previous;
}
