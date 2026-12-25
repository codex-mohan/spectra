import { describe, expect, it } from 'vitest';
import { normalizeProviderError } from '../index.js';

describe('normalizeProviderError', () => {
	it('preserves useful response diagnostics while redacting secrets', () => {
		const error = Object.assign(new Error('Provider rejected bearer sk-live-secret'), {
			status: 429,
			code: 'rate_limit_exceeded',
			response: {
				headers: {
					'retry-after': '2',
					'x-request-id': 'req_123',
					authorization: 'Bearer sk-live-secret',
				},
				body: 'request failed: api_key=sk-live-secret',
			},
		});

		const details = normalizeProviderError(error);

		expect(details).toMatchObject({
			kind: 'api',
			retryable: true,
			statusCode: 429,
			providerCode: 'rate_limit_exceeded',
			retryAfterMs: 2_000,
			responseHeaders: { 'retry-after': '2', 'x-request-id': 'req_123' },
		});
		expect(details.message).not.toContain('sk-live-secret');
		expect(details.responseBody).not.toContain('sk-live-secret');
	});

	it('classifies non-retryable failures and bounded response bodies', () => {
		const error = Object.assign(new Error('Context length exceeded'), {
			statusCode: 413,
			responseBody: 'x'.repeat(40_000),
		});

		const details = normalizeProviderError(error);

		expect(details).toMatchObject({ kind: 'context_overflow', retryable: false, statusCode: 413, responseBodyTruncated: true });
		expect(details.responseBody).toHaveLength(32_768);
	});

	it('classifies token-rate limits as retryable API failures instead of context overflow', () => {
		const details = normalizeProviderError(Object.assign(new Error('Too many tokens per minute'), { statusCode: 429 }));
		expect(details).toMatchObject({ kind: 'api', retryable: true, statusCode: 429 });
	});

	it('classifies explicit provider context-limit failures as overflow', () => {
		const details = normalizeProviderError(new Error(
			'400 Upstream request failed: Your request exceeded model token limit: 1048576 (requested: 2211114)',
		));
		expect(details).toMatchObject({ kind: 'context_overflow', retryable: false });
	});

	it('keeps tokens-per-request context failures classified as overflow', () => {
		const details = normalizeProviderError(new Error(
			'400 Context window exceeded: maximum 128000 tokens per request',
		));
		expect(details).toMatchObject({ kind: 'context_overflow', retryable: false });
	});

	it('does not classify an unrelated requested value as context overflow', () => {
		const details = normalizeProviderError(Object.assign(new Error('Invalid field requested: 42'), { statusCode: 400 }));
		expect(details).toMatchObject({ kind: 'api', statusCode: 400 });
	});

	it('classifies aborted requests without retrying', () => {
		const details = normalizeProviderError(new Error('Request aborted'), { aborted: true });
		expect(details).toMatchObject({ kind: 'aborted', retryable: false });
	});
});
