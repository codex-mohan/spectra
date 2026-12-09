import { describe, expect, it } from 'vitest';
import { backgroundCompletion, backgroundCompletionTitle } from '../tui/utils/background-completion.js';

describe('background completion display', () => {
	it('formats one transcript line from job metadata', () => {
		expect(
			backgroundCompletion({
				jobNumber: 13,
				producer: 'bash',
				jobId: 'bg_13',
				state: 'completed',
				queuedAt: 1_000,
				settledAt: 173_000,
			}),
		).toEqual({
			jobNumber: 13,
			producer: 'bash',
			jobId: 'bg_13',
			state: 'completed',
			elapsed: '172.0s',
		});
		expect(backgroundCompletionTitle(backgroundCompletion({ jobNumber: 13, producer: 'bash', jobId: 'bg_13', state: 'completed' })!)).toBe('Background Job 13 Completed');
	});

	it('rejects metadata without a job id', () => {
		expect(backgroundCompletion(undefined)).toBeNull();
		expect(backgroundCompletion({ state: 'completed' })).toBeNull();
	});
});
