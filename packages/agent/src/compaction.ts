import { createHash } from 'node:crypto';
import { getProvider, getProviderEnvApiKey, initProviders, stream } from '@mohanscodex/spectra-ai';
import type { AssistantMessage, Context, Message, Model, ToolResultMessage, Usage } from '@mohanscodex/spectra-ai';
import { BudgetExceededError, type RunBudget } from './limits.js';

const DEFAULT_RESERVE_TOKENS = 16_384;
const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
const IMAGE_TOKEN_ESTIMATE = 1_200;
const MESSAGE_FRAMING_TOKENS = 4;

const SUMMARY_PROMPT = `Summarize the conversation prefix for continued work using these section headings: Goal, Decisions, Constraints, Evidence, Open tasks, Next steps. Preserve:
- The user's current goal and explicit requirements
- Decisions, constraints, and unresolved questions
- Files read, created, or modified, including relevant paths
- Tool results and errors that affect the remaining work
- Current progress and concrete next steps

Do not invent facts. Do not continue the task. Return only the summary.

Conversation prefix:
`;

export interface CompactionCheckpoint {
	sourceLength: number;
	sourceHash: string;
	messages: Message[];
}

export interface SummaryRequest {
	messages: readonly Message[];
	prompt: string;
	maxTokens: number;
	signal?: AbortSignal;
}

export interface CompactionOptions extends CompactionCallbacks {
	/** Count text tokens with a model-specific tokenizer. Images retain the built-in estimate. */
	countTokens?: (text: string) => number;
	/** Also preserves the entire call/result group when any member is pinned. */
	pinned?: (message: Message) => boolean;
	/** Replace stale text results with a short preview and any artifact references. Set false to disable. */
	pruneToolOutputs?: boolean;
	/** Use an explicit secondary model instead of the session model. */
	summaryModel?: Model;
	/** Shared ledger charged for provider summary attempts, tokens, cost and deadline. */
	budget?: RunBudget;
	/** Supply a local or custom summarizer instead of making a provider call. */
	summarize?: (request: SummaryRequest) => string | Promise<string>;
	/** Restore a trusted checkpoint only if it matches the source transcript. */
	checkpoint?: CompactionCheckpoint;
	onCheckpoint?: (checkpoint: CompactionCheckpoint) => void | Promise<void>;
	onUsage?: (usage: Usage, model: Model) => void;
	onError?: (error: unknown) => void;
	contextWindow?: number;
	threshold?: number;
	thresholdTokens?: number;
	reserveTokens?: number;
	summaryMaxTokens?: number;
	keepRecentTokens?: number;
	nonMessageTokens?: number;
}

export interface CompactionBudget {
	contextWindow: number;
	thresholdTokens: number;
	reserveTokens: number;
	keepRecentTokens: number;
	summaryMaxTokens: number;
}

export interface CompactionModelInfo {
	sessionModel?: Model;
	replyTokens?: number;
	api?: string;
	baseUrl?: string;
	model: string;
	provider: string;
	contextWindow?: number;
	nonMessageTokens?: number;
	/** Provider request headers (auth/routing) mirrored from the session model. */
	headers?: Record<string, string>;
}
export interface CompactionCallbacks {
	onCompacted?: (messages: readonly Message[]) => void | Promise<void>;
}

export interface MessageEstimateOptions {
	countTokens?: (text: string) => number;
	excludeOpaqueReasoning?: boolean;
}


export function estimateTokens(text: string): number {
	if (!text) return 0;
	return Math.ceil(new TextEncoder().encode(text).byteLength / 4);
}

function stringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? '';
	} catch {
		return String(value);
	}
}

function estimateFileBlock(block: Extract<ToolResultMessage['content'][number], { type: 'file' }>, count: (text: string) => number): number {
	const sourceText = block.source?.text?.value;
	if (sourceText) return count(block.filename) + count(sourceText);
	const sizeBytes = block.metadata?.sizeBytes;
	if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0) {
		return count(block.filename) + Math.ceil(sizeBytes / 4);
	}
	return count(block.filename) + count(block.url);
}

export function estimateMessageTokens(message: Message, options: MessageEstimateOptions = {}): number {
	const count = options.countTokens ?? estimateTokens;
	let tokens = MESSAGE_FRAMING_TOKENS;
	if (message.role === 'user') {
		if (typeof message.content === 'string') return tokens + count(message.content);
		for (const block of message.content) {
			if (block.type === 'text') tokens += count(block.text);
			else if (block.type === 'image') tokens += IMAGE_TOKEN_ESTIMATE;
			else tokens += estimateFileBlock(block, count);
		}
		return tokens;
	}

	if (message.role === 'assistant') {
		for (const block of message.content) {
			if (block.type === 'text') tokens += count(block.text);
			else if (block.type === 'thinking') {
				tokens += count(block.thinking);
				if (block.thinkingSignature && !options.excludeOpaqueReasoning) tokens += count(block.thinkingSignature);
			} else {
				tokens += count(block.name) + count(stringify(block.arguments));
				if (block.thinkingSignature && !options.excludeOpaqueReasoning) tokens += count(block.thinkingSignature);
			}
		}
		return tokens;
	}

	tokens += count(message.toolName);
	for (const block of message.content) {
		if (block.type === 'text') tokens += count(block.text);
		else if (block.type === 'image') tokens += IMAGE_TOKEN_ESTIMATE;
		else tokens += estimateFileBlock(block, count);
	}
	return tokens;
}

export function estimateTotalTokens(messages: readonly Message[], options: MessageEstimateOptions = {}): number {
	let total = 0;
	for (const message of messages) total += estimateMessageTokens(message, options);
	return total;
}

function validUsageNumber(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Provider prompt usage without changing SDK semantics. Anthropic reports cache
 * reads/writes outside input; OpenAI includes cached tokens in input. Unknown
 * providers use the largest native prompt-shaped total without adding caches.
 */
export function promptTokensFromUsage(provider: string, usage: Usage): number {
	const input = validUsageNumber(usage.input);
	const cacheRead = validUsageNumber(usage.cacheRead);
	const cacheWrite = validUsageNumber(usage.cacheWrite);
	const derivedPrompt = Math.max(0, validUsageNumber(usage.totalTokens) - validUsageNumber(usage.output));
	const normalizedProvider = provider.toLowerCase();
	if (normalizedProvider.includes('anthropic')) return input + cacheRead + cacheWrite;
	if (normalizedProvider.includes('openai') || normalizedProvider.includes('copilot')) {
		return input || derivedPrompt;
	}
	return Math.max(input, derivedPrompt);
}

export function latestProviderPromptTokens(messages: readonly Message[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue;
		const promptTokens = promptTokensFromUsage(message.provider, message.usage);
		if (promptTokens > 0) return promptTokens;
	}
	return 0;
}

export function resolveCompactionBudget(
	contextWindow: number | undefined,
	options: CompactionOptions = {},
): CompactionBudget | undefined {
	if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 1) return undefined;
	const window = Math.floor(contextWindow);
	const reserveFloor = options.reserveTokens && options.reserveTokens > 0
		? Math.floor(options.reserveTokens)
		: Math.min(DEFAULT_RESERVE_TOKENS, Math.ceil(window * 0.20));
	const reserveTokens = Math.min(window - 1, Math.max(Math.floor(window * 0.15), reserveFloor));

	let thresholdTokens: number;
	if (options.thresholdTokens && Number.isFinite(options.thresholdTokens) && options.thresholdTokens > 0) {
		thresholdTokens = Math.floor(options.thresholdTokens);
	} else if (options.threshold && Number.isFinite(options.threshold) && options.threshold > 0) {
		thresholdTokens = Math.floor(window * Math.min(0.99, options.threshold));
	} else {
		thresholdTokens = window - reserveTokens;
	}
	thresholdTokens = Math.min(window - reserveTokens, Math.max(1, thresholdTokens));

	const requestedRecent = options.keepRecentTokens && options.keepRecentTokens > 0
		? Math.floor(options.keepRecentTokens)
		: DEFAULT_KEEP_RECENT_TOKENS;
	const keepRecentTokens = Math.max(1, Math.min(requestedRecent, Math.max(1, thresholdTokens - 1)));
	return {
		contextWindow: window,
		thresholdTokens,
		reserveTokens,
		keepRecentTokens,
		summaryMaxTokens: options.summaryMaxTokens && Number.isFinite(options.summaryMaxTokens) && options.summaryMaxTokens > 0
			? Math.max(1, Math.floor(options.summaryMaxTokens))
			: Math.max(256, Math.floor(reserveTokens * 0.8)),
	};
}

/** Estimate the request components independently. Pass memory separately from the unaugmented history. */
export function inspectContextBudget(context: Context, options: CompactionOptions & { memoryText?: string } = {}) {
	const count = options.countTokens ?? estimateTokens;
	const instructions = count(context.systemPrompt ?? '');
	const role = context.contextMessages?.length ? count(stringify(context.contextMessages)) : 0;
	const tools = context.tools?.length ? count(stringify(context.tools)) : 0;
	const memory = count(options.memoryText ?? '');
	let attachments = 0;
	for (const message of context.messages) {
		if (message.role === 'assistant' || typeof message.content === 'string') continue;
		for (const block of message.content) {
			if (block.type === 'image') attachments += IMAGE_TOKEN_ESTIMATE;
			if (block.type === 'file') attachments += estimateFileBlock(block, count);
		}
	}
	const history = estimateTotalTokens(context.messages, { ...options, excludeOpaqueReasoning: true }) - attachments;
	const fixed = Math.max(instructions + role + tools + memory, options.nonMessageTokens ?? 0);
	const estimated = fixed + history + attachments;
	const provider = latestProviderPromptTokens(context.messages);
	const budget = resolveCompactionBudget(options.contextWindow, options);
	return { instructions, role, tools, memory, history, attachments, fixed, estimated, provider,
		reply: budget?.reserveTokens, threshold: budget?.thresholdTokens,
		remaining: budget ? budget.thresholdTokens - Math.max(estimated, provider) : undefined };
}

export function contextTokensForCompaction(
	messages: readonly Message[],
	nonMessageTokens = 0,
	countTokens?: (text: string) => number,
): number {
	const providerAnchor = latestProviderPromptTokens(messages);
	const storedEstimate = estimateTotalTokens(messages, { excludeOpaqueReasoning: true, countTokens }) + Math.max(0, nonMessageTokens);
	return Math.max(providerAnchor, storedEstimate);
}

export function needsCompaction(messages: readonly Message[], options: CompactionOptions = {}): boolean {
	const budget = resolveCompactionBudget(options.contextWindow, options);
	if (!budget || messages.length < 2) return false;
	return contextTokensForCompaction(messages, options.nonMessageTokens, options.countTokens) > budget.thresholdTokens;
}

function toolCallIds(message: Message): Set<string> {
	const ids = new Set<string>();
	if (message.role !== 'assistant') return ids;
	for (const block of message.content) {
		if (block.type === 'toolCall') ids.add(block.id);
	}
	return ids;
}

function safeTailStart(messages: readonly Message[], candidate: number): number {
	let start = Math.max(1, Math.min(candidate, messages.length - 1));
	if (messages[start]?.role !== 'toolResult') return start;

	const resultIds = new Set<string>();
	for (let index = start; index < messages.length; index++) {
		const result = messages[index];
		if (result.role !== 'toolResult') break;
		resultIds.add(result.toolCallId);
	}
	for (let index = start - 1; index >= 0; index--) {
		const calls = toolCallIds(messages[index]);
		for (const id of resultIds) {
			if (calls.has(id)) return index;
		}
	}

	while (start < messages.length && messages[start].role === 'toolResult') start++;
	return Math.min(start, messages.length - 1);
}

export function findCompactionCutPoint(messages: readonly Message[], keepRecentTokens: number, options: MessageEstimateOptions = {}): number {
	if (messages.length < 2) return 0;
	let accumulated = 0;
	let candidate = messages.length - 1;
	for (let index = messages.length - 1; index > 0; index--) {
		accumulated += estimateMessageTokens(messages[index], options);
		candidate = index;
		if (accumulated >= keepRecentTokens) break;
	}
	return safeTailStart(messages, candidate);
}

function serializeMessage(message: Message): string {
	if (message.role === 'user') {
		const content = typeof message.content === 'string'
			? message.content
			: message.content.map((block) => {
				if (block.type === 'text') return block.text;
				if (block.type === 'image') return '[image]';
				return `[file: ${block.filename}]${block.source?.text?.value ? `\n${block.source.text.value}` : ''}`;
			}).join('\n');
		return `User:\n${content}`;
	}
	if (message.role === 'assistant') {
		const content = message.content.map((block) => {
			if (block.type === 'text') return block.text;
			if (block.type === 'thinking') return '';
			return `[tool call: ${block.name}]\n${stringify(block.arguments)}`;
		}).join('\n');
		return `Assistant:\n${content}`;
	}
	const content = message.content.map((block) => {
		if (block.type === 'text') return block.text;
		if (block.type === 'image') return '[image]';
		return `[file: ${block.filename}]`;
	}).join('\n');
	return `Tool result (${message.toolName}${message.isError ? ', error' : ''}):\n${content}`;
}

export function buildCompactionPrompt(messages: readonly Message[]): string {
	return SUMMARY_PROMPT + messages.map(serializeMessage).join('\n\n');
}

function pinnedMessages(prefix: readonly Message[], pinned?: CompactionOptions['pinned']): Set<Message> {
	const keep = new Set<Message>();
	if (!pinned) return keep;
	for (let i = 0; i < prefix.length;) {
		const start = i++;
		if (toolCallIds(prefix[start]).size) {
			while (prefix[i]?.role === 'toolResult') i++;
		}
		const group = prefix.slice(start, i);
		if (group.some(pinned)) for (const item of group) keep.add(item);
	}
	return keep;
}

function replacePrefix(messages: readonly Message[], cut: number, summary: string, keep: Set<Message>, options: CompactionOptions): Message[] {
	const text = summary.trim();
	if (!text || cut <= 0 || cut >= messages.length || keep.size === cut) return [...messages];
	const compacted: Message[] = [
		{
			role: 'user',
			content: '[Context Compaction]\n\n' + text,
			timestamp: Date.now(),
			metadata: { compactedMessageCount: cut - keep.size },
		},
		...messages.slice(0, cut).filter(message => keep.has(message)),
		...messages.slice(cut),
	];
	return estimateTotalTokens(compacted, options) < estimateTotalTokens(messages, options) ? compacted : [...messages];
}

export function compactMessages(
	messages: readonly Message[],
	summary: string,
	options: CompactionOptions = {},
): Message[] {
	const cut = findCompactionCutPoint(messages, options.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS, options);
	return replacePrefix(messages, cut, summary, pinnedMessages(messages.slice(0, cut), options.pinned), options);
}

function prune(message: Message): Message {
	if (message.role !== 'toolResult' || message.isError) return message;
	const content = message.content.map(block => {
		if (block.type !== 'text' || block.text.length <= 1024) return block;
		const refs = [...new Set(block.text.match(/artifact:\/\/[^\s"'<>]+/g) ?? [])];
		const text = [block.text.slice(0, 256), '[Earlier tool output abbreviated]', ...refs].join('\n');
		return text.length < block.text.length ? { ...block, text } : block;
	});
	return { ...message, content };
}

function fingerprint(messages: readonly Message[]): string {
	return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}

/** Recheck the current pin policy, including duplicate messages in restored JSON. */
function retainsPins(source: Message[], reduced: Message[], pinned: CompactionOptions['pinned']): boolean {
	if (!pinned) return true;
	const pins = pinnedMessages(source, pinned);
	if (!pins.size) return true;
	let index = 0;
	for (const message of source) {
		if (!pins.has(message)) continue;
		const hash = fingerprint([message]);
		while (index < reduced.length && reduced[index] !== message && fingerprint([reduced[index]]) !== hash) index++;
		if (index === reduced.length) return false;
		index++;
	}
	return true;
}

type KeyResolver = (provider: string) => string | undefined | Promise<string | undefined>;

async function generateSummary(
	request: SummaryRequest, model: Model, getApiKey: KeyResolver, options: CompactionOptions,
): Promise<string> {
	if (options.summarize) return options.summarize(request);
	let apiKey = await getApiKey(model.provider) ?? getProviderEnvApiKey(model.provider);
	if (!apiKey && model.baseUrl) {
		const url = new URL(model.baseUrl);
		if (['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) apiKey = 'local';
	}
	if (!apiKey) throw new Error('Compaction unavailable without credentials for ' + model.provider);
	if (request.signal?.aborted) return '';
	options.budget?.attempt(model);
	if (!getProvider(model.provider)) initProviders();
	const events = stream(
		model,
		{ messages: [{ role: 'user', content: request.prompt, timestamp: Date.now() }] },
		{ apiKey, signal: request.signal, maxTokens: request.maxTokens },
	);
	let summary = '';
	for await (const event of events) {
		if (event.type === 'error') {
			options.onUsage?.(event.error.usage, model);
			options.budget?.record(event.error.usage, model);
			throw new Error(event.error.errorMessage ?? 'Compaction provider failed');
		}
		if (event.type === 'done') {
			options.onUsage?.(event.message.usage, model);
			options.budget?.record(event.message.usage, model);
			if (event.reason !== 'stop') throw new Error('Incomplete compaction summary: ' + event.reason);
			const text = event.message.content.map(block => block.type === 'text' ? block.text : '').join('');
			return text || summary;
		}
		if (request.signal?.aborted) return '';
		if (event.type === 'text_delta') summary += event.delta;
	}
	throw new Error('Compaction stream ended without a completed summary');
}

export function createTransformContextFn(
	getModel: () => CompactionModelInfo | null,
	getApiKey: KeyResolver,
	options: CompactionOptions = {},
	callbacks: CompactionCallbacks = {},
) {
	let cached: { source: Message[]; messages: Message[] } | undefined;
	let checkpoint = options.checkpoint;
	return async (messages: Message[], signal?: AbortSignal): Promise<Message[]> => {
		let active = messages;
		try {
			if (checkpoint) {
				const { sourceLength, sourceHash } = checkpoint;
				const source = messages.slice(0, sourceLength);
				// A checkpoint can predate a stricter pin policy. Never restore it over newly pinned data.
				if (sourceLength > 0 && source.length === sourceLength && fingerprint(source) === sourceHash &&
					retainsPins(source, checkpoint.messages, options.pinned)) {
					cached = { source, messages: [...checkpoint.messages] };
				}
				checkpoint = undefined;
			}
			if (cached) {
				if (cached.source.every((message, i) => message === messages[i]) &&
					retainsPins(cached.source, cached.messages, options.pinned)) {
					active = [...cached.messages, ...messages.slice(cached.source.length)];
				} else cached = undefined;
			}
			const info = getModel();
			if (!info || signal?.aborted) return active;
			const budget = resolveCompactionBudget(options.contextWindow ?? info.contextWindow, {
				...options, reserveTokens: Math.max(info.replyTokens ?? 0, options.reserveTokens ?? 0) || undefined,
			});
			if (!budget) return active;
			const fixed = info.nonMessageTokens ?? options.nonMessageTokens ?? 0;
			const room = budget.thresholdTokens - fixed;
			if (room <= 0) throw new Error('Fixed request inputs exceed compaction threshold (' + fixed + ' tokens for ' + budget.thresholdTokens + ' available)');

			// A provider count from before a reduction no longer describes the working context.
			const newMessages = cached ? messages.slice(cached.source.length) : messages;
			const estimate = (items: readonly Message[]) => estimateTotalTokens(items, { ...options, excludeOpaqueReasoning: true });
			const original = estimate(active);
			if (Math.max(original, latestProviderPromptTokens(newMessages) - fixed) <= room) return active;
			if (active.length < 2) throw new Error('Latest message exceeds available context after reserving fixed inputs and reply space');
			const keepRecentTokens = Math.min(budget.keepRecentTokens, Math.max(1, Math.floor(room * 0.7)));
			let cut = findCompactionCutPoint(active, keepRecentTokens, options);
			const pinned = pinnedMessages(active, options.pinned);
			const availableAt = (index: number) => room - estimate(active.filter((message, i) => i >= index || pinned.has(message)));
			let available = availableAt(cut);
			// A single large result can exceed the recent-history target. Retry once
			// with only the final group and pinned facts protected from summarization.
			if (available <= 0 && active.length > 1) {
				cut = safeTailStart(active, active.length - 1);
				available = availableAt(cut);
			}
			if (available <= 0) throw new Error('Pinned messages and recent history exceed compaction threshold');
			if (cut <= 0 || cut >= active.length) return active;
			const prefix = active.slice(0, cut);
			const keep = new Set(prefix.filter(message => pinned.has(message)));
			const earlier = prefix.filter(message => !keep.has(message));
			if (!earlier.length) throw new Error('No unpinned messages available for compaction');
			let reduced: Message[] | undefined;
			if (options.pruneToolOutputs !== false) {
				const pruned = active.map((message, i) => i < cut && !keep.has(message) ? prune(message) : message);
				const size = estimate(pruned);
				if (size <= room && size < original) reduced = pruned;
			}
			if (!reduced) {
				const model = options.summaryModel ?? info.sessionModel ?? {
					id: info.model, name: info.model, provider: info.provider, api: info.api ?? info.provider,
					headers: info.headers, baseUrl: info.baseUrl,
				};
				const request: SummaryRequest = {
					messages: earlier, signal, maxTokens: Math.min(budget.summaryMaxTokens, available),
					prompt: buildCompactionPrompt(options.pruneToolOutputs === false ? earlier : earlier.map(prune)),
				};
				const summary = await generateSummary(request, model, getApiKey, options);
				if (signal?.aborted) return active;
				if ((options.countTokens ?? estimateTokens)(summary) > request.maxTokens) throw new Error('Summary exceeded its output budget');
				reduced = replacePrefix(active, cut, summary, keep, options);
				const size = estimate(reduced);
				if (size >= original) throw new Error('Summary did not reduce the working context');
				if (size > room) throw new Error('Summary and retained history exceed compaction threshold');
			}
			cached = { source: [...messages], messages: reduced };
			active = reduced;
			// Persistence is best-effort. Keep the reduced working copy on storage failures.
			const onCompacted = callbacks.onCompacted ?? options.onCompacted;
			try { await onCompacted?.(reduced); }
			catch (error) { options.onError?.(error); }
			if (options.onCheckpoint) {
				await options.onCheckpoint({ sourceHash: fingerprint(messages), sourceLength: messages.length, messages: reduced });
			}
			return reduced;
		} catch (error) {
		if (error instanceof BudgetExceededError) throw error;
			options.onError?.(error);
			return active;
		}
	};
}

/** Create a per-session transform. The original transcript remains available to the caller. */
export function createAgentCompaction(
	options: CompactionOptions | true,
	getModel: () => Model,
	getApiKey: KeyResolver,
	getFixedTokens: () => number = () => 0,
	getReplyTokens?: () => number | undefined,
) {
	const config = options === true ? {} : options;
	return createTransformContextFn(() => {
		const model = getModel();
		return {
			replyTokens: getReplyTokens?.(), sessionModel: model, model: model.id, provider: model.provider, api: model.api, baseUrl: model.baseUrl,
			contextWindow: model.contextWindow, headers: model.headers,
			nonMessageTokens: Math.max(getFixedTokens(), config.nonMessageTokens ?? 0),
		};
	}, getApiKey, config);
}
