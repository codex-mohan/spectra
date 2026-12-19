import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
	AssistantMessageEventStream,
	registerProvider,
	type AssistantMessage,
	type Model,
	type Usage,
} from '@mohanscodex/spectra-ai';
import { Agent } from '../agent.js';
import { defineTool } from '../define-tool.js';
import { RunBudget } from '../limits.js';

const provider = 'budget-integration-fixture';
const model: Model = {
	id: 'main',
	name: 'Budget fixture',
	provider,
	api: 'fixture',
	contextWindow: 1024,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
};

function usage(totalTokens = 10): Usage {
	return { input: 6, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens };
}

function assistant(
	current: Model,
	content: AssistantMessage['content'],
	stopReason: AssistantMessage['stopReason'] = 'stop',
	totalTokens = 10,
): AssistantMessage {
	return {
		role: 'assistant',
		content,
		provider: current.provider,
		model: current.id,
		stopReason,
		timestamp: Date.now(),
		usage: usage(totalTokens),
	};
}

function completed(message: AssistantMessage): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	queueMicrotask(() => {
		events.push({ type: 'start', partial: message });
		events.push({ type: 'done', reason: message.stopReason, message });
		events.end(message);
	});
	return events;
}

describe('Agent RunBudget integration', () => {
	it('enforces turn limits across repeated tool turns', async () => {
		let providerCalls = 0;
		registerProvider({
			name: provider,
			stream(current) {
				providerCalls += 1;
				return completed(assistant(current, [{
					type: 'toolCall',
					id: `call-${providerCalls}`,
					name: 'noop',
					arguments: {},
				}], 'toolUse'));
			},
		});
		const execute = vi.fn(async () => 'ok');
		const noop = defineTool({
			name: 'noop',
			description: 'No-op',
			parameters: z.object({}),
			execute,
		});
		const budget = new RunBudget({ maxTurns: 2 });
		const agent = new Agent({ model, tools: [noop], budget });

		for await (const _event of agent.run('go')) { /* drain */ }

		expect(providerCalls).toBe(2);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(agent.errorMessage).toMatch(/Run budget exceeded: maxTurns \(2\)/);
		expect(budget.snapshot()).toMatchObject({ turns: 2, attempts: 2, toolCalls: 2 });
	});

	it('charges returned usage before another turn and stops on token exhaustion', async () => {
		let providerCalls = 0;
		registerProvider({
			name: provider,
			stream(current) {
				providerCalls += 1;
				return completed(assistant(current, [{ type: 'text', text: 'done' }], 'stop', 50));
			},
		});
		const budget = new RunBudget({ maxTokens: 40 });
		const agent = new Agent({ model, budget });

		for await (const _event of agent.run('go')) { /* drain */ }

		expect(providerCalls).toBe(1);
		expect(agent.errorMessage).toMatch(/Run budget exceeded: maxTokens \(40\)/);
		expect(budget.snapshot()).toMatchObject({ attempts: 1, tokens: 50 });
	});

	it('applies configured limits fresh to each run', async () => {
		let providerCalls = 0;
		registerProvider({
			name: provider,
			stream(current) {
				providerCalls += 1;
				return completed(assistant(current, [{ type: 'text', text: 'done' }], 'stop', 10));
			},
		});
		const agent = new Agent({ model, budget: { maxTokens: 15 } });

		for (const prompt of ['first', 'second']) {
			for await (const _event of agent.run(prompt)) { /* drain */ }
			expect(agent.errorMessage).toBeUndefined();
		}
		expect(providerCalls).toBe(2);
	});

	it('counts every retry attempt and refuses further calls after maxAttempts', async () => {
		let providerCalls = 0;
		registerProvider({
			name: provider,
			stream() {
				providerCalls += 1;
				throw Object.assign(new Error('temporary failure'), { status: 503 });
			},
		});
		const budget = new RunBudget({ maxAttempts: 2 });
		const agent = new Agent({
			model,
			budget,
			maxRetryDelayMs: 0,
			onRetry: () => ({ delay: 0 }),
		});

		for await (const _event of agent.run('go')) { /* drain */ }

		expect(providerCalls).toBe(2);
		expect(agent.errorMessage).toMatch(/Run budget exceeded: maxAttempts \(2\)/);
		expect(budget.snapshot()).toMatchObject({ attempts: 2, tokens: 0 });
	});

	it('reserves parallel tool calls atomically before any side effect', async () => {
		registerProvider({
			name: provider,
			stream(current) {
				return completed(assistant(current, [
					{ type: 'toolCall', id: 'one', name: 'effect', arguments: {} },
					{ type: 'toolCall', id: 'two', name: 'effect', arguments: {} },
				], 'toolUse'));
			},
		});
		const execute = vi.fn(async () => 'applied');
		const effect = defineTool({
			name: 'effect',
			description: 'Side effect',
			parameters: z.object({}),
			execute,
		});
		const budget = new RunBudget({ maxToolCalls: 1 });
		const agent = new Agent({ model, tools: [effect], budget, toolExecution: 'parallel' });

		for await (const _event of agent.run('go')) { /* drain */ }

		expect(execute).not.toHaveBeenCalled();
		expect(agent.errorMessage).toMatch(/Run budget exceeded: maxToolCalls \(1\)/);
		expect(budget.snapshot()).toMatchObject({ attempts: 1, toolCalls: 0 });
	});

	it('allows exactly the remaining sequential tool calls before stopping', async () => {
		registerProvider({
			name: provider,
			stream(current) {
				return completed(assistant(current, [
					{ type: 'toolCall', id: 'one', name: 'effect', arguments: {} },
					{ type: 'toolCall', id: 'two', name: 'effect', arguments: {} },
				], 'toolUse'));
			},
		});
		const execute = vi.fn(async () => 'applied');
		const effect = defineTool({
			name: 'effect',
			description: 'Side effect',
			parameters: z.object({}),
			execute,
		});
		const budget = new RunBudget({ maxToolCalls: 1 });
		const agent = new Agent({ model, tools: [effect], budget, toolExecution: 'sequential' });

		for await (const _event of agent.run('go')) { /* drain */ }

		expect(execute).toHaveBeenCalledTimes(1);
		expect(agent.errorMessage).toMatch(/Run budget exceeded: maxToolCalls \(1\)/);
		expect(budget.snapshot()).toMatchObject({ attempts: 1, toolCalls: 1 });
	});

	it('shares one attempt budget across structured-output repairs', async () => {
		let providerCalls = 0;
		registerProvider({
			name: provider,
			stream(current) {
				providerCalls += 1;
				return completed(assistant(current, [{ type: 'text', text: 'not json' }]));
			},
		});
		const budget = new RunBudget({ maxAttempts: 1 });
		const agent = new Agent({ model, budget });

		await expect(agent.generate('return json', {
			schema: z.object({ ok: z.boolean() }),
			schemaRetries: 2,
		})).rejects.toThrow(/maxAttempts \(1\)/);
		expect(providerCalls).toBe(1);
		expect(budget.snapshot().attempts).toBe(1);
	});

	it('cancels an in-flight stream when the shared deadline expires', async () => {
		let providerSignal: AbortSignal | undefined;
		registerProvider({
			name: provider,
			stream(current, _context, options) {
				const events = new AssistantMessageEventStream();
				const finish = () => {
					const aborted = assistant(current, [], 'aborted', 0);
					aborted.errorMessage = 'cancelled by budget';
					events.push({ type: 'error', reason: 'aborted', error: aborted });
					events.end(aborted);
				};
				providerSignal = options?.signal;
				if (providerSignal?.aborted) finish();
				else providerSignal?.addEventListener('abort', finish, { once: true });
				return events;
			},
		});
		const budget = new RunBudget({ timeoutMs: 25 });
		const agent = new Agent({ model, budget });

		for await (const _event of agent.run('wait')) { /* drain */ }

		expect(providerSignal?.aborted).toBe(true);
		expect(budget.snapshot().elapsedMs).toBeGreaterThanOrEqual(25);
		expect(agent.errorMessage).toMatch(/Run budget exceeded: timeoutMs \(25\)/);
	});

	it('shares one ledger with compaction summaries before the next model attempt', async () => {
		const summaryModel: Model = { ...model, id: 'summary' };
		const seenModels: string[] = [];
		registerProvider({
			name: provider,
			stream(current) {
				seenModels.push(current.id);
				return completed(assistant(
					current,
					[{ type: 'text', text: current.id === 'summary' ? 'short summary' : 'main answer' }],
					'stop',
					current.id === 'summary' ? 5 : 10,
				));
			},
		});
		const budget = new RunBudget({ maxAttempts: 1 });
		const agent = new Agent({
			model,
			budget,
			getApiKey: () => 'fixture-key',
			context: {
				compaction: {
					summaryModel,
					contextWindow: 256,
					reserveTokens: 20,
					thresholdTokens: 100,
					keepRecentTokens: 20,
					summaryMaxTokens: 50,
				},
			},
		});
		agent.restoreHistory([
			{ role: 'user', content: 'history ' + 'x'.repeat(2000), timestamp: 1 },
			{ role: 'user', content: 'continue', timestamp: 2 },
		]);

		for await (const _event of agent.run('next')) { /* drain */ }

		expect(seenModels).toEqual(['summary']);
		expect(agent.errorMessage).toMatch(/Run budget exceeded: maxAttempts \(1\)/);
		expect(budget.snapshot()).toMatchObject({ attempts: 1, tokens: 5 });
	});
});
