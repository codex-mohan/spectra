import { describe, it, expect, vi, beforeEach } from 'vitest';
import { registerProvider, unregisterProvider, getProvider, listProviders, stream, getModels } from '../registry.js';
import { createAnthropicProvider } from '../providers/anthropic.js';
import { createOpenAICompletionsProvider } from '../providers/openai-completions.js';
import {
	CODEX_CLIENT_VERSION,
	createOpenAICodexResponsesProvider,
	OPENAI_CODEX_PROVIDER_CONFIG,
	OPENAI_CODEX_RESPONSES_BASE_URL,
	parseOpenAICodexModels,
} from '../providers/openai-codex-responses.js';
import { mergeOpenAIResponsesHeaders } from '../providers/openai-responses.js';
import type { Model, Context } from '../types.js';
import '../providers/register-builtins.js';

describe('Provider Registry', () => {
	beforeEach(() => {
		registerProvider(createAnthropicProvider());
	});

	it('should register and retrieve provider', () => {
		const provider = getProvider('anthropic');
		expect(provider).toBeDefined();
		expect(provider?.name).toBe('anthropic');
	});

	it('should list all registered providers', () => {
		const providers = listProviders();
		expect(providers).toContain('anthropic');
	});

	it('should return undefined for unknown provider', () => {
		const provider = getProvider('unknown');
		expect(provider).toBeUndefined();
	});

	it('should remove a provider from lookup', () => {
		const provider = { ...createAnthropicProvider(), name: 'temporary-test-provider' };
		registerProvider(provider);
		expect(getProvider('temporary-test-provider')).toBeDefined();
		expect(unregisterProvider('temporary-test-provider')).toBe(true);
		expect(getProvider('temporary-test-provider')).toBeUndefined();
		expect(unregisterProvider('temporary-test-provider')).toBe(false);
	});
});

	it('registers OAuth-backed OpenAI-compatible providers', () => {
		for (const provider of ['github-copilot', 'xai', 'digitalocean', 'snowflake-cortex']) {
			expect(getProvider(provider)).toBeDefined();
		}
	});

describe('openai-codex model catalog', () => {
	it('should have openai-codex registered as a provider', () => {
		const provider = getProvider('openai-codex');
		expect(provider).toBeDefined();
		expect(provider?.name).toBe('openai-codex');
	});

	it('uses the dedicated ChatGPT Codex Responses transport configuration', () => {
		const provider = createOpenAICodexResponsesProvider();

		expect(provider.name).toBe('openai-codex');
		expect(OPENAI_CODEX_PROVIDER_CONFIG).toEqual({
			name: 'openai-codex',
			modelProvider: 'openai-codex',
			baseUrl: OPENAI_CODEX_RESPONSES_BASE_URL,
			defaultHeaders: {
				'OpenAI-Beta': 'responses=experimental',
				originator: 'spectra',
			},
			codexProtocol: true,
		});
		expect(OPENAI_CODEX_RESPONSES_BASE_URL).toBe('https://chatgpt.com/backend-api/codex');
	});

	it('forwards request headers and lets account-scoped values override model defaults', () => {
		expect(mergeOpenAIResponsesHeaders(
			{ 'ChatGPT-Account-Id': 'stale-account', 'X-Model': 'model' },
			{ 'ChatGPT-Account-Id': 'account-123', 'X-Request': 'request' },
		)).toEqual({
			'ChatGPT-Account-Id': 'account-123',
			'X-Model': 'model',
			'X-Request': 'request',
		});
	});

	it('forwards a JSON schema response format to Chat Completions', async () => {
		const requestSpy = vi.fn(async () => new Response('', { status: 400 }));
		const originalFetch = globalThis.fetch;
		globalThis.fetch = requestSpy as typeof fetch;
		try {
			const provider = createOpenAICompletionsProvider();
			await provider.stream(
				{ id: 'gpt-4o', name: 'GPT-4o', provider: 'openai-completions', api: 'openai-chat' },
				{ messages: [] },
				{
					apiKey: 'test-key',
					responseFormat: { type: 'json_schema', name: 'response', schema: { type: 'object' }, strict: true },
				},
			).result().catch(() => undefined);

			const [input, init] = requestSpy.mock.calls[0] as unknown as [string | URL | Request, RequestInit | undefined];
			const request = new Request(input, init);
			const body = await request.json() as Record<string, unknown>;
			expect(body.response_format).toEqual({
				type: 'json_schema',
				json_schema: { name: 'response', schema: { type: 'object' }, strict: true },
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('sends the Codex-specific Responses request contract', async () => {
		const requestSpy = vi.fn(async () => new Response('', { status: 400 }));
		const originalFetch = globalThis.fetch;
		globalThis.fetch = requestSpy as typeof fetch;
		try {
			const provider = createOpenAICodexResponsesProvider();
			await provider.stream(
				{
					id: 'gpt-5.6-terra',
					name: 'GPT-5.6 Terra',
					provider: 'openai-codex',
					api: 'openai-codex',
					headers: { 'User-Agent': 'spectra-code/test' },
				},
				{ systemPrompt: 'You are a coding agent.', messages: [] },
				{ apiKey: 'token', headers: { 'ChatGPT-Account-Id': 'account' } },
			).result();

			const [input, init] = requestSpy.mock.calls[0] as unknown as [string | URL | Request, RequestInit | undefined];
			const request = new Request(input, init);
			expect(request.url).toBe('https://chatgpt.com/backend-api/codex/responses');
			expect(request.headers.get('OpenAI-Beta')).toBe('responses=experimental');
			expect(request.headers.get('originator')).toBe('spectra');
			expect(request.headers.get('User-Agent')).toBe('spectra-code/test');
			expect(request.headers.get('ChatGPT-Account-Id')).toBe('account');
			const body = await request.json() as Record<string, unknown>;
			expect(body).toMatchObject({
				model: 'gpt-5.6-terra',
				instructions: 'You are a coding agent.',
				store: false,
				stream: true,
				tool_choice: 'auto',
				parallel_tool_calls: true,
				include: ['reasoning.encrypted_content'],
				text: { verbosity: 'medium' },
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('normalizes only visible API-supported Codex discovery models', () => {
		expect(parseOpenAICodexModels({ models: [
			{
				slug: 'gpt-codex',
				display_name: 'GPT Codex',
				visibility: 'list',
				supported_in_api: true,
				context_window: 272_000,
				input_modalities: ['text', 'image'],
			},
			{ slug: 'hidden', display_name: 'Hidden', visibility: 'hide', supported_in_api: true },
			{ slug: 'unsupported', display_name: 'Unsupported', visibility: 'list', supported_in_api: false },
		] })).toEqual([{
			id: 'gpt-codex',
			name: 'GPT Codex',
			contextWindow: 272_000,
			supportedInputs: ['text', 'image'],
		}]);
	});

	it('requests the Codex model list with the pinned client version', async () => {
		const requestSpy = vi.fn(async (_url: URL, _init?: RequestInit) => new Response(JSON.stringify({ models: [{
			slug: 'gpt-6.1-sol',
			display_name: 'GPT-6.1-Sol',
			visibility: 'list',
			supported_in_api: true,
			context_window: 272_000,
		}] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
		const originalFetch = globalThis.fetch;
		globalThis.fetch = requestSpy as typeof fetch;
		try {
			const provider = createOpenAICodexResponsesProvider();
			const result = await provider.discoverModels!({ apiKey: 'oauth-token' });
			const [url, init] = requestSpy.mock.calls[0]!;
			expect(url.searchParams.get('client_version')).toBe(CODEX_CLIENT_VERSION);
			expect((init?.headers as Record<string, string> | undefined)?.version).toBe(CODEX_CLIENT_VERSION);
			expect(result?.models.map((m) => m.id)).toEqual(['gpt-6.1-sol']);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('should return a non-empty model list for openai-codex', async () => {
		const models = await getModels('openai-codex');
		expect(models.length).toBeGreaterThan(0);
	});



});

describe('Anthropic Provider', () => {
	it('should create provider with correct name', () => {
		const provider = createAnthropicProvider();
		expect(provider.name).toBe('anthropic');
	});

	it('should create stream that emits error without API key', async () => {
		const provider = createAnthropicProvider();
		const model: Model = {
			id: 'claude-sonnet-4-20250514',
			name: 'Claude Sonnet 4',
			provider: 'anthropic',
			api: 'anthropic-messages',
		};
		const context: Context = { messages: [{ role: 'user', content: 'Hello', timestamp: Date.now() }] };

		const stream = provider.stream(model, context);

		const events: string[] = [];
		for await (const event of stream) {
			events.push(event.type);
		}

		expect(events).toContain('start');
		expect(events).toContain('error');
	});

	it('should list models from provider', async () => {
		const provider = createAnthropicProvider();
		const models = await provider.listModels?.();
		expect(models).toBeDefined();
		expect(Array.isArray(models)).toBe(true);
	});
});

describe('Anthropic Provider thinkingEffort', () => {
	it('should error without API key regardless of thinkingEffort', async () => {
		const provider = createAnthropicProvider();
		const model: Model = {
			id: 'claude-sonnet-4-20250514',
			name: 'Claude Sonnet 4',
			provider: 'anthropic',
			api: 'anthropic-messages',
		};
		const context: Context = { messages: [{ role: 'user', content: 'Hello', timestamp: Date.now() }] };

		const stream = provider.stream(model, context, { thinkingEffort: 'high' });

		const events: string[] = [];
		for await (const event of stream) {
			events.push(event.type);
		}

		expect(events).toContain('error');
	});

});
