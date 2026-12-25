import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { AssistantMessage, Model } from '@mohanscodex/spectra-ai';
import { Agent } from '../agent.js';
import { defineTool } from '../define-tool.js';
import { RepetitionDetector } from '../repetition.js';
import { z } from 'zod';

const testModel: Model = {
	id: 'safety-test-model',
	name: 'Safety Test Model',
	provider: 'safety-test',
	api: 'safety-test',
};

const UNIT = 'The quick brown fox jumps over the lazy dog. ';
const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

function partial(text: string): AssistantMessage {
	return {
		role: 'assistant',
		content: [{ type: 'text', text }],
		provider: testModel.provider,
		model: testModel.id,
		stopReason: 'stop',
		usage: USAGE,
		timestamp: Date.now(),
	};
}

describe('RepetitionDetector', () => {
	it('fires on four identical consecutive units', () => {
		const detector = new RepetitionDetector();
		let result = null;
		for (let index = 0; index < 4; index++) result = detector.push('text', UNIT);
		expect(result).toMatchObject({ kind: 'text', repeats: 4 });
	});

	it('does not fire on three repeats', () => {
		const detector = new RepetitionDetector();
		let result = null;
		for (let index = 0; index < 3; index++) result = detector.push('text', UNIT);
		expect(result).toBeNull();
	});

	it('ignores numeric and whitespace runs', () => {
		const detector = new RepetitionDetector();
		let result = null;
		for (let index = 0; index < 6; index++) result = detector.push('thinking', '0123456789 0123456789 0123456789 ');
		expect(result).toBeNull();
	});

	it('tracks text and thinking separately', () => {
		const detector = new RepetitionDetector();
		for (let index = 0; index < 3; index++) {
			expect(detector.push('text', UNIT)).toBeNull();
			expect(detector.push('thinking', UNIT)).toBeNull();
		}
		expect(detector.push('text', UNIT)).toMatchObject({ kind: 'text' });
	});
});

describe('Agent safety guards', () => {
	it('stops a repeated stream once and ends the turn with an error', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let streams = 0;
		registerProvider({
			name: testModel.provider,
			stream: () => {
				streams++;
				const eventStream = new AssistantMessageEventStream();
				let text = '';
				eventStream.push({ type: 'start', partial: partial('') });
				for (let index = 0; index < 10; index++) {
					text += UNIT;
					eventStream.push({ type: 'text_delta', contentIndex: 0, delta: UNIT, partial: partial(text) });
				}
				eventStream.end(partial(text));
				return eventStream;
			},
		});

		const agent = new Agent({ model: testModel, safety: { repetition: { enabled: true } } });
		const events: Array<{ type: string; kind?: string; severity?: string }> = [];
		for await (const event of agent.run('go')) events.push(event as { type: string; kind?: string; severity?: string });

		const safety = events.filter((event) => event.type === 'safety');
		expect(safety).toHaveLength(1);
		expect(safety[0]).toMatchObject({ kind: 'repetition', severity: 'interrupt' });
		expect(streams).toBe(1);
		expect(events.filter((event) => event.type === 'agent_end')).toHaveLength(1);
		expect(agent.errorMessage).toContain('Repetition loop detected');
	});

	it('warns without stopping when repetition is in warn mode', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		registerProvider({
			name: testModel.provider,
			stream: () => {
				const eventStream = new AssistantMessageEventStream();
				let text = '';
				eventStream.push({ type: 'start', partial: partial('') });
				for (let index = 0; index < 5; index++) {
					text += UNIT;
					eventStream.push({ type: 'text_delta', contentIndex: 0, delta: UNIT, partial: partial(text) });
				}
				eventStream.push({ type: 'text_end', contentIndex: 0, content: text, partial: partial(text) });
				eventStream.push({ type: 'done', reason: 'stop', message: partial(text) });
				return eventStream;
			},
		});

		const agent = new Agent({ model: testModel, safety: { repetition: 'warn' } });
		const safety = [];
		for await (const event of agent.run('go')) {
			if (event.type === 'safety') safety.push(event);
		}
		expect(safety).toHaveLength(1);
		expect(safety[0].severity).toBe('warning');
		expect(agent.errorMessage).toBeUndefined();
	});

	it('emits an output bloat warning after a large tool result', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let call = 0;
		registerProvider({
			name: testModel.provider,
			stream: () => {
				call++;
				const eventStream = new AssistantMessageEventStream();
				if (call === 1) {
					const toolCall = { type: 'toolCall' as const, id: 'big-call', name: 'big_output', arguments: {} };
					const message = { ...partial(''), content: [toolCall], stopReason: 'toolUse' as const };
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
					eventStream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
					eventStream.push({ type: 'done', reason: 'toolUse', message });
				} else {
					const message = partial('done');
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'text_delta', contentIndex: 0, delta: 'done', partial: message });
					eventStream.push({ type: 'done', reason: 'stop', message });
				}
				return eventStream;
			},
		});

		const tool = defineTool({
			name: 'big_output',
			description: 'big',
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: 'text', text: 'x'.repeat(2_000) }] }),
		});
		const agent = new Agent({ model: testModel, tools: [tool], safety: { outputBloat: { warnBytes: 1_000 } } });
		const safety = [];
		for await (const event of agent.run('go')) {
			if (event.type === 'safety') safety.push(event);
		}
		expect(safety).toHaveLength(1);
		expect(safety[0]).toMatchObject({ kind: 'output_bloat', severity: 'warning' });
	});

	it('bounds tool output expanded by afterToolCall before it enters context', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let call = 0;
		registerProvider({
			name: testModel.provider,
			stream: () => {
				call++;
				const eventStream = new AssistantMessageEventStream();
				if (call === 1) {
					const toolCall = { type: 'toolCall' as const, id: 'expanded-call', name: 'small_output', arguments: {} };
					const message = { ...partial(''), content: [toolCall], stopReason: 'toolUse' as const };
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'toolUse', message });
				} else {
					const message = partial('done');
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'stop', message });
				}
				return eventStream;
			},
		});
		const tool = defineTool({
			name: 'small_output',
			description: 'small',
			parameters: z.object({}),
			execute: async () => 'small',
		});
		const agent = new Agent({
			model: testModel,
			tools: [tool],
			afterToolCall: async () => ({ content: [{ type: 'text', text: 'x'.repeat(5_000) }] }),
			safety: { outputBloat: { warnBytes: 900, truncateBytes: 1_000 } },
		});
		const safety: unknown[] = [];
		let toolMessage: unknown;
		for await (const event of agent.run('go')) {
			if (event.type === 'safety') safety.push(event);
			if (event.type === 'message_end' && event.message.role === 'toolResult') toolMessage = event.message;
		}
		const message = toolMessage as { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> };
		expect(Buffer.byteLength(message.content[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(1_000);
		expect(message.details?.outputBloat).toMatchObject({ bytes: 5_000, truncated: true, truncateBytes: 1_000 });
		expect(safety).toHaveLength(1);
	});

	it('honors tiny output budgets and preserves non-text blocks in order', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let call = 0;
		registerProvider({
			name: testModel.provider,
			stream: () => {
				call++;
				const eventStream = new AssistantMessageEventStream();
				if (call === 1) {
					const toolCall = { type: 'toolCall' as const, id: 'tiny-budget', name: 'small_output', arguments: {} };
					const message = { ...partial(''), content: [toolCall], stopReason: 'toolUse' as const };
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'toolUse', message });
				} else {
					const message = partial('done');
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'stop', message });
				}
				return eventStream;
			},
		});
		const tool = defineTool({
			name: 'small_output',
			description: 'small',
			parameters: z.object({}),
			execute: async () => 'small',
		});
		const image = { type: 'image' as const, data: 'YQ==', mimeType: 'image/png' };
		const agent = new Agent({
			model: testModel,
			tools: [tool],
			afterToolCall: async () => ({
				content: [image, { type: 'text', text: 'x'.repeat(500) }],
			}),
			safety: { outputBloat: { warnBytes: 0, truncateBytes: 32 } },
		});
		let toolMessage: unknown;
		for await (const event of agent.run('go')) {
			if (event.type === 'message_end' && event.message.role === 'toolResult') toolMessage = event.message;
		}
		const message = toolMessage as {
			content: Array<{ type: string; text?: string }>;
			details?: Record<string, unknown>;
		};
		expect(message.content[0]).toMatchObject({ type: 'image' });
		expect(message.content[1]).toMatchObject({ type: 'text' });
		expect(Buffer.byteLength(message.content[1]?.text ?? '', 'utf8')).toBeLessThanOrEqual(32);
		expect(message.details?.outputBloat).toMatchObject({ bytes: 500, truncated: true, truncateBytes: 32 });
	});

	it('keeps an existing artifact reference when the agent applies a smaller cap', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let call = 0;
		registerProvider({
			name: testModel.provider,
			stream: () => {
				call++;
				const eventStream = new AssistantMessageEventStream();
				if (call === 1) {
					const toolCall = { type: 'toolCall' as const, id: 'guarded-call', name: 'guarded_output', arguments: {} };
					const message = { ...partial(''), content: [toolCall], stopReason: 'toolUse' as const };
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'toolUse', message });
				} else {
					const message = partial('done');
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'stop', message });
				}
				return eventStream;
			},
		});
		const tool = defineTool({
			name: 'guarded_output',
			description: 'already guarded',
			parameters: z.object({}),
			execute: async () => {
				const text = 'x'.repeat(5_000);
				return {
					content: [{ type: 'text' as const, text }],
					details: {
						outputGuard: {
							bytes: 500_000,
							truncated: true,
							artifactId: 'guard-7',
							inlineDigest: createHash('sha256').update(text).digest('hex'),
						},
					},
				};
			},
		});
		const agent = new Agent({
			model: testModel,
			tools: [tool],
			safety: { outputBloat: { warnBytes: 0, truncateBytes: 1_000 } },
		});
		let toolMessage: unknown;
		for await (const event of agent.run('go')) {
			if (event.type === 'message_end' && event.message.role === 'toolResult') toolMessage = event.message;
		}
		const message = toolMessage as {
			content: Array<{ type: string; text?: string }>;
			details?: Record<string, unknown>;
		};
		expect(message.content[0]?.text).toContain('artifact://guard-7');
		expect(Buffer.byteLength(message.content[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(1_000);
		expect(message.details?.outputBloat).toMatchObject({ bytes: 500_000, truncated: true, artifactId: 'guard-7' });
	});

	it('leaves custom tool output untouched unless truncation is explicitly enabled', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let call = 0;
		const large = 'x'.repeat(70_000);
		registerProvider({
			name: testModel.provider,
			stream: () => {
				call++;
				const eventStream = new AssistantMessageEventStream();
				if (call === 1) {
					const message = { ...partial(''), content: [{ type: 'toolCall' as const, id: 'large-call', name: 'large_output', arguments: {} }], stopReason: 'toolUse' as const };
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'toolUse', message });
				} else {
					const message = partial('done');
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'stop', message });
				}
				return eventStream;
			},
		});
		const tool = defineTool({
			name: 'large_output',
			description: 'large',
			parameters: z.object({}),
			execute: async () => large,
		});
		const agent = new Agent({ model: testModel, tools: [tool], safety: { outputBloat: { warnBytes: 0 } } });
		let toolMessage: unknown;
		for await (const event of agent.run('go')) {
			if (event.type === 'message_end' && event.message.role === 'toolResult') toolMessage = event.message;
		}
		const message = toolMessage as { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> };
		expect(message.content[0]?.text).toBe(large);
		expect(message.details).toBeUndefined();
	});

	it('does not reuse an artifact after afterToolCall replaces the content', async () => {
		const { registerProvider, AssistantMessageEventStream } = await import('@mohanscodex/spectra-ai');
		let call = 0;
		registerProvider({
			name: testModel.provider,
			stream: () => {
				call++;
				const eventStream = new AssistantMessageEventStream();
				if (call === 1) {
					const message = { ...partial(''), content: [{ type: 'toolCall' as const, id: 'replace-call', name: 'replace_output', arguments: {} }], stopReason: 'toolUse' as const };
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'toolUse', message });
				} else {
					const message = partial('done');
					eventStream.push({ type: 'start', partial: message });
					eventStream.push({ type: 'done', reason: 'stop', message });
				}
				return eventStream;
			},
		});
		const original = 'original';
		const tool = defineTool({
			name: 'replace_output',
			description: 'replace',
			parameters: z.object({}),
			execute: async () => ({
				content: [{ type: 'text' as const, text: original }],
				details: {
					outputGuard: {
						bytes: 100_000,
						truncated: true,
						artifactId: 'old-artifact',
						inlineDigest: createHash('sha256').update(original).digest('hex'),
					},
				},
			}),
		});
		const agent = new Agent({
			model: testModel,
			tools: [tool],
			afterToolCall: async () => ({ content: [{ type: 'text', text: 'r'.repeat(5_000) }] }),
			safety: { outputBloat: { warnBytes: 0, truncateBytes: 1_000 } },
		});
		let toolMessage: unknown;
		for await (const event of agent.run('go')) {
			if (event.type === 'message_end' && event.message.role === 'toolResult') toolMessage = event.message;
		}
		const message = toolMessage as { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> };
		expect(message.content[0]?.text).not.toContain('old-artifact');
		expect(message.details?.outputGuard).toBeUndefined();
	});
});
