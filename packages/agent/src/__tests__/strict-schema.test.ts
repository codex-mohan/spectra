import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AssistantMessageEventStream, registerProvider, type AssistantMessage, type StreamOptions } from '@mohanscodex/spectra-ai';
import { Agent } from '../agent.js';
import { buildResponseFormat, toStrictJsonSchema } from '../strict-schema.js';

function completed(text: string): AssistantMessageEventStream {
	const message: AssistantMessage = {
		role: 'assistant',
		content: [{ type: 'text', text }],
		provider: 'test',
		model: 'm',
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
		stopReason: 'stop',
		timestamp: Date.now(),
	};
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: 'start', partial: message });
		stream.push({ type: 'done', reason: 'stop', message });
		stream.end(message);
	});
	return stream;
}

describe('strict JSON schema normalization', () => {
	it('marks every property required and closes the object', () => {
		const result = buildResponseFormat('openai', z.object({ city: z.string(), celsius: z.number() }), true);

		expect(result).toMatchObject({
			type: 'json_schema',
			strict: true,
			schema: {
				type: 'object',
				required: ['city', 'celsius'],
				additionalProperties: false,
			},
		});
	});

	it('strips unsupported constraint keywords while keeping the schema usable', () => {
		const result = buildResponseFormat('openai', z.object({ email: z.string().email().min(3) }), true);
		const schema = result?.schema as Record<string, unknown>;
		const properties = schema.properties as Record<string, Record<string, unknown>>;
		expect(properties.email.format).toBeUndefined();
		expect(properties.email.minLength).toBeUndefined();

		const normalized = toStrictJsonSchema({
			type: 'object',
			properties: { count: { type: 'number', default: 5 } },
			required: ['count'],
			additionalProperties: false,
		});
		if ('error' in normalized) throw new Error(normalized.error);
		const count = (normalized.schema.properties as Record<string, Record<string, unknown>>).count;
		expect(count.default).toBeUndefined();
	});

	it('converts OpenAPI nullable to a JSON Schema type union', () => {
		const normalized = toStrictJsonSchema({
			type: 'object',
			properties: { name: { type: 'string', nullable: true } },
			required: ['name'],
			additionalProperties: false,
		});
		if ('error' in normalized) throw new Error(normalized.error);
		const properties = normalized.schema.properties as Record<string, Record<string, unknown>>;
		expect(properties.name.type).toEqual(['string', 'null']);
	});

	it('rejects optional properties with an actionable message', () => {
		expect(() => buildResponseFormat('openai', z.object({ nickname: z.string().optional() }), true))
			.toThrow(/optional properties are not supported/);
	});

	it('rejects non-object roots', () => {
		expect(() => buildResponseFormat('openai', z.array(z.string()), true))
			.toThrow(/object schema with properties/);
	});

	it('leaves non-OpenAI providers on the instruction path', () => {
		expect(buildResponseFormat('anthropic', z.object({ ok: z.boolean() }), true)).toBeUndefined();
	});

	it('does not set strict when strict mode is not requested', () => {
		const result = buildResponseFormat('openai', z.object({ ok: z.boolean() }), false);
		expect(result).toBeDefined();
		expect(result && 'strict' in result).toBe(false);
	});
});

describe('Agent strict mode wiring', () => {
	it('forwards strict responseFormat to the OpenAI transport', async () => {
		let captured: StreamOptions['responseFormat'];
		registerProvider({
			name: 'openai-completions',
			stream(_model, _context, options) {
				captured = options?.responseFormat;
				return completed('{"ok":true}');
			},
		});
		const agent = new Agent({ model: 'openai/gpt-4o' });

		const result = await agent.generate('x', {
			schema: z.object({ ok: z.boolean() }),
			schemaStrict: true,
		});

		expect(result.object).toEqual({ ok: true });
		expect(captured).toMatchObject({
			type: 'json_schema',
			strict: true,
			schema: { required: ['ok'], additionalProperties: false },
		});
	});

	it('fails loudly when strict mode is requested on another provider', async () => {
		registerProvider({ name: 'strict-non-openai', stream: () => completed('{"ok":true}') });
		const agent = new Agent({ model: 'strict-non-openai/m' });

		await expect(agent.generate('x', {
			schema: z.object({ ok: z.boolean() }),
			schemaStrict: true,
		})).rejects.toThrow(/not supported by provider/);
	});
});
