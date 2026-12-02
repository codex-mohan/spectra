import { getProviderModels } from './models.js';
import { getProvider, listProviders } from './registry.js';
import type { Model } from './types.js';

/** Provider spec accepted by {@link resolveModel} in addition to a full {@link Model}. */
export type ModelInput = string | ModelSpec;

export interface ResolveModelOptions {
	/** Throw when the provider is not registered. Defaults to true. */
	validateProvider?: boolean;
}

export interface ModelSpec extends Partial<Omit<Model, 'id' | 'name' | 'provider' | 'api'>> {
	provider: string;
	id: string;
	name?: string;
	api?: string;
}

/** Registry ids that share a single catalog bucket. */
const CATALOG_PROVIDER: Record<string, string> = {
	'openai-completions': 'openai',
	'openai-responses': 'openai',
};

/** Default transport protocol for providers that do not use Chat Completions. */
const PROTOCOL_BY_PROVIDER: Record<string, string> = {
	anthropic: 'anthropic-messages',
	'openai-responses': 'openai-responses',
	'openai-codex': 'openai-codex-responses',
	google: 'google-generative-ai',
	'google-vertex': 'google-vertex',
};

const DEFAULT_PROTOCOL = 'openai-chat';

function parseModelString(spec: string): ModelSpec {
	const separator = spec.indexOf('/');
	if (separator <= 0 || separator === spec.length - 1) {
		throw new Error(`Invalid model "${spec}". Use "provider/model-id", for example "anthropic/claude-sonnet-4".`);
	}
	return { provider: spec.slice(0, separator), id: spec.slice(separator + 1) };
}

/**
 * Resolve a `"provider/model-id"` string or provider/id pair into the
 * {@link Model} object the runtime uses. The display name comes from the
 * bundled catalog when available; otherwise the model id is used, so
 * discovered and custom endpoints work without catalog entries.
 */
export function resolveModel(input: ModelInput, options: ResolveModelOptions = {}): Model {
	const spec = typeof input === 'string' ? parseModelString(input) : input;
	if (!spec.provider || !spec.id) {
		throw new Error('A model requires a non-empty provider and id.');
	}
	if ((options.validateProvider ?? true) && !getProvider(spec.provider)) {
		throw new Error(`Unknown provider "${spec.provider}". Registered: ${listProviders().join(', ')}`);
	}
	const catalogProvider = CATALOG_PROVIDER[spec.provider] ?? spec.provider;
	const entry = getProviderModels(catalogProvider).find((model) => model.id === spec.id);
	const name = spec.name ?? entry?.name ?? spec.id;
	const contextWindow = spec.contextWindow ?? entry?.contextWindow;
	return {
		...spec,
		id: spec.id,
		name,
		provider: spec.provider,
		api: spec.api ?? PROTOCOL_BY_PROVIDER[spec.provider] ?? DEFAULT_PROTOCOL,
		...(contextWindow !== undefined ? { contextWindow } : {}),
	};
}
