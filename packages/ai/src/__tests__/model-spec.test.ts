import { describe, expect, it } from 'vitest';
import '../providers/register-builtins.js';
import { getProviderModels } from '../models.js';
import { listProviders, resolveProviderId } from '../registry.js';
import { resolveModel } from '../model-spec.js';

describe('resolveModel', () => {
	it('resolves a provider/model string', () => {
		const model = resolveModel('anthropic/claude-sonnet-4-20250514');
		expect(model.provider).toBe('anthropic');
		expect(model.id).toBe('claude-sonnet-4-20250514');
		expect(model.name.length).toBeGreaterThan(0);
		expect(model.api).toBe('anthropic-messages');
	});

	it('accepts the canonical openai provider', () => {
		const model = resolveModel('openai/gpt-4o');
		expect(model.provider).toBe('openai');
		expect(model.name.length).toBeGreaterThan(0);
		expect(model.api).toBe('openai-chat');
	});

	it('selects the native Google and Vertex protocols', () => {
		expect(resolveModel('google/gemini-3.1-pro-preview').api).toBe('google-generative-ai');
		expect(resolveModel('google-vertex/gemini-3.1-pro-preview').api).toBe('google-vertex');
	});

	it('keeps the provider prefix out of ids that contain slashes', () => {
		const model = resolveModel('openrouter/anthropic/claude-3.5-sonnet');
		expect(model.provider).toBe('openrouter');
		expect(model.id).toBe('anthropic/claude-3.5-sonnet');
	});

	it('falls back to the model id when the catalog has no entry', () => {
		expect(resolveModel('perplexity/sonar').name).toBe('sonar');
	});

	it('fills contextWindow from the bundled catalog', () => {
		const entry = getProviderModels('anthropic').find((model) => model.contextWindow !== undefined);
		if (!entry) throw new Error('catalog has no anthropic entry with contextWindow');

		expect(resolveModel(`anthropic/${entry.id}`).contextWindow).toBe(entry.contextWindow);
	});

	it('respects an explicit protocol and preserves extra model fields', () => {
		const model = resolveModel({
			provider: 'openai',
			id: 'gpt-4o',
			api: 'openai-responses',
			reasoning: true,
			maxTokens: 1024,
			headers: { 'X-Test': '1' },
		});
		expect(model.api).toBe('openai-responses');
		expect(model.reasoning).toBe(true);
		expect(model.maxTokens).toBe(1024);
		expect(model.headers).toEqual({ 'X-Test': '1' });
	});

	it('rejects malformed strings and unknown providers', () => {
		expect(() => resolveModel('gpt-4o')).toThrow(/provider\/model-id/);
		expect(() => resolveModel('nope-provider/model')).toThrow(/Unknown provider/);
	});
});

describe('provider aliases', () => {
	it('resolves canonical openai to the registered transports', () => {
		expect(resolveProviderId('openai')).toBe('openai-completions');
		expect(resolveProviderId('openai', 'openai-chat')).toBe('openai-completions');
		expect(resolveProviderId('openai', 'openai-responses')).toBe('openai-responses');
	});

	it('leaves registry ids and unknown names untouched', () => {
		expect(resolveProviderId('anthropic')).toBe('anthropic');
		expect(resolveProviderId('missing')).toBeUndefined();
	});

	it('does not add the alias to listProviders', () => {
		expect(listProviders()).not.toContain('openai');
		expect(listProviders()).toContain('openai-completions');
	});
});
