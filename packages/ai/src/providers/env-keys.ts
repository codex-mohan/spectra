/**
 * Environment variable resolution shared by every provider transport.
 *
 * Explicit entries cover providers whose env var does not follow the
 * `<PROVIDER>_API_KEY` convention. Everything else derives the conventional
 * name, so a newly registered OpenAI-compatible provider works from the
 * environment without editing this table.
 */
const EXPLICIT_ENV_VARS: Record<string, readonly string[]> = {
	anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_KEY'],
	openai: ['OPENAI_API_KEY'],
	'openai-completions': ['OPENAI_API_KEY'],
	'openai-responses': ['OPENAI_API_KEY'],
	openaiCodex: ['OPENAI_API_KEY'],
	openrouter: ['OPENROUTER_API_KEY'],
	google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
	'google-vertex': ['GOOGLE_VERTEX_ACCESS_TOKEN', 'GOOGLE_ACCESS_TOKEN'],
	groq: ['GROQ_API_KEY'],
	azure: ['AZURE_OPENAI_API_KEY'],
	cerebras: ['CEREBRAS_API_KEY'],
	xai: ['XAI_API_KEY'],
	'togetherai': ['TOGETHER_API_KEY'],
	'fireworks-ai': ['FIREWORKS_API_KEY'],
	'novita-ai': ['NOVITA_API_KEY'],
	moonshotai: ['MOONSHOT_API_KEY'],
	huggingface: ['HF_TOKEN', 'HUGGINGFACE_API_KEY'],
	digitalocean: ['DIGITALOCEAN_ACCESS_TOKEN', 'DIGITALOCEAN_API_KEY'],
};

/**
 * Local OpenAI-compatible runtimes. The derived lookup runs first, so an
 * explicitly configured `*_API_KEY` still wins over the no-auth placeholder.
 */
const LOCAL_NO_AUTH_PROVIDERS: Record<string, string> = {
	ollama: 'ollama-local',
	'lm-studio': 'lm-studio-local',
	'llama-cpp': 'llama-cpp-local',
	vllm: 'vllm-local',
	sglang: 'sglang-local',
};

/** Resolve the API key for a provider id from the environment. */
export function getProviderEnvApiKey(provider: string): string | undefined {
	for (const name of EXPLICIT_ENV_VARS[provider] ?? []) {
		const value = process.env[name];
		if (value) return value;
	}
	const derived = `${provider.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`;
	const derivedValue = process.env[derived];
	if (derivedValue) return derivedValue;
	return LOCAL_NO_AUTH_PROVIDERS[provider];
}
