/** Metadata attached to the synthetic user message for a settled background job. */
export interface BackgroundCompletion {
	jobNumber: number;
	producer: string;
	jobId: string;
	state: string;
	elapsed?: string;
}

/** Read and normalize the background-completion metadata persisted on a user message. */
export function backgroundCompletion(value: unknown): BackgroundCompletion | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const jobId = typeof record.jobId === 'string' ? record.jobId : '';
	if (!jobId) return null;
	const queuedAt = typeof record.queuedAt === 'number' ? record.queuedAt : undefined;
	const settledAt = typeof record.settledAt === 'number' ? record.settledAt : undefined;
	return {
		jobNumber: typeof record.jobNumber === 'number' ? record.jobNumber : 0,
		producer: typeof record.producer === 'string' ? record.producer : 'task',
		jobId,
		state: typeof record.state === 'string' ? record.state : 'completed',
		...(queuedAt !== undefined
			? { elapsed: `${(((settledAt ?? Date.now()) - queuedAt) / 1000).toFixed(1)}s` }
			: {}),
	};
}

export function backgroundCompletionTitle(completion: BackgroundCompletion): string {
	const state = completion.state;
	return `Background Job ${completion.jobNumber} ${state[0]?.toUpperCase() ?? ''}${state.slice(1)}`;
}
