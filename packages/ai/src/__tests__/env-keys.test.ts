import { afterEach, describe, expect, it } from 'vitest';
import { getProviderEnvApiKey } from '../providers/env-keys.js';

const managed = [
	'OPENAI_API_KEY',
	'ANTHROPIC_API_KEY',
	'DEEPSEEK_API_KEY',
	'FIREWORKS_API_KEY',
	'FIREWORKS_AI_API_KEY',
	'OLLAMA_API_KEY',
];

const previous = new Map(managed.map((name) => [name, process.env[name]]));

afterEach(() => {
	for (const name of managed) {
		const value = previous.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

describe('provider environment keys', () => {
	it('resolves the conventional env var for OpenAI-compatible providers', () => {
		process.env.DEEPSEEK_API_KEY = 'deepseek-key';
		expect(getProviderEnvApiKey('deepseek')).toBe('deepseek-key');
	});

	it('resolves every OpenAI provider id to OPENAI_API_KEY', () => {
		process.env.OPENAI_API_KEY = 'openai-key';
		expect(getProviderEnvApiKey('openai')).toBe('openai-key');
		expect(getProviderEnvApiKey('openai-completions')).toBe('openai-key');
		expect(getProviderEnvApiKey('openai-responses')).toBe('openai-key');
	});

	it('prefers the explicit env name for providers that do not follow the convention', () => {
		process.env.FIREWORKS_API_KEY = 'explicit-key';
		process.env.FIREWORKS_AI_API_KEY = 'derived-key';
		expect(getProviderEnvApiKey('fireworks-ai')).toBe('explicit-key');
	});

	it('keeps the no-auth placeholder for local runtimes without a configured key', () => {
		delete process.env.OLLAMA_API_KEY;
		expect(getProviderEnvApiKey('ollama')).toBe('ollama-local');
	});

	it('returns undefined when no key is configured', () => {
		delete process.env.DEEPSEEK_API_KEY;
		expect(getProviderEnvApiKey('deepseek')).toBeUndefined();
	});
});
