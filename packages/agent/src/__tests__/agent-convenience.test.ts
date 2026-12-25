import { describe, expect, it, vi } from 'vitest';
import { AssistantMessageEventStream, registerProvider } from '@mohanscodex/spectra-ai';
import type { AssistantMessage } from '@mohanscodex/spectra-ai';
import { Agent } from '../agent.js';
import { textResult } from '../index.js';
import { defineTool, errorResult } from '../define-tool.js';
import { createTransformContextFn } from '../compaction.js';
import { z } from 'zod';

const provider = 'agent-convenience-test';

function message(
	text: string,
	content: AssistantMessage['content'] = [{ type: 'text', text }],
	stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
	return {
		role: 'assistant',
		content,
		provider,
		model: 'm1',
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
		stopReason,
		timestamp: Date.now(),
	};
}

function completed(final: AssistantMessage): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	queueMicrotask(() => {
		events.push({ type: 'start', partial: message('') });
		events.push({ type: 'done', reason: final.stopReason, message: final });
		events.end(final);
	});
	return events;
}

function streamed(text: string): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const first = message(text.slice(0, 2));
	const final = message(text);
	queueMicrotask(() => {
		events.push({ type: 'start', partial: message('') });
		events.push({ type: 'text_delta', contentIndex: 0, delta: text.slice(0, 2), partial: first });
		events.push({ type: 'text_delta', contentIndex: 0, delta: text.slice(2), partial: final });
		events.push({ type: 'done', reason: 'stop', message: final });
		events.end(final);
	});
	return events;
}

describe('Agent convenience APIs', () => {
	it('generate() runs the tool loop and collects text, calls, results, and usage', async () => {
		let calls = 0;
		const seen: AssistantMessage['model'][] = [];
		registerProvider({
			name: provider,
			stream(model) {
				seen.push(model.provider);
				calls += 1;
				if (calls === 1) {
					return completed(message('', [{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: { value: 'hi' } }], 'toolUse'));
				}
				return completed(message('final answer'));
			},
		});
		const echo = defineTool({
			name: 'echo',
			description: 'Echo a value',
			parameters: z.object({ value: z.string() }),
			execute: async ({ value }) => value,
		});
		const agent = new Agent({ model: `${provider}/m1`, tools: [echo] });

		const result = await agent.generate('hello');

		expect(seen[0]).toBe(provider);
		expect(result.text).toBe('final answer');
		expect(result.toolCalls.map((call) => call.name)).toEqual(['echo']);
		expect(result.toolResults).toHaveLength(1);
		expect(result.toolResults[0]?.content).toMatchObject([{ type: 'text', text: 'hi' }]);
		expect(result.usage.totalTokens).toBe(4);
		expect(result.stopReason).toBe('stop');
		expect(result.messages).toHaveLength(4);
	});

	it('streamText() yields text deltas only', async () => {
		registerProvider({
			name: `${provider}-stream`,
			stream() {
				return streamed('Hello world');
			},
		});
		const agent = new Agent({ model: { id: 'm1', name: 'm1', provider: `${provider}-stream`, api: 'openai-chat' } });

		let text = '';
		for await (const delta of agent.streamText('hi')) text += delta;

		expect(text).toBe('Hello world');
	});

	it('falls back to streamOptions.apiKey when the key hook resolves nothing', async () => {
		let seenKey: string | undefined;
		registerProvider({
			name: `${provider}-key`,
			stream(_model, _context, options) {
				seenKey = options?.apiKey;
				return completed(message('ok'));
			},
		});
		const agent = new Agent({
			model: { id: 'm1', name: 'm1', provider: `${provider}-key`, api: 'openai-chat' },
			streamOptions: { apiKey: 'static-key' },
			getApiKey: async () => undefined,
		});

		await agent.generate('hi');

		expect(seenKey).toBe('static-key');
	});

	it('generate() parses a schema result and injects the JSON instruction', async () => {
		let seenDeveloper: string[] = [];
		registerProvider({
			name: `${provider}-structured`,
			stream(_model, context) {
				seenDeveloper = (context.contextMessages ?? []).map((entry) => entry.content);
				return completed(message('```json\n{"city":"Paris","celsius":21}\n```'));
			},
		});
		const agent = new Agent({ model: `${provider}-structured/m1` });

		const result = await agent.generate('weather?', {
			schema: z.object({ city: z.string(), celsius: z.number() }),
			contextMessages: [{ role: 'developer', content: 'tenant: acme' }],
		});

		expect(result.object).toEqual({ city: 'Paris', celsius: 21 });
		expect(seenDeveloper[0]).toBe('tenant: acme');
		expect(seenDeveloper[1]).toContain('JSON Schema');
	});

	it('generate() rejects text that does not match the schema', async () => {
		registerProvider({
			name: `${provider}-badjson`,
			stream() {
				return completed(message('not json at all'));
			},
		});
		const agent = new Agent({ model: `${provider}-badjson/m1` });

		await expect(agent.generate('x', { schema: z.object({ ok: z.boolean() }) })).rejects.toThrow(/not valid JSON/);
	});

	it('repairs an invalid structured response on the next attempt', async () => {
		let calls = 0;
		registerProvider({
			name: `${provider}-repair`,
			stream() {
				calls += 1;
				return completed(message(calls === 1 ? 'not json' : '{"ok":true}'));
			},
		});
		const agent = new Agent({ model: `${provider}-repair/m1` });

		const result = await agent.generate('x', { schema: z.object({ ok: z.boolean() }) });

		expect(result.object).toEqual({ ok: true });
		expect(calls).toBe(2);
	});

	it('honors a per-run maxTurns override', async () => {
		registerProvider({
			name: `${provider}-turns`,
			stream() {
				return completed(message('', [{ type: 'toolCall', id: 'loop', name: 'loop_tool', arguments: {} }], 'toolUse'));
			},
		});
		const loopTool = defineTool({
			name: 'loop_tool',
			description: 'loops',
			parameters: z.object({}),
			execute: async () => 'again',
		});
		const agent = new Agent({ model: `${provider}-turns/m1`, tools: [loopTool] });

		const result = await agent.generate('go', { maxTurns: 1 });

		expect(result.errorMessage).toContain('Reached turn limit (1)');
	});
});

describe('tool return values', () => {
	it('wraps a plain string as text content', async () => {
		const tool = defineTool({
			name: 'plain_string',
			description: 'd',
			parameters: z.object({}),
			execute: async () => 'plain result',
		});

		const result = await tool.execute('id', {});

		expect(result.content).toMatchObject([{ type: 'text', text: 'plain result' }]);
		expect(result.isError).toBeUndefined();
	});

	it('wraps a structured object as JSON text and mirrors it into details', async () => {
		const tool = defineTool({
			name: 'plain_object',
			description: 'd',
			parameters: z.object({}),
			execute: async () => ({ ok: true, count: 2 }),
		});

		const result = await tool.execute('id', {});
		const block = result.content[0];
		if (block?.type !== 'text') throw new Error('expected a text block');

		expect(JSON.parse(block.text)).toEqual({ ok: true, count: 2 });
		expect(result.details).toEqual({ ok: true, count: 2 });
	});

	it('passes an explicit ToolResult through unchanged', async () => {
		const tool = defineTool({
			name: 'explicit_result',
			description: 'd',
			parameters: z.object({}),
			execute: async () => errorResult('boom'),
		});

		const result = await tool.execute('id', {});

		expect(result.isError).toBe(true);
		expect(result.content).toMatchObject([{ type: 'text', text: 'boom' }]);
	});

	it('maps app-facing details to a compact model payload', async () => {
		const tool = defineTool({
			name: 'compact_output',
			description: 'd',
			parameters: z.object({}),
			outputSchema: z.object({ ok: z.boolean(), secret: z.string() }),
			toModelOutput: ({ result }) => ({ ok: result.details?.ok }),
			execute: async () => ({ ok: true, secret: 'hidden' }),
		});

		const result = await tool.execute('id', {});

		expect(result.details).toEqual({ ok: true, secret: 'hidden' });
		const block = result.content[0];
		if (block?.type !== 'text') throw new Error('expected a text block');
		expect(JSON.parse(block.text)).toEqual({ ok: true });
	});

	it('validates details on an explicit ToolResult', async () => {
		const tool = defineTool({
			name: 'explicit_details',
			description: 'd',
			parameters: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: { ok: 'nope' } as unknown as { ok: boolean } }),
		});

		const result = await tool.execute('id', {});

		expect(result.isError).toBe(true);
		const block = result.content[0];
		if (block?.type !== 'text') throw new Error('expected a text block');
		expect(block.text).toContain('Invalid output for tool "explicit_details"');
	});

	it('exports the result helpers', () => {
		expect(textResult('hello').content).toMatchObject([{ type: 'text', text: 'hello' }]);
	});

	it('returns an error result when outputSchema rejects the value', async () => {
		const tool = defineTool({
			name: 'strict_output',
			description: 'd',
			parameters: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			execute: async () => ({ ok: 'not-a-boolean' }),
		});

		const result = await tool.execute('id', {});

		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: 'text' });
		const block = result.content[0];
		if (block?.type !== 'text') throw new Error('expected a text block');
		expect(block.text).toContain('Invalid output for tool "strict_output"');
	});

	it('keeps the real result when outputValidation is warn', async () => {
		const tool = defineTool({
			name: 'warn_output',
			description: 'd',
			parameters: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			outputValidation: 'warn',
			execute: async () => ({ ok: 'not-a-boolean' }),
		});

		const result = await tool.execute('id', {});

		expect(result.isError).toBeUndefined();
		expect(result.details).toEqual({ ok: 'not-a-boolean' });
	});

	it('passes a conforming structured result through validation', async () => {
		const tool = defineTool({
			name: 'valid_output',
			description: 'd',
			parameters: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			execute: async () => ({ ok: true }),
		});

		const result = await tool.execute('id', {});

		expect(result.isError).toBeUndefined();
		expect(result.details).toEqual({ ok: true });
	});
});

it('accepts instructions, retains systemPrompt precedence and keeps both out of history', async () => {
	const prompts: Array<string | undefined> = [];
	registerProvider({ name: provider, stream(_, context) {
		prompts.push(context.systemPrompt);
		return completed(message('ok'));
	} });
	const model = provider + '/m1';
	const agent = new Agent({ model, instructions: 'first' });
	await agent.generate('hello');
	agent.configure({ model, instructions: 'other', systemPrompt: 'second' });
	await agent.generate('again');
	expect(prompts).toEqual(['first', 'second']);
	expect(agent.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
});

it('compacts after transforms and keeps the full transcript', async () => {
	const order: string[] = [];
	registerProvider({ name: provider, stream: () => completed(message('ok')) });
	const agent = new Agent({
		model: provider + '/m1',
		transformContext: async history => { order.push('transform'); return history; },
		context: { compaction: { contextWindow: 8192, keepRecentTokens: 1,
			summarize: () => { order.push('summary'); return 'prior decision'; } } },
		beforeModelCall: async context => { order.push(JSON.stringify(context).includes('prior decision') ? 'hook' : 'missing'); },
	});
	const original = 'x'.repeat(40000);
	agent.restoreHistory([{ role: 'user', content: original, timestamp: 1 }]);
	await agent.generate('continue');
	expect(order).toEqual(['transform', 'summary', 'hook']);
	expect(agent.messages[0].content).toBe(original);
});


it('stops before dispatch when fixed inputs cannot fit and never replays a tool', async () => {
	const dispatch = vi.fn(() => completed(message('unexpected')));
	registerProvider({ name: provider, stream: dispatch });
	const agent = new Agent({ model: provider + '/m1', instructions: 'x'.repeat(5000),
		context: { compaction: { contextWindow: 1024 } } });
	const result = await agent.generate('hello');
	expect(result.stopReason).toBe('error');
	expect(result.errorMessage).toContain('Context overflow');
	expect(dispatch).not.toHaveBeenCalled();
});

it('forces compaction and retries when the provider reports context overflow', async () => {
	let calls = 0;
	const seenContexts: string[] = [];
	registerProvider({
		name: provider,
		stream(_model, context) {
			calls += 1;
			seenContexts.push(JSON.stringify(context.messages));
			if (calls === 1) {
				const failure = message('', [], 'error');
				failure.errorMessage = '400 Upstream request failed: Your request exceeded model token limit: 1048576 (requested: 2211114)';
				failure.metadata = {
					error: { message: failure.errorMessage, kind: 'context_overflow', retryable: false },
				};
				return completed(failure);
			}
			return completed(message('recovered'));
		},
	});
	const summarize = vi.fn(() => 'Goal: finish the task. Open tasks: verify recovery.');
	const agent = new Agent({
		model: provider + '/m1',
		context: { compaction: { contextWindow: 8192, keepRecentTokens: 1, summarize } },
	});
	const events: Array<{ type: string; message?: { role?: string; stopReason?: string } }> = [];
	agent.subscribe(event => {
		events.push(event as { type: string; message?: { role?: string; stopReason?: string } });
	});
	agent.restoreHistory([{ role: 'user', content: 'work in progress '.repeat(200), timestamp: 1 }]);

	const result = await agent.generate('continue');

	expect(calls).toBe(2);
	expect(summarize).toHaveBeenCalledOnce();
	expect(result.text).toBe('recovered');
	expect(result.errorMessage).toBeUndefined();
	expect(result.messages.some(entry => entry.role === 'assistant' && entry.stopReason === 'error')).toBe(false);
	expect(seenContexts[1]).toContain('Open tasks: verify recovery.');
	expect(events.some(event =>
		event.type === 'message_start' &&
		event.message?.role === 'assistant' &&
		event.message.stopReason === 'error'
	)).toBe(false);
	expect(events.some(event =>
		event.type === 'message_end' &&
		event.message?.role === 'assistant' &&
		event.message.stopReason === 'error'
	)).toBe(false);
});

it('bounds provider-overflow compaction retries', async () => {
	let calls = 0;
	registerProvider({
		name: provider,
		stream() {
			calls += 1;
			const failure = message('', [], 'error');
			failure.errorMessage = 'Your request exceeded model token limit: 1048576';
			failure.metadata = {
				error: { message: failure.errorMessage, kind: 'context_overflow', retryable: false },
			};
			return completed(failure);
		},
	});
	const summarize = vi.fn(() => 'smaller context');
	const agent = new Agent({
		model: provider + '/m1',
		context: { compaction: { contextWindow: 8192, keepRecentTokens: 1, summarize } },
	});
	agent.restoreHistory([{ role: 'user', content: 'historical work', timestamp: 1 }]);

	const result = await agent.generate('continue');

	expect(calls).toBe(2);
	expect(summarize).toHaveBeenCalledOnce();
	expect(result.stopReason).toBe('error');
	expect(result.errorMessage).toContain('model token limit');
});

it('continues once after compaction when a response is not a terminal answer', async () => {
	let calls = 0;
	registerProvider({
		name: provider,
		stream() {
			calls += 1;
			if (calls === 1) {
				return completed(message('partial', [{ type: 'text', text: 'partial' }], 'length'));
			}
			return completed(message('completed answer'));
		},
	});
	const agent = new Agent({
		model: provider + '/m1',
		context: {
			compaction: {
				contextWindow: 1024,
				keepRecentTokens: 1,
				summarize: () => 'Goal: finish. Open tasks: complete the answer.',
			},
		},
	});
	agent.restoreHistory([{ role: 'user', content: 'x'.repeat(40_000), timestamp: 1 }]);

	const result = await agent.generate('continue');

	expect(calls).toBe(2);
	expect(result.text).toBe('completed answer');
	expect(result.messages.some(entry =>
		entry.role === 'user' && entry.metadata?.kind === 'compaction-continuation',
	)).toBe(true);
});

it('reports prompt-cache reuse on turn events and generated results', async () => {
	registerProvider({
		name: provider,
		stream() {
			const response = message('cached');
			response.usage = { input: 1_000, output: 10, cacheRead: 800, cacheWrite: 100, totalTokens: 1_010 };
			return completed(response);
		},
	});
	const agent = new Agent({ model: provider + '/m1' });
	const turnEvents: Array<{ cacheReuse?: { promptTokens: number; cacheReadTokens: number; cacheReuseRatio: number } }> = [];
	agent.subscribe(event => {
		if (event.type === 'turn_end') turnEvents.push(event);
	});

	const result = await agent.generate('hello');

	expect(turnEvents[0]?.cacheReuse).toMatchObject({
		promptTokens: 1_000,
		cacheReadTokens: 800,
	});
	expect(turnEvents[0]?.cacheReuse?.cacheReuseRatio).toBeCloseTo(0.8, 8);
	expect(result.cacheReuse?.cacheReuseRatio).toBeCloseTo(0.8, 8);
});

it('rescues an oversized newest tool result before the next provider request', async () => {
	let calls = 0;
	let secondContext = '';
	registerProvider({
		name: provider,
		stream(_model, context) {
			calls += 1;
			if (calls === 1) {
				return completed(message('', [
					{ type: 'toolCall', id: 'grep-huge', name: 'grep', arguments: { pattern: 'needle' } },
				], 'toolUse'));
			}
			secondContext = JSON.stringify(context.messages);
			return completed(message('recovered after compaction'));
		},
	});
	const grep = defineTool({
		name: 'grep',
		description: 'Search content',
		parameters: z.object({ pattern: z.string() }),
		execute: async () => 'x'.repeat(200_000) + '\nartifact://grep-full',
	});
	const agent = new Agent({
		model: provider + '/m1',
		tools: [grep],
		safety: { outputBloat: { truncateBytes: 0 } },
		context: {
			compaction: {
				contextWindow: 8192,
				reserveTokens: 1024,
				keepRecentTokens: 1,
				summarize: () => 'Summary with Open tasks: verify the search result.',
			},
		},
	});

	const result = await agent.generate('find the needle ' + 'context '.repeat(1_000));

	expect(calls).toBe(2);
	expect(result.text).toBe('recovered after compaction');
	expect(secondContext).toContain('Summary with Open tasks: verify the search result.');
	expect(secondContext).toContain('artifact://grep-full');
	expect(secondContext).toContain('Tool output abbreviated to fit the context window');
	expect(secondContext.length).toBeLessThan(20_000);
	expect(JSON.stringify(result.messages)).toContain('x'.repeat(200_000));
});

it('applies overflow recovery and continuation to a compaction transform hook', async () => {
	let calls = 0;
	registerProvider({
		name: provider,
		stream() {
			calls += 1;
			if (calls === 1) {
				const failure = message('', [], 'error');
				failure.errorMessage = 'Your request exceeded model token limit: 4096';
				failure.metadata = {
					error: { message: failure.errorMessage, kind: 'context_overflow', retryable: false },
				};
				return completed(failure);
			}
			if (calls === 2) {
				return completed(message('partial', [{ type: 'text', text: 'partial' }], 'length'));
			}
			return completed(message('completed through hook'));
		},
	});
	const transform = createTransformContextFn(
		() => ({ model: 'm1', provider, contextWindow: 1024 }),
		() => undefined,
		{ summarize: () => 'Goal: finish. Open tasks: continue the work.' },
	);
	const agent = new Agent({ model: provider + '/m1', transformContext: transform });
	agent.restoreHistory([{ role: 'user', content: 'x'.repeat(40_000), timestamp: 1 }]);

	const result = await agent.generate('continue');

	expect(calls).toBe(3);
	expect(result.text).toBe('completed through hook');
	expect(result.errorMessage).toBeUndefined();
	expect(result.messages.some(entry =>
		entry.role === 'user' && entry.metadata?.kind === 'compaction-continuation',
	)).toBe(true);
});
