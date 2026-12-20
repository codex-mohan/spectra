import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Agent, type AgentTool } from '@mohanscodex/spectra-agent';
import {
	AssistantMessageEventStream,
	registerProvider,
	unregisterProvider,
	type AssistantMessage,
	type Model,
	type Provider,
	type Usage,
} from '@mohanscodex/spectra-ai';
import {
	FileTraceStore,
	InMemoryTraceStore,
	Redactor,
	TraceRecorder,
	createTraceReplay,
	rehydrateSecretPlaceholders,
	replayTrace,
	traceAgentRun,
	traceMessages,
	traceSecretRefs,
	type TraceRecord,
} from '../index.js';

const fixtureProviderName = 'trace-fixture-provider';
const fixtureReplayProviderName = 'trace-replay-provider';
const fixtureModelId = 'fixture-model';
const secret = 'sk-live-super-secret-1234567890';

function fixtureModel(provider: string): Model {
	return {
		id: fixtureModelId,
		name: 'Fixture Model',
		provider,
		api: 'fixture',
	};
}

function usage(input: number, output: number, cost: number): Usage {
	return {
		input,
		output,
		cacheRead: 10,
		cacheWrite: 5,
		inputUncached: input - 10,
		totalTokens: input + output,
		cost: {
			input: cost / 2,
			output: cost / 2,
			cacheRead: 0,
			cacheWrite: 0,
			total: cost,
		},
	};
}

function assistantMessage(
	provider: string,
	content: AssistantMessage['content'],
	stopReason: AssistantMessage['stopReason'],
	messageUsage: Usage,
	timestamp: number,
	errorMessage?: string,
): AssistantMessage {
	return {
		role: 'assistant',
		content,
		provider,
		model: fixtureModelId,
		usage: messageUsage,
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp,
	};
}

function createFixtureProvider(name: string, responses: AssistantMessage[]): Provider {
	let index = 0;
	return {
		name,
		stream: model => {
			const stream = new AssistantMessageEventStream();
			const response = responses[index++];
			if (!response) {
				const failed: AssistantMessage = {
					role: 'assistant',
					content: [],
					provider: model.provider,
					model: model.id,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
					stopReason: 'error',
					errorMessage: 'fixture responses exhausted',
					timestamp: Date.now(),
				};
				queueMicrotask(() => stream.push({ type: 'error', reason: 'error', error: failed }));
				return stream;
			}
			const message = JSON.parse(JSON.stringify(response)) as AssistantMessage;
			queueMicrotask(() => {
				if (message.stopReason === 'error' || message.stopReason === 'aborted') {
					stream.push({ type: 'error', reason: message.stopReason, error: message });
				} else {
					stream.push({ type: 'done', reason: message.stopReason, message });
				}
			});
			return stream;
		},
	};
}

function echoTool(received: Record<string, unknown>[]): AgentTool {
	return {
		name: 'echo',
		description: 'Echo text and a token',
		parameters: {
			type: 'object',
			properties: { text: { type: 'string' }, token: { type: 'string' } },
			required: ['text'],
		},
		execute: async (_toolCallId, args) => {
			received.push(args);
			return {
				content: [{ type: 'text', text: `processed ${String(args.text)} ${String(args.token ?? '')}`.trim() }],
				details: { echoed: true },
			};
		},
	};
}

describe('redaction and traces', () => {
	it('redacts secrets and sensitive keys while preserving named replay placeholders', () => {
		const plainSecret = 'plain-secret-value';
		const redactor = new Redactor({
			secrets: [plainSecret],
			secretRefs: { API_KEY: secret },
			redactEmails: true,
		});
		const redacted = redactor.redactValue({
			headers: { Authorization: `Bearer ${secret}`, 'X-Api-Key': 'raw-api-key-1234' },
			password: 'p@ssw0rd',
			nested: { token: plainSecret },
			apiKey: secret,
			email: 'developer@example.com',
			note: `key ${plainSecret} and ${secret}`,
			url: `https://user:${secret}@example.com/path`,
		}) as Record<string, unknown>;
		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain(secret);
		expect(serialized).not.toContain(plainSecret);
		expect(serialized).not.toContain('raw-api-key-1234');
		expect(serialized).not.toContain('p@ssw0rd');
		expect(serialized).not.toContain('developer@example.com');
		expect((redacted.headers as Record<string, unknown>).Authorization).toContain('{{secret:API_KEY}}');
		expect(redacted.apiKey).toBe('{{secret:API_KEY}}');
		expect(redactor.redactString('api_key=abc123456 token=plain-secret-value')).toContain('[REDACTED]');
		expect(rehydrateSecretPlaceholders(redacted, { API_KEY: secret })).toEqual({
			headers: { Authorization: `Bearer ${secret}`, 'X-Api-Key': '[REDACTED]' },
			password: '[REDACTED]',
			nested: { token: '[REDACTED]' },
			apiKey: secret,
			email: '[REDACTED]',
			note: `key [REDACTED] and ${secret}`,
			url: `https://[REDACTED]:[REDACTED]@example.com/path`,
		});
		const circular: Record<string, unknown> = { value: 'kept' };
		circular.self = circular;
		const safe = redactor.redactValue(circular) as Record<string, unknown>;
		expect(safe.self).toBe('[Circular]');
	});

	it('traces agent events without changing live tool values and attributes usage and cost', async () => {
		registerProvider(createFixtureProvider(fixtureProviderName, [
			assistantMessage(fixtureProviderName, [{
				type: 'toolCall',
				id: 'call-1',
				name: 'echo',
				arguments: { text: 'hello', token: secret },
			}], 'toolUse', usage(100, 20, 0.003), 10),
			assistantMessage(fixtureProviderName, [{ type: 'text', text: 'final answer' }], 'stop', usage(200, 40, 0.004), 20),
		]));
		let clock = 1_000;
		const now = () => {
			const current = clock;
			clock += 10;
			return current;
		};
		try {
			const received: Record<string, unknown>[] = [];
			const agent = new Agent({
				model: fixtureModel(fixtureProviderName),
				tools: [echoTool(received)],
			});
			const run = await traceAgentRun(agent, `use ${secret} for this task`, {
				id: 'trace-agent-1',
				name: 'agent-run',
				version: 'v1',
				tags: ['fixture', 'fixture'],
				metadata: { apiKey: secret, stage: 'test' },
				redaction: { secretRefs: { API_KEY: secret } },
				now,
			});

			expect(run.text).toBe('final answer');
			expect(received).toEqual([{ text: 'hello', token: secret }]);
			expect(run.trace.status).toBe('completed');
			expect(run.trace.version).toBe('v1');
			expect(run.trace.tags).toEqual(['fixture']);
			expect(JSON.stringify(run.trace)).not.toContain(secret);
			expect(run.trace.input).toBe('use {{secret:API_KEY}} for this task');
			expect(run.trace.metadata).toEqual({ apiKey: '{{secret:API_KEY}}', stage: 'test' });
			expect(traceSecretRefs(run.trace)).toEqual(['API_KEY']);
			expect(run.trace.usage).toMatchObject({
				requests: 2,
				turns: 2,
				toolCalls: 1,
				toolErrors: 0,
				unpricedRequests: 0,
				usage: {
					input: 300,
					output: 60,
					cacheRead: 20,
					cacheWrite: 10,
					totalTokens: 360,
				},
			});
			expect(run.trace.usage.usage.cost?.total).toBeCloseTo(0.007);
			expect(run.trace.models[`${fixtureProviderName}/${fixtureModelId}`]).toMatchObject({
				provider: fixtureProviderName,
				model: fixtureModelId,
				requests: 2,
				turns: 2,
				unpricedRequests: 0,
			});
			expect(run.trace.tools.echo).toMatchObject({ toolName: 'echo', calls: 1, errors: 0 });
			expect(run.trace.tools.echo.totalDurationMs).toBeGreaterThan(0);

			const messages = traceMessages(run.trace);
			expect(messages).toHaveLength(4);
			expect(JSON.stringify(messages)).toContain('{{secret:API_KEY}}');
			expect(JSON.stringify(messages)).not.toContain(secret);

			const replayed = [];
			for await (const event of replayTrace(run.trace)) replayed.push(event);
			expect(replayed).toEqual(run.trace.events);
			const replayedWithSecret = [];
			for await (const event of replayTrace(run.trace, { secretRefs: { API_KEY: secret } })) {
				replayedWithSecret.push(event);
			}
			expect(JSON.stringify(replayedWithSecret)).toContain(secret);
		} finally {
			unregisterProvider(fixtureProviderName);
		}
	});

	it('stores redacted traces in memory and atomic files', async () => {
		const recorder = new TraceRecorder({
			id: 'stored-trace',
			name: 'stored',
			version: 'v1',
			redaction: { secretRefs: { API_KEY: secret } },
		});
		recorder.begin({ prompt: `use ${secret}` });
		recorder.record('note', { value: secret });
		const trace = recorder.complete({ ok: true });
		expect(JSON.stringify(trace)).not.toContain(secret);

		const memory = new InMemoryTraceStore();
		await memory.save(trace);
		expect(await memory.load('stored-trace')).toEqual(trace);
		expect(await memory.list({ name: 'stored' })).toHaveLength(1);
		expect(await memory.list({ status: 'failed' })).toHaveLength(0);

		const directory = await mkdtemp(join(tmpdir(), 'spectra-trace-'));
		try {
			const store = new FileTraceStore(directory);
			await store.save(trace);
			const files = await readdir(directory);
			expect(files).toHaveLength(1);
			const contents = await readFile(join(directory, files[0]), 'utf8');
			expect(contents).not.toContain(secret);
			expect(await store.load('stored-trace')).toEqual(trace);
			expect(await store.list()).toEqual([trace]);

			const failed = new TraceRecorder({ id: 'failed-trace', name: 'failed' });
			failed.begin();
			failed.fail(new Error('boom'));
			await store.save(failed.snapshot());
			expect(await store.list({ status: 'failed' })).toHaveLength(1);
			expect(await store.list({ status: 'completed' })).toHaveLength(1);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('replays recorded agent turns offline after rehydrating named secrets', async () => {
		registerProvider(createFixtureProvider(fixtureProviderName, [
			assistantMessage(fixtureProviderName, [{
				type: 'toolCall',
				id: 'call-replay',
				name: 'echo',
				arguments: { text: 'hello', token: secret },
			}], 'toolUse', usage(100, 20, 0.003), 10),
			assistantMessage(fixtureProviderName, [{ type: 'text', text: 'replayed final' }], 'stop', usage(110, 30, 0.004), 20),
		]));
		let replayRegistered = false;
		try {
			const originalReceived: Record<string, unknown>[] = [];
			const original = new Agent({
				model: fixtureModel(fixtureProviderName),
				tools: [echoTool(originalReceived)],
			});
			const source = await traceAgentRun(original, `task with ${secret}`, {
				id: 'replay-source-trace',
				redaction: { secretRefs: { API_KEY: secret } },
			});
			expect(source.trace.status).toBe('completed');
			expect(originalReceived[0]?.token).toBe(secret);
			expect(JSON.stringify(source.trace)).not.toContain(secret);

			unregisterProvider(fixtureProviderName);
			const replay = createTraceReplay(source.trace, {
				name: fixtureReplayProviderName,
				secretRefs: { API_KEY: secret },
			});
			registerProvider(replay.provider);
			replayRegistered = true;
			expect(replay.remaining()).toBe(2);

			const replayReceived: Record<string, unknown>[] = [];
			const replayedAgent = new Agent({
				model: replay.model,
				tools: [echoTool(replayReceived)],
			});
			const input = rehydrateSecretPlaceholders(source.trace.input, { API_KEY: secret }) as string;
			let finalText = '';
			for await (const event of replayedAgent.run(input)) {
				if (event.type === 'turn_end' && event.message.stopReason !== 'toolUse') {
					finalText = event.message.content
						.filter(block => block.type === 'text')
						.map(block => block.text)
						.join('');
				}
			}
			expect(finalText).toBe('replayed final');
			expect(replayReceived).toEqual([{ text: 'hello', token: secret }]);
			expect(replay.remaining()).toBe(0);

			for await (const _event of replayedAgent.run('one more turn')) {
				// Exhausted traces surface a provider error instead of hanging or inventing a response.
			}
			expect(replayedAgent.messages.at(-1)).toMatchObject({
				role: 'assistant',
				stopReason: 'error',
				errorMessage: 'Trace replay exhausted after 2 recorded response(s)',
			});
			replay.reset();
			expect(replay.remaining()).toBe(2);
		} finally {
			unregisterProvider(fixtureProviderName);
			if (replayRegistered) unregisterProvider(fixtureReplayProviderName);
		}
	});

	it('records failed agent outcomes with provider errors redacted', async () => {
		const providerError = `upstream rejected ${secret}`;
		registerProvider(createFixtureProvider(fixtureProviderName, [
			assistantMessage(fixtureProviderName, [], 'error', usage(50, 0, 0.001), 10, providerError),
		]));
		try {
			const agent = new Agent({ model: fixtureModel(fixtureProviderName) });
			const run = await traceAgentRun(agent, `request with ${secret}`, {
				id: 'failed-agent-trace',
				redaction: { secretRefs: { API_KEY: secret } },
			});
			expect(run.trace.status).toBe('failed');
			expect(run.trace.error).toContain('{{secret:API_KEY}}');
			expect(run.trace.error).not.toContain(secret);
			expect(JSON.stringify(run.trace)).not.toContain(secret);
			expect(run.trace.usage.requests).toBe(1);
			expect(run.trace.usage.unpricedRequests).toBe(0);
		} finally {
			unregisterProvider(fixtureProviderName);
		}
	});

	it('estimates cost for unpriced model usage', async () => {
		registerProvider(createFixtureProvider(fixtureProviderName, [
			assistantMessage(fixtureProviderName, [{ type: 'text', text: 'ok' }], 'stop', {
				input: 100,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120,
			}, 10),
		]));
		try {
			const agent = new Agent({ model: fixtureModel(fixtureProviderName) });
			const run = await traceAgentRun(agent, 'estimate', {
				id: 'estimated-cost-trace',
				costEstimator: (_model, messageUsage) => messageUsage.input * 0.001 + messageUsage.output * 0.002,
			});
			expect(run.trace.usage.requests).toBe(1);
			expect(run.trace.usage.unpricedRequests).toBe(0);
			expect(run.trace.usage.usage.cost?.total).toBeCloseTo(0.14);
			expect(run.trace.models[`${fixtureProviderName}/${fixtureModelId}`]?.usage.cost?.total).toBeCloseTo(0.14);
		} finally {
			unregisterProvider(fixtureProviderName);
		}
	});

	it('rejects replay for traces without recorded assistant turns', () => {
		const recorder = new TraceRecorder({ id: 'empty-trace' });
		recorder.begin('input');
		recorder.record('note', { value: 1 });
		const trace: TraceRecord = recorder.complete();
		expect(() => createTraceReplay(trace)).toThrow(/no recorded assistant responses/);
	});
});
