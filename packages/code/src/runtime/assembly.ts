import type { AgentConfig, AgentTool } from '@mohanscodex/spectra-agent';
import { getProvider, resolveModel, type Model } from '@mohanscodex/spectra-ai';
import type { ContextResult } from '../services/context.js';
import { buildContextMessages } from '../services/context.js';
import type { MemoryContextOptions } from '../services/memory-context.js';
import { prepareInstructions, requestHooks } from '../services/request-policy.js';

import { registerCustomProvider } from '../services/custom-providers.js';
import { readAll } from '../services/auth-store.js';
import { resolveProviderHeaders } from '../services/model-service.js';
import { lookupContextWindow } from '../tui/utils/model-config.js';
import type { CustomProviderConfig } from '../services/config.js';

export function resolveCodingModel(provider: string, id: string, custom: CustomProviderConfig | undefined,
	sessionId: string | undefined, effort?: string, credential = readAll()[provider]): Model {
	if (custom?.enabled === false) throw new Error('Provider disabled: ' + provider);
	if (custom && !getProvider(provider)) registerCustomProvider(provider, custom);
	const account = credential?.type === 'oauth' && credential.accountId;
	const baseUrl = custom?.baseUrl ?? (provider === 'snowflake-cortex' && account
		? 'https://' + account + '.snowflakecomputing.com/api/v2/cortex/v1' : undefined);
	return resolveModel({
		provider, id, baseUrl, reasoning: !!effort && effort !== 'none' && effort !== 'off',
		contextWindow: custom?.models?.[id]?.contextWindow ?? lookupContextWindow(id, provider),
		headers: resolveProviderHeaders(provider, credential, custom?.headers, sessionId),
	}, { validateProvider: false });
}

/** Resolve the shared `provider/model` configuration syntax used by coding hosts. */
export function resolveCodingModelReference(reference: string, fallbackProvider = 'anthropic') {
	const value = reference.trim();
	const separator = value.indexOf('/');
	if (separator < 0) return { provider: fallbackProvider, model: value };
	const provider = value.slice(0, separator).trim();
	const model = value.slice(separator + 1).trim();
	if (!provider || !model) throw new Error(`Invalid model reference: ${reference}`);
	return { provider, model };
}

/** The shared policy boundary that turns project context and an unfiltered tool pool into model-ready instructions. */
export function assembleCodingRuntime(input: {
	context: ContextResult;
	tools: AgentTool[];
	contextWindow?: number;
	provider: string;
	rolePrompt?: string;
}) {
	return prepareInstructions(input.context, input.tools, input.contextWindow, input.provider, input.rolePrompt);
}

/** Prepare the policy-dependent Agent configuration shared by TUI, ACP and headless hosts. */
export function assembleCodingAgentConfig(input: {
	context: ContextResult;
	tools: AgentTool[];
	contextWindow?: number;
	provider: string;
	rolePrompt?: string;
	model: Model;
	cwd: string;
	memory?: MemoryContextOptions['config'];
	getApiKey: (provider: string) => string | undefined | Promise<string | undefined>;
	safety?: AgentConfig['safety'];
	thinkingEffort?: string;
	maxTurns?: number;
	projectOnlyMemory?: boolean;
}): AgentConfig & ReturnType<typeof prepareInstructions> & {
	compactionModel: import("../services/compaction.js").CompactionModelInfo;
	model: Model;
	getApiKey: NonNullable<AgentConfig['getApiKey']>;
} {
	const prepared = assembleCodingRuntime(input);
	const contextMessages = buildContextMessages(input.rolePrompt, {
		cwd: input.cwd,
		config: input.memory,
		contextWindow: input.contextWindow,
	});
	return {
		...prepared,
		contextMessages,
		model: input.model,
		getApiKey: input.getApiKey,
		safety: input.safety,
		streamOptions: input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : undefined,
		maxTurns: input.maxTurns,
		...requestHooks(input.model, input.cwd, input.getApiKey, prepared.systemPrompt, prepared.tools, input.rolePrompt ?? '', input.projectOnlyMemory),
	};
}
