import { describe, expect, it, vi } from 'vitest';
import { AssistantMessageEventStream, registerProvider, unregisterProvider } from '@mohanscodex/spectra-ai';
import type { AssistantMessage, Message, Model, ToolResultMessage } from '@mohanscodex/spectra-ai';
import { createAgentCompaction, estimateTotalTokens, inspectContextBudget, needsCompaction } from '../compaction.js';
import type { CompactionCheckpoint, CompactionOptions } from '../compaction.js';
import { BudgetExceededError, RunBudget } from '../limits.js';

const model: Model = { id: 'main', provider: 'fixture', api: 'fixture', name: 'Main', contextWindow: 1024 };
const user = (content: string): Message => ({ role: 'user', content, timestamp: 1 });
const old = user('x'.repeat(7000));
const latest = user('continue');
const call: AssistantMessage = {
	role: 'assistant', provider: model.provider, model: model.id, timestamp: 2,
	content: [{ type: 'toolCall', id: 'first', name: 'read', arguments: {} }],
	stopReason: 'toolUse', usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
};
const result: ToolResultMessage = {
	role: 'toolResult', toolCallId: 'first', toolName: 'read', timestamp: 3, isError: false,
	content: [{ type: 'text', text: 'evidence' }],
};
const compact = (options: CompactionOptions) => createAgentCompaction(
	{ keepRecentTokens: 1, ...options }, () => model, () => undefined,
);

describe('agent compaction', () => {
	it.each([8192, 16384, 32768, 131072])('retains pinned facts and a valid tool group at %i tokens', async contextWindow => {
		const prior = user('x'.repeat(contextWindow * 4));
		const fact = user('pin this');
		const history = [prior, fact, call, result, latest];
		const summarize = vi.fn(() => 'reduced');
		const output = await compact({ contextWindow, pinned: m => m === fact || m === result, summarize })(history);
		expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ messages: [prior] }));
		expect(output.slice(1)).toEqual([fact, call, result, latest]);
		expect(estimateTotalTokens(output)).toBeLessThan(contextWindow);
		expect(history[0]).toBe(prior);
	});

	it('uses a supplied tokenizer and fixed overhead, leaving unknown windows alone', async () => {
		const history = [user('x'.repeat(600)), latest];
		const summarize = vi.fn(() => 'done');
		expect(needsCompaction(history)).toBe(false);
		expect(await compact({ summarize })(history)).toBe(history);
		const transform = createAgentCompaction({ countTokens: text => text.length, summarize }, () => model, () => undefined, () => 300);
		expect((await transform(history))[0].content).toContain('done');
		expect(summarize).toHaveBeenCalledOnce();
	});

	it('caches a working copy, restores only matching checkpoints, and compacts later turns again', async () => {
		let checkpoint: CompactionCheckpoint | undefined;
		const summarize = vi.fn(() => 'summary');
		const transform = compact({ summarize, onCheckpoint: cp => { checkpoint = cp; } });
		const source = [old, latest];
		const output = await transform(source);
		expect(await transform([...source, latest])).toEqual([...output, latest]);
		expect(checkpoint).toBeDefined();
		const restored = compact({ summarize, checkpoint: JSON.parse(JSON.stringify(checkpoint)) });
		expect(await restored(structuredClone(source))).toEqual(output);
		expect(summarize).toHaveBeenCalledOnce();
		await compact({ summarize, checkpoint })([user('y'.repeat(7000)), latest]);
		await transform([...source, old, latest]);
		expect(summarize).toHaveBeenCalledTimes(3);
	});

	it('prunes old output before summarization while keeping artifact references', async () => {
		const large: ToolResultMessage = { ...result, content: [{ type: 'text', text: 'x'.repeat(8000) + ' artifact://ref' }] };
		const summarize = vi.fn(() => 'reduced');
		const output = await compact({ summarize, pruneProtectTokens: 0 })([call, large, latest]);
		expect(output[0]).toBe(call);
		expect(output[1]).toMatchObject({ toolCallId: 'first' });
		expect(JSON.stringify(output[1])).toContain('artifact://ref');
		expect(estimateTotalTokens(output)).toBeLessThan(819);
		expect(summarize).not.toHaveBeenCalled();
		expect(estimateTotalTokens([large])).toBeGreaterThan(819);
	});

	it('protects recent tool output before a prune-only reduction', async () => {
		const large: ToolResultMessage = { ...result, content: [{ type: 'text', text: 'x'.repeat(8000) + ' artifact://ref' }] };
		const summarize = vi.fn(() => 'reduced');
		const output = await compact({ summarize })([call, large, latest]);
		expect(summarize).toHaveBeenCalledOnce();
		expect(output[0].content).toContain('reduced');
	});

	it('uses the warm-cache suffix guard and prunes once the cache is cold', async () => {
		const wideModel: Model = { ...model, contextWindow: 32_768 };
		const large: ToolResultMessage = { ...result, content: [{ type: 'text', text: 'x'.repeat(80_000) + ' artifact://ref' }] };
		const suffix = user('m'.repeat(36_000));
		const summarize = vi.fn(() => 'summary');
		const transform = (messages: Message[]) =>
			createAgentCompaction({
				summarize,
				keepRecentTokens: 1,
				pruneProtectTokens: 0,
				pruneMinimumSavings: 0,
				pruneCacheWarmTokens: 8_000,
				pruneCacheIdleMs: 90 * 60_000,
			}, () => wideModel, () => undefined)(messages);

		suffix.timestamp = Date.now();
		const warmOutput = await transform([call, large, suffix]);
		expect(summarize).toHaveBeenCalledOnce();
		expect(warmOutput[0].content).toContain('summary');

		const coldSuffix = { ...suffix, timestamp: Date.now() - 91 * 60_000 };
		const coldOutput = await transform([call, large, coldSuffix]);
		expect(summarize).toHaveBeenCalledOnce();
		expect(JSON.stringify(coldOutput)).toContain('[Earlier tool output abbreviated]');
		expect(JSON.stringify(coldOutput)).toContain('artifact://ref');
	});

	it('keeps protected skill results out of prune-only reduction', async () => {
		const largeText = 'x'.repeat(8000) + ' artifact://ref';
		const protectedResults: ToolResultMessage[] = [
			{ ...result, toolName: 'skill', content: [{ type: 'text', text: largeText }] },
			{ ...result, toolName: 'read', content: [{ type: 'text', text: `[skill://test | text/markdown | immutable]\n${largeText}` }] },
		];
		for (const protectedResult of protectedResults) {
			const summarize = vi.fn(() => 'summary');
			const output = await compact({
				summarize,
				pruneProtectTokens: 0,
				pruneMinimumSavings: 0,
			})([call, protectedResult, latest]);
			expect(summarize).toHaveBeenCalledOnce();
			expect(output[0].content).toContain('summary');
		}
	});

	it('requires enough estimated savings before committing a prune-only reduction', async () => {
		const large: ToolResultMessage = { ...result, content: [{ type: 'text', text: 'x'.repeat(8000) + ' artifact://ref' }] };
		const summarize = vi.fn(() => 'summary');
		const output = await compact({
			summarize,
			pruneProtectTokens: 0,
			pruneMinimumSavings: 10_000,
		})([call, large, latest]);
		expect(summarize).toHaveBeenCalledOnce();
		expect(output[0].content).toContain('summary');
	});

	it('rescues an oversized newest tool result while preserving its call and artifact reference', async () => {
		const large: ToolResultMessage = {
			...result,
			content: [{ type: 'text', text: 'x'.repeat(8000) + '\nartifact://ref' }],
		};
		const summarize = vi.fn(() => 'summary');
		const history: Message[] = [user('start'), call, large];
		const output = await compact({ summarize })(history);
		expect(summarize).toHaveBeenCalledOnce();
		expect(output[1]).toBe(call);
		expect(output[2]).toMatchObject({ role: 'toolResult', toolCallId: 'first', toolName: 'read' });
		expect(JSON.stringify(output[2])).toContain('artifact://ref');
		expect(JSON.stringify(output[2])).toContain('[Tool output abbreviated to fit the context window]');
		expect(estimateTotalTokens(output)).toBeLessThan(estimateTotalTokens(history));
		expect(estimateTotalTokens(output)).toBeLessThanOrEqual(819);
	});

	it('prunes a tool-only tail without forcing a summary', async () => {
		const large: ToolResultMessage = {
			...result,
			content: [{ type: 'text', text: 'x'.repeat(8000) + ' artifact://ref' }],
		};
		const summarize = vi.fn(() => 'summary');
		const output = await compact({ summarize })([call, large]);
		expect(summarize).not.toHaveBeenCalled();
		expect(output[0]).toBe(call);
		expect(output[1]).toMatchObject({ role: 'toolResult', toolCallId: 'first' });
		expect(JSON.stringify(output[1])).toContain('artifact://ref');
		expect(estimateTotalTokens(output)).toBeLessThanOrEqual(819);
	});

	it('does not rescue protected skill or error results that exceed the context', async () => {
		const protectedResults: ToolResultMessage[] = [
			{ ...result, toolName: 'skill', content: [{ type: 'text', text: 'x'.repeat(8000) + ' artifact://ref' }] },
			{ ...result, isError: true, content: [{ type: 'text', text: 'x'.repeat(8000) + ' artifact://ref' }] },
		];
		for (const protectedResult of protectedResults) {
			const summarize = vi.fn(() => 'summary');
			const onError = vi.fn();
			const history: Message[] = [call, protectedResult];
			const output = await compact({ summarize, onError })(history);
			expect(output).toBe(history);
			expect(onError).toHaveBeenCalledOnce();
			expect(summarize).not.toHaveBeenCalled();
		}
	});

	it('keeps source on failed or oversized summaries and missing credentials', async () => {
		const history = [old, latest];
		const onError = vi.fn();
		for (const summarize of [undefined, () => { throw new Error('unavailable'); }, () => 'x'.repeat(9000)]) {
			expect(await compact({ summarize, onError })(history)).toBe(history);
		}
		expect(onError).toHaveBeenCalledTimes(3);
	});

	it('retries the cut after an oversized recent result while respecting the summary budget', async () => {
		const large: ToolResultMessage = { ...result, content: [{ type: 'text', text: 'x'.repeat(8000) }] };
		const summarize = vi.fn(() => 'summary');
		const transform = createAgentCompaction({ summarize, pruneToolOutputs: false, summaryMaxTokens: 85 }, () => model, () => undefined);
		const output = await transform([call, large, latest]);
		expect(output[1]).toBe(latest);
		expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ messages: [call, large], maxTokens: 85 }));
	});

	it('reports fixed input and pinned overflows without dropping facts', async () => {
		const source = [old, latest];
		const summarize = vi.fn(() => 'summary');
		const onError = vi.fn();
		expect(await compact({ onError, summarize, pinned: m => m === old })(source)).toBe(source);
		expect(await compact({ onError, summarize, nonMessageTokens: 2000 })(source)).toBe(source);
		expect(onError).toHaveBeenCalledTimes(2);
		expect(summarize).not.toHaveBeenCalled();
	});

	it('ignores cancelled summaries and keeps a successful reduction if persistence fails', async () => {
		const history = [old, latest];
		const controller = new AbortController();
		const onCheckpoint = vi.fn(async () => { throw new Error('disk full'); });
		const onError = vi.fn();
		const transform = compact({ summarize: () => { controller.abort(); return 'summary'; }, onCheckpoint });
		expect(await transform(history, controller.signal)).toBe(history);
		expect(onCheckpoint).not.toHaveBeenCalled();
		const output = await compact({ summarize: () => 'summary', onCheckpoint, onError })(history);
		expect(output[0].content).toContain('summary');
		expect(onError).toHaveBeenCalledOnce();
	});

	it('routes summary requests to the configured provider and reports usage', async () => {
		const summaryModel = { ...model, id: 'small', provider: 'fixture-summary' };
		const onUsage = vi.fn();
		registerProvider({
			name: summaryModel.provider,
			stream() {
				const events = new AssistantMessageEventStream();
				const message: AssistantMessage = { ...call, content: [{ type: 'text', text: 'done' }], stopReason: 'stop' };
				events.push({ type: 'done', reason: 'stop', message });
				events.end(message);
				return events;
			},
		});
		try {
			const getKey = vi.fn(() => 'test-key');
			const output = await createAgentCompaction({ summaryModel, onUsage }, () => model, getKey)([old, latest]);
			expect(output[0].content).toContain('done');
			expect(getKey).toHaveBeenCalledWith(summaryModel.provider);
			expect(onUsage).toHaveBeenCalledWith(call.usage, summaryModel);
		} finally {
			unregisterProvider(summaryModel.provider);
		}
	});

	it('charges provider summaries to the shared run ledger and propagates exhaustion', async () => {
		const summaryModel = { ...model, id: 'small-budget', provider: 'fixture-summary-budget' };
		const budget = new RunBudget({ maxTokens: 12 });
		registerProvider({
			name: summaryModel.provider,
			stream() {
				const events = new AssistantMessageEventStream();
				const message: AssistantMessage = {
					...call,
					content: [{ type: 'text', text: 'done' }],
					stopReason: 'stop',
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
				};
				events.push({ type: 'done', reason: 'stop', message });
				events.end(message);
				return events;
			},
		});
		try {
			const transform = createAgentCompaction({ summaryModel, budget }, () => model, () => 'test-key');
			await expect(transform([old, latest])).rejects.toBeInstanceOf(BudgetExceededError);
			expect(budget.snapshot()).toMatchObject({ attempts: 1, tokens: 15 });
		} finally {
			unregisterProvider(summaryModel.provider);
		}
	});
});


it('accounts for fixed inputs, attachments, memory and reserved reply space', () => {
	const report = inspectContextBudget({
		systemPrompt: 'abcd', contextMessages: [{ role: 'developer', content: 'role' }],
		tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
		messages: [{ role: 'user', timestamp: 1, content: [
			{ type: 'text', text: 'ask' }, { type: 'image', data: 'YQ==', mimeType: 'image/png' },
		] }],
	}, { contextWindow: 8192, countTokens: text => text.length, memoryText: 'notes', reserveTokens: 2048, thresholdTokens: 8100 });
	expect(report).toMatchObject({ instructions: 4, memory: 5, attachments: 1200, history: 7, reply: 2048, threshold: 6144 });
	expect(report.role).toBeGreaterThan(0);
	expect(report.tools).toBeGreaterThan(0);
	expect(report.remaining).toBe(6144 - report.fixed - 1207);
});

it('rejects a cached summary when newly pinned content would disappear', async () => {
	const fact = user('decision');
	const source = [old, fact, latest];
	let checkpoint: CompactionCheckpoint | undefined;
	let pin = false;
	const transform = compact({ pinned: message => pin && message === fact, summarize: () => 'summary',
		onCheckpoint: value => { checkpoint = value; } });
	await transform(source);
	const saved = checkpoint;
	pin = true;
	expect(await transform(source)).toContain(fact);
	const restored = compact({ checkpoint: saved, pinned: m => m === fact, summarize: () => 'again' });
	expect(await restored(source)).toContain(fact);
});

it('reserves the requested output before choosing a cut and preserves checkpoints on callback failure', async () => {
	const onCheckpoint = vi.fn();
	const onError = vi.fn();
	const history = [user('x'.repeat(2500)), latest];
	const transform = createAgentCompaction({ summarize: () => 'reduced', onCheckpoint, onError,
		onCompacted: () => { throw new Error('offline'); } }, () => model, () => undefined, () => 0, () => 512);
	expect((await transform(history))[0].content).toContain('reduced');
	expect(onError).toHaveBeenCalledOnce();
	expect(onCheckpoint).toHaveBeenCalledOnce();
});
