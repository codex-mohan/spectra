import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Model, Usage } from '@mohanscodex/spectra-ai';
import { BudgetExceededError, RunBudget, canRetryRequest, selectModel, withModelFallback } from '../limits.js';

const small: Model = { id: 'small', provider: 'fixture', api: 'fixture', name: 'Small', contextWindow: 8192 };
const large: Model = {
	...small, id: 'large', tools: true, reasoning: true, contextWindow: 128000,
	input: ['text', 'image'], reasoningEfforts: ['low', 'medium'],
	cost: { input: 10, output: 20, cacheRead: 1, cacheWrite: 12 },
};
const usage: Usage = { input: 1000, output: 200, totalTokens: 1200, cacheRead: 400, cacheWrite: 0, inputUncached: 600 };
const transient = Object.assign(new Error('unavailable'), { status: 503 });
afterEach(() => { vi.useRealTimers(); });

describe('RunBudget', () => {
	it('does not mutate limits or count an operation refused by an ancestor', () => {
		const limits = { maxToolCalls: 1, maxTurns: 2, maxAttempts: 2 };
		const shared = new RunBudget(limits);
		limits.maxToolCalls = 100;
		const a = shared.child();
		const b = shared.child();
		a.turn();
		a.attempt();
		a.toolCall();
		b.turn();
		b.attempt();
		expect(() => b.toolCall()).toThrow(/maxToolCalls/);
		expect(() => b.turn()).toThrow(/maxTurns/);
		expect(() => b.attempt()).toThrow(/maxAttempts/);
		expect(b.snapshot()).toMatchObject({ toolCalls: 0, turns: 1, attempts: 1 });
		expect(shared.snapshot()).toMatchObject({ toolCalls: 1, turns: 2, attempts: 2 });
	});

	it('charges cache-aware costs and keeps full usage even when a child exceeds its budget', () => {
		const root = new RunBudget({ maxTokens: 2400 });
		const agent = root.child({ maxCost: 0.01 });
		const summary = agent.child();
		expect(() => summary.record(usage, large)).toThrow(/maxCost/);
		for (const ledger of [root, agent, summary]) {
			expect(ledger.snapshot().tokens).toBe(1200);
			expect(ledger.snapshot().cost).toBeCloseTo(0.0104);
		}
		root.record(usage, large);
		expect(() => root.turn()).toThrow(/maxTokens/);
		expect(root.snapshot().tokens).toBe(2400);
	});

	it('reserves parallel tool calls atomically without charging a refused batch', () => {
		const shared = new RunBudget({ maxToolCalls: 2 });
		const first = shared.child();
		first.toolCalls(2);
		const second = shared.child();
		expect(() => second.toolCalls(1)).toThrow(/maxToolCalls/);
		expect(first.snapshot().toolCalls).toBe(2);
		expect(second.snapshot().toolCalls).toBe(0);
		expect(shared.snapshot().toolCalls).toBe(2);

		const child = new RunBudget({ maxToolCalls: 3 }).child({ maxToolCalls: 1 });
		expect(() => child.toolCalls(2)).toThrow(/maxToolCalls/);
		expect(child.snapshot().toolCalls).toBe(0);
	});

	it('rejects unknown prices for strict spending limits and honors reported charges', () => {
		const root = new RunBudget({ maxCost: 1 });
		expect(() => root.child().attempt(small)).toThrow(/unknown price/);
		expect(root.snapshot().attempts).toBe(0);
		root.record({ ...usage, cost: { input: 0.5, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.6 } }, small);
		expect(root.snapshot().cost).toBe(0.6);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		root.record({ ...usage, cost: zero }, { ...small, cost: zero });
		expect(() => root.record({ ...usage, cost: zero }, small)).toThrow(/unknown price/);
		expect(root.snapshot().unpricedTokens).toBe(1200);
		expect(() => root.check()).toThrow(BudgetExceededError);
	});

	it('observes the earliest deadline and still accounts for late responses', () => {
		vi.useFakeTimers();
		const root = new RunBudget({ timeoutMs: 500 });
		vi.advanceTimersByTime(100);
		const child = root.child({ timeoutMs: 1000 });
		expect(child.remainingMs()).toBe(400);
		expect(child.child({ timeoutMs: 5 }).remainingMs()).toBe(5);
		vi.advanceTimersByTime(400);
		expect(child.remainingMs()).toBe(0);
		expect(() => child.check()).toThrow(/timeoutMs/);
		expect(() => child.record(usage, large)).toThrow(/timeoutMs/);
		expect(root.snapshot().tokens).toBe(1200);
	});

	it('validates limits before execution and rejects corrupted usage without poisoning totals', () => {
		for (const maxAttempts of [-1, 2.5, NaN, Infinity]) expect(() => new RunBudget({ maxAttempts })).toThrow(RangeError);
		const budget = new RunBudget({ maxToolCalls: 0 });
		expect(() => budget.toolCall()).toThrow(BudgetExceededError);
		expect(() => budget.record({ ...usage, totalTokens: -1 })).toThrow(RangeError);
		expect(budget.snapshot().tokens).toBe(0);
		expect(budget.remainingMs()).toBeUndefined();
		budget.record({ ...usage, totalTokens: 0 });
		expect(budget.snapshot()).toMatchObject({ tokens: 1200, unpricedTokens: 1200 });
	});
});

describe('model routes', () => {
	it('keeps priority order, rejects unknown capabilities and never silently overrides an explicit model', () => {
		const pool = [small, large];
		expect(selectModel(pool)).toBe(small);
		expect(selectModel(pool, { tools: true, reasoningEffort: 'medium', input: ['image'], minContextWindow: 9000 })).toBe(large);
		expect(() => selectModel(pool, { tools: true, preferred: small })).toThrow(/No compatible/);
		expect(() => selectModel(pool, { reasoningEffort: 'max' })).toThrow(/No compatible/);
		expect(() => selectModel(pool, { input: ['file'] })).toThrow(/No compatible/);
	});

	it('bounds retries and excludes cancellations, permanent failures and committed requests', () => {
		const state = { attempt: 1, maxAttempts: 2 };
		expect(canRetryRequest(transient, state)).toBe(true);
		expect(canRetryRequest({ status: 429 }, state)).toBe(true);
		expect(canRetryRequest({ status: 403 }, state)).toBe(false);
		expect(canRetryRequest({ kind: 'network', message: 'redacted', retryable: true }, state)).toBe(true);
		expect(canRetryRequest({ kind: 'context_overflow', statusCode: 503 }, state)).toBe(false);
		expect(canRetryRequest({ name: 'AbortError', statusCode: 503 }, state)).toBe(false);
		expect(canRetryRequest(transient, { ...state, committed: true })).toBe(false);
		expect(canRetryRequest(transient, { ...state, attempt: 2 })).toBe(false);
		expect(canRetryRequest(transient, { ...state, signal: AbortSignal.abort() })).toBe(false);
		expect(canRetryRequest(new BudgetExceededError('timeoutMs', 1, 2), state)).toBe(false);
	});

	it('charges each fallback attempt and stops on exhausted budgets', async () => {
		const budget = new RunBudget({ maxAttempts: 2 });
		const route = vi.fn(async (model: Model) => {
			if (model === small) throw transient;
			return model.id;
		});
		expect(await withModelFallback([small, large], route, { budget })).toBe('large');
		expect(budget.snapshot().attempts).toBe(2);
		await expect(withModelFallback([small, large], route, { budget })).rejects.toThrow(/maxAttempts/);
		expect(route).toHaveBeenCalledTimes(2);
	});

	it('never retries an externally visible action even when the transport fails', async () => {
		const action = vi.fn(async (_model: Model, commit: () => void) => {
			commit();
			throw transient;
		});
		await expect(withModelFallback([small, large], action)).rejects.toBe(transient);
		expect(action).toHaveBeenCalledTimes(1);
	});

	it('does not route after a partial response commits and still charges the attempt', async () => {
		const budget = new RunBudget({ maxAttempts: 4 });
		const streamedPartial = vi.fn(async (_model: Model, commit: () => void) => {
			commit();
			throw transient;
		});
		await expect(withModelFallback([small, large], streamedPartial, { budget })).rejects.toBe(transient);
		expect(streamedPartial).toHaveBeenCalledTimes(1);
		expect(budget.snapshot().attempts).toBe(1);
	});
});
