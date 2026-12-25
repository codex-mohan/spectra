import { describe, expect, it, vi } from 'vitest';
import { AssistantMessageEventStream, registerProvider, unregisterProvider } from '@mohanscodex/spectra-ai';
import type { AssistantMessage, Message, Model, ToolResultMessage } from '@mohanscodex/spectra-ai';
import {
	cacheReuseFromUsage,
	createAgentCompaction,
	estimateTokens,
	estimateTotalTokens,
	extractCompactionSummary,
	getCompactionTransformInfo,
	inspectContextBudget,
	needsCompaction,
} from '../compaction.js';
import type { CompactionCheckpoint, CompactionOptions, SummaryRequest } from '../compaction.js';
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
const toolCallMessage = (id: string, name: string, args: Record<string, unknown>): AssistantMessage => ({
	role: 'assistant', provider: model.provider, model: model.id, timestamp: 2,
	content: [{ type: 'toolCall', id, name, arguments: args }],
	stopReason: 'toolUse', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
});
const toolResultMessage = (
	id: string,
	name: string,
	text: string,
	options: { isError?: boolean; details?: unknown } = {},
): ToolResultMessage => ({
	role: 'toolResult', toolCallId: id, toolName: name, timestamp: 3,
	isError: options.isError === true,
	content: [{ type: 'text', text }],
	...(options.details === undefined ? {} : { details: options.details }),
});

describe('agent compaction', () => {
	it.each([4096, 8192, 16384, 32768, 131072])('retains pinned facts and a valid tool group at %i tokens', async contextWindow => {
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

	it('deduplicates unchanged reads, removes superseded views and marks mutation-stale reads', async () => {
		const summarize = vi.fn(() => 'summary');
		const transform = compact({ summarize, dedupeReads: true });
		const same = 'same contents '.repeat(80);
		const changedText = 'changed contents '.repeat(80);
		const oldText = 'old contents '.repeat(80);
		const firstCall = toolCallMessage('r1', 'read', { path: 'src/a.ts' });
		const firstResult = toolResultMessage('r1', 'read', same, { details: { complete: true } });
		const secondCall = toolCallMessage('r2', 'read', { path: './src/a.ts' });
		const duplicateResult = toolResultMessage('r2', 'read', same, { details: { complete: true } });
		const duplicate = await transform([firstCall, firstResult, secondCall, duplicateResult, latest], undefined, { force: true });
		expect(duplicate[1]).toMatchObject({ role: 'toolResult', toolCallId: 'r1' });
		expect(JSON.stringify(duplicate[1])).toContain('Duplicate read elided');
		expect(JSON.stringify(duplicate[3])).toContain('same contents');

		const changed = await transform([
			firstCall,
			toolResultMessage('r1', 'read', oldText),
			secondCall,
			toolResultMessage('r2', 'read', changedText),
			latest,
		], undefined, { force: true });
		expect(JSON.stringify(changed[1])).toContain('Superseded by a newer read');
		expect(JSON.stringify(changed[3])).toContain('changed contents');

		const rangeCall = toolCallMessage('r3', 'read', { path: 'src/a.ts', offset: 1, limit: 10 });
		const rangeResult = toolResultMessage('r3', 'read', same);
		const rangeDuplicate = await transform([
			rangeCall,
			rangeResult,
			toolCallMessage('r4', 'read', { path: 'src/a.ts', offset: 1, limit: 10 }),
			toolResultMessage('r4', 'read', same),
			latest,
		], undefined, { force: true });
		expect(JSON.stringify(rangeDuplicate[1])).toContain('Duplicate read elided');

		const fullRead = await transform([
			rangeCall,
			rangeResult,
			toolCallMessage('r5', 'read', { path: 'src/a.ts' }),
			toolResultMessage('r5', 'read', 'full contents '.repeat(80)),
			latest,
		], undefined, { force: true });
		expect(JSON.stringify(fullRead[1])).toContain('Superseded by a newer full read');

		const stale = await transform([
			firstCall,
			firstResult,
			toolCallMessage('e1', 'edit', { path: 'src/a.ts' }),
			toolResultMessage('e1', 'edit', 'updated'),
			latest,
		], undefined, { force: true });
		expect(JSON.stringify(stale[1])).toContain('Stale read: file changed after this result');
	});

	it('marks reads stale after hashline edit patches and ignores incomplete newer reads', async () => {
		const summarize = vi.fn((_request: SummaryRequest) => 'summary');
		const transform = compact({ summarize, dedupeReads: true });
		const content = 'same contents '.repeat(80);
		const firstCall = toolCallMessage('r1', 'read', { path: 'src/a.ts' });
		const firstResult = toolResultMessage('r1', 'read', content);

		const stale = await transform([
			firstCall,
			firstResult,
			toolCallMessage('e1', 'edit', {
				patch: '[src/a.ts#ABCD]\nSWAP 1.=1:\n+const a = 2;',
			}),
			toolResultMessage('e1', 'edit', '[src/a.ts#EF01]\nSWAP 1.=1:'),
			latest,
		], undefined, { force: true });
		expect(JSON.stringify(stale[1])).toContain('Stale read: file changed after this result');

		const incomplete = await transform([
			firstCall,
			firstResult,
			toolCallMessage('r2', 'read', { path: 'src/a.ts' }),
			toolResultMessage('r2', 'read', 'partial contents', { details: { truncated: true } }),
			latest,
		], undefined, { force: true });
		const prompt = summarize.mock.calls.at(-1)?.[0].prompt ?? '';
		expect(prompt).toContain('same contents');
		expect(prompt).not.toContain('Duplicate read elided');
		expect(JSON.stringify(incomplete)).not.toContain('Duplicate read elided');
	});

	it('records pinned reads as stale when a later mutation exists', async () => {
		const firstCall = toolCallMessage('r1', 'read', { path: 'src/a.ts' });
		const firstResult = toolResultMessage('r1', 'read', 'same contents '.repeat(80));
		const pinnedCall = toolCallMessage('r2', 'read', { path: 'src/a.ts' });
		const pinnedResult = toolResultMessage('r2', 'read', 'same contents '.repeat(80));
		const output = await compact({
			summarize: () => 'summary',
			dedupeReads: true,
			pinned: message => message === pinnedResult,
		})([
			firstCall,
			firstResult,
			pinnedCall,
			pinnedResult,
			toolCallMessage('e1', 'edit', { path: 'src/a.ts' }),
			toolResultMessage('e1', 'edit', 'updated'),
			latest,
		], undefined, { force: true });
		expect(JSON.stringify(output)).not.toContain('Duplicate read elided');
		expect(output[1]).toMatchObject({
			role: 'toolResult',
			content: [{ type: 'text', text: expect.stringContaining('Stale read: file changed after this result') }],
		});
		expect(JSON.stringify(output[3])).toContain('same contents');
	});

	it('keeps skill results and pinned reads protected from deduplication', async () => {
		const firstCall = toolCallMessage('r1', 'read', { path: 'src/a.ts' });
		const same = 'same contents '.repeat(80);
		const firstResult = toolResultMessage('r1', 'read', same);
		const secondCall = toolCallMessage('r2', 'read', { path: 'src/a.ts' });
		const secondResult = toolResultMessage('r2', 'read', same);
		const output = await compact({ summarize: () => 'summary', dedupeReads: true, pinned: message => message === firstResult })(
			[firstCall, firstResult, secondCall, secondResult, latest],
			undefined,
			{ force: true },
		);
		expect(JSON.stringify(output.find(message => message.role === 'toolResult' && message.toolCallId === 'r1'))).toContain('same contents');
	});

	it('carries the previous summary and open tasks into incremental compaction checkpoints', async () => {
		const prior = 'Goal: finish release. Open tasks: verify compaction.';
		const source = [
			{
				role: 'user' as const,
				content: `[Context Compaction]\n\n${prior}`,
				timestamp: 1,
				metadata: { kind: 'compaction-summary' },
			},
			user('x'.repeat(40_000)),
			latest,
		];
		const summarize = vi.fn((_request: SummaryRequest) => 'Updated summary: Open tasks: verify compaction.');
		let checkpoint: CompactionCheckpoint | undefined;
		const output = await compact({ summarize, onCheckpoint: value => { checkpoint = value; } })(source);
		expect(summarize).toHaveBeenCalledOnce();
		expect(summarize.mock.calls[0]?.[0].messages.every(message => message.role !== 'user' || !message.metadata?.kind)).toBe(true);
		expect(summarize.mock.calls[0]?.[0].prompt).toContain('<previous-summary>');
		expect(summarize.mock.calls[0]?.[0].prompt).toContain('Open tasks: verify compaction');
		expect(output[0]?.metadata).toMatchObject({ kind: 'compaction-summary' });
		expect(extractCompactionSummary(output)).toContain('Updated summary');
		expect(checkpoint?.summary).toContain('Updated summary');
	});

	it('bounds summary prompt input to the summarizer context window while preserving artifact references', async () => {
		const summaryModel: Model = { ...model, id: 'small', contextWindow: 1024 };
		const huge = user('h'.repeat(300_000) + '\nartifact://123]...\nartifact://456\n');
		let capturedPrompt = '';
		registerProvider({
			name: summaryModel.provider,
			stream(_model, context) {
				const first = context.messages[0];
				capturedPrompt = typeof first?.content === 'string' ? first.content : '';
				const events = new AssistantMessageEventStream();
				const summary: AssistantMessage = {
					role: 'assistant',
					provider: summaryModel.provider,
					model: summaryModel.id,
					timestamp: Date.now(),
					content: [{ type: 'text', text: 'short summary' }],
					stopReason: 'stop',
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
				};
				events.push({ type: 'done', reason: 'stop', message: summary });
				events.end(summary);
				return events;
			},
		});
		const transform = createAgentCompaction({
			contextWindow: 8192,
			keepRecentTokens: 1,
			summaryModel,
		}, () => model, () => 'test-key');
		try {
			const output = await transform([huge, latest]);
			expect(JSON.stringify(output)).toContain('short summary');
			expect(capturedPrompt).toContain('truncated');
			expect(capturedPrompt).toContain('artifact://123');
			expect(capturedPrompt).not.toContain('artifact://123]');
			expect(capturedPrompt).toContain('artifact://456');
			expect(estimateTokens(capturedPrompt)).toBeLessThan(1024);
		} finally {
			unregisterProvider(summaryModel.provider);
		}
	});

	it('protects a recent 40K tool-output window on large windows and scales it down', async () => {
		const largeWindow = 131_072;
		const older = 'a'.repeat(100_000);
		const recent = 'b'.repeat(140_000);
		const protectedSummarize = vi.fn(() => 'summary');
		await createAgentCompaction({
			contextWindow: largeWindow,
			keepRecentTokens: 1,
			pruneCacheIdleMs: 0,
			summarize: protectedSummarize,
		}, () => model, () => undefined)([
			user('start'),
			toolCallMessage('a', 'read', { path: 'a.txt' }),
			toolResultMessage('a', 'read', older),
			toolCallMessage('b', 'read', { path: 'b.txt' }),
			toolResultMessage('b', 'read', recent),
			user('z'.repeat(300_000)),
			latest,
		]);
		expect(protectedSummarize).toHaveBeenCalledOnce();

		const scaledSummarize = vi.fn(() => 'summary');
		const scaled = await createAgentCompaction({
			contextWindow: 32_768,
			keepRecentTokens: 1,
			pruneCacheIdleMs: 0,
			summarize: scaledSummarize,
		}, () => model, () => undefined)([
			user('start'),
			toolCallMessage('c', 'read', { path: 'c.txt' }),
			toolResultMessage('c', 'read', 'c'.repeat(32_000)),
			toolCallMessage('d', 'read', { path: 'd.txt' }),
			toolResultMessage('d', 'read', 'd'.repeat(80_000)),
			latest,
		]);
		expect(scaledSummarize).not.toHaveBeenCalled();
		expect(JSON.stringify(scaled[2])).toContain('[Earlier tool output abbreviated]');
		expect(JSON.stringify(scaled[4])).not.toContain('[Earlier tool output abbreviated]');
	});

	it('exposes bounded overflow recovery and cache-reuse accounting', async () => {
		const info = getCompactionTransformInfo(compact({ autoContinue: false, maxOverflowRetries: 99 }));
		expect(info).toMatchObject({ autoContinue: false, maxOverflowRetries: 3, compacted: false });
		const usage = { input: 1_000, output: 100, cacheRead: 800, cacheWrite: 100, totalTokens: 1_100 };
		expect(cacheReuseFromUsage('anthropic', usage)).toMatchObject({
			promptTokens: 1_900,
			cacheReadTokens: 800,
			cacheWriteTokens: 100,
		});
		expect(cacheReuseFromUsage('openai', usage).cacheReuseRatio).toBeCloseTo(0.8, 8);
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

it('accounts for tool output separately from message history without double counting', () => {
	const messages: Message[] = [{
		role: 'toolResult',
		toolCallId: 'call',
		toolName: 'grep',
		timestamp: 1,
		isError: false,
		content: [{ type: 'text', text: 'abcd' }],
	}];
	const report = inspectContextBudget({ messages }, { contextWindow: 1024, countTokens: text => text.length });
	expect(report.toolOutputs).toBeGreaterThan(4);
	expect(report.history).toBe(0);
	expect(report.estimated).toBe(report.fixed + report.history + report.toolOutputs + report.attachments);
});

it('counts attachments embedded in tool results as tool output rather than history', () => {
	const messages: Message[] = [{
		role: 'toolResult',
		toolCallId: 'image',
		toolName: 'grep',
		timestamp: 1,
		isError: false,
		content: [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }],
	}];
	const report = inspectContextBudget({ messages }, { contextWindow: 4096, countTokens: text => text.length });
	expect(report.toolOutputs).toBeGreaterThanOrEqual(1200);
	expect(report.attachments).toBe(0);
	expect(report.history).toBe(0);
	expect(report.estimated).toBe(report.fixed + report.toolOutputs);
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
