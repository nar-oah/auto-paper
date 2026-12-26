// Only locally authored codes may cross the storage / API boundary.
export class SyncError extends Error {
	constructor(
		readonly code: string,
		readonly retryable = false,
	) {
		super(code);
	}
}

export function syncError(error: unknown): SyncError {
	return error instanceof SyncError ? error : new SyncError("INTERNAL", true);
}
