import { createHash } from 'node:crypto';
import { getProvider, getProviderEnvApiKey, initProviders, stream } from '@mohanscodex/spectra-ai';
import type { AssistantMessage, Context, Message, Model, ToolCall, ToolResultMessage, Usage } from '@mohanscodex/spectra-ai';
import { BudgetExceededError, type RunBudget } from './limits.js';

const DEFAULT_RESERVE_TOKENS = 16_384;
const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
const DEFAULT_PRUNE_PROTECT_TOKENS = 40_000;
const DEFAULT_PRUNE_MIN_SAVINGS = 20_000;
const DEFAULT_PRUNE_MIN_RESULT_TOKENS = 50;
const DEFAULT_PRUNE_CACHE_WARM_TOKENS = 8_000;
const DEFAULT_PRUNE_CACHE_IDLE_MS = 90 * 60_000;
const PRUNE_PREVIEW_CHARS = 256;
const EMERGENCY_PRUNE_PREVIEWS = [2_000, 512, PRUNE_PREVIEW_CHARS, 0] as const;
const EMERGENCY_PRUNE_MARKER = '[Tool output abbreviated to fit the context window]';
const IMAGE_TOKEN_ESTIMATE = 1_200;
const MESSAGE_FRAMING_TOKENS = 4;
const COMPACTION_SUMMARY_PREFIX = '[Context Compaction]\n\n';
const COMPACTION_TRANSFORM = Symbol.for('spectra.compaction-transform');
const DEFAULT_MAX_OVERFLOW_RETRIES = 1;
const MAX_OVERFLOW_RETRIES = 3;
const DUPLICATE_READ_NOTICE = '[Duplicate read elided: unchanged since a newer read of this file]';
const SUPERSEDED_READ_NOTICE = '[Superseded by a newer read of this file]';
const SUPERSEDED_FULL_READ_NOTICE = '[Superseded by a newer full read of this file]';
const STALE_READ_NOTICE = '[Stale read: file changed after this result. Re-read before relying on it]';
const APPLY_PATCH_HEADER_RE = /^\*\*\* (?:Add|Update|Delete|Move to) File: (.+)$/gm;
const UNIFIED_PATCH_HEADER_RE = /^\+\+\+ (?:b\/)?(.+)$/gm;
const HASHLINE_PATCH_HEADER_RE = /^\s*\[([^\r\n#\]]+?)(?:#[0-9a-fA-F]{4})?\]\s*$/gm;
const MUTATION_TOOLS = new Set(['write', 'edit', 'patch', 'apply_patch', 'multiedit', 'write_file', 'edit_file']);
const SUMMARY_TOOL_RESULT_MAX_CHARS = 2_000;
const READ_RANGE_PART_RE = /^L?\d+(?:(?:[-+]|\.\.)L?\d+|-|\.\.)?$/i;
const READ_SELECTOR_RE = /^(?:raw|conflicts|L?\d+(?:(?:[-+]|\.\.)L?\d+|-|\.\.)?(?:,L?\d+(?:(?:[-+]|\.\.)L?\d+|-|\.\.)?)*)$/i;
const SUMMARY_PROMPT_OVERHEAD_TOKENS = 64;
const SUMMARY_MESSAGE_OVERHEAD_TOKENS = 2;

const SUMMARY_PROMPT = `Summarize the conversation prefix for continued work using these section headings: Goal, Decisions, Constraints, Evidence, Open tasks, Next steps. Preserve:
- The user's current goal and explicit requirements
- Decisions, constraints, and unresolved questions
- Files read, created, or modified, including relevant paths
- Tool results and errors that affect the remaining work
- Current progress and concrete next steps
- Outstanding tasks, marking completed items done and carrying unfinished items forward

If a previous summary is provided, update it instead of starting over. Preserve still-relevant decisions, evidence, and unfinished tasks. Remove only details that are clearly superseded.

Do not invent facts. Do not continue the task. Return only the summary.

Conversation prefix:
`;

export interface CompactionCheckpoint {
	sourceLength: number;
	sourceHash: string;
	messages: Message[];
	/** Summary carried out of the checkpoint for incremental updates. */
	summary?: string;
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
	/** Abbreviate old text results during compaction. Set false to disable. */
	pruneToolOutputs?: boolean;
	/** Elide superseded or stale `read` results and deduplicate repeated reads during compaction. */
	dedupeReads?: boolean;
	/** Override how tool calls are grouped for read supersession. */
	supersedeKey?: (toolName: string, args: Record<string, unknown>) => string | undefined;
	/** Whether a keyed read result covers the entire target. Defaults to detecting truncated reads. */
	supersedeComplete?: (message: ToolResultMessage) => boolean;
	/** Override how successful tool calls identify mutated file paths. */
	mutationKeys?: (toolName: string, args: Record<string, unknown>) => readonly string[] | undefined;
	/** Protect recent tool output from a prune-only reduction. Defaults to a value scaled from available room and capped at 40,000 tokens. */
	pruneProtectTokens?: number;
	/** Require meaningful estimated savings before committing a prune-only reduction. Defaults to a value scaled from available room and capped at 20,000 tokens. */
	pruneMinimumSavings?: number;
	/** Skip tool results with fewer text tokens. Defaults to 50. */
	pruneMinimumResultTokens?: number;
	/** Only rewrite results whose following suffix fits this warm-cache budget. Defaults to 8,000 tokens. */
	pruneCacheWarmTokens?: number;
	/** Treat the prompt cache as cold when the latest message is at least this old. Defaults to 90 minutes. */
	pruneCacheIdleMs?: number;
	/** Use an explicit secondary model instead of the session model. */
	summaryModel?: Model;
	/** Merge this summary into the next compaction when no summary message is already present. */
	previousSummary?: string;
	/** Continue once after a successful compaction when a response does not end with a terminal text answer. */
	autoContinue?: boolean;
	/** Maximum forced compactions after a provider reports context overflow. Defaults to 1; set 0 to disable. */
	maxOverflowRetries?: number;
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

export interface CompactionTriggerOptions {
	/** Ignore the normal threshold, for example after a provider reports context overflow. */
	force?: boolean;
}

export type CompactionTransformFn = (
	messages: Message[],
	signal?: AbortSignal,
	trigger?: CompactionTriggerOptions,
) => Promise<Message[]>;

export interface CompactionTransformInfo {
	/** Whether the agent may resume once after compaction when a response is not terminal. */
	readonly autoContinue: boolean;
	/** Maximum forced compactions after the provider reports context overflow. */
	readonly maxOverflowRetries: number;
	/** Set by the most recent transform call when it actually reduced the working context. */
	compacted: boolean;
}

export function getCompactionTransformInfo(fn: unknown): CompactionTransformInfo | undefined {
	if (typeof fn !== 'function') return undefined;
	const info = (fn as unknown as Record<symbol, unknown>)[COMPACTION_TRANSFORM];
	return info && typeof info === 'object' ? info as CompactionTransformInfo : undefined;
}

export interface CacheReuseMetrics {
	promptTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Fraction of prompt tokens served from the provider cache, clamped to 0..1. */
	cacheReuseRatio: number;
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

export function cacheReuseFromUsage(provider: string, usage: Usage): CacheReuseMetrics {
	const promptTokens = promptTokensFromUsage(provider, usage);
	const cacheReadTokens = validUsageNumber(usage.cacheRead);
	const cacheWriteTokens = validUsageNumber(usage.cacheWrite);
	return {
		promptTokens,
		cacheReadTokens,
		cacheWriteTokens,
		cacheReuseRatio: promptTokens > 0 ? Math.min(1, cacheReadTokens / promptTokens) : 0,
	};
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
	let toolOutputs = 0;
	for (const message of context.messages) {
		if (message.role === 'toolResult') {
			toolOutputs += estimateMessageTokens(message, { ...options, excludeOpaqueReasoning: true });
			continue;
		}
		if (message.role === 'assistant' || typeof message.content === 'string') continue;
		for (const block of message.content) {
			if (block.type === 'image') attachments += IMAGE_TOKEN_ESTIMATE;
			if (block.type === 'file') attachments += estimateFileBlock(block, count);
		}
	}
	const history = estimateTotalTokens(context.messages, { ...options, excludeOpaqueReasoning: true }) - attachments - toolOutputs;
	const fixed = Math.max(instructions + role + tools + memory, options.nonMessageTokens ?? 0);
	const estimated = fixed + history + toolOutputs + attachments;
	const provider = latestProviderPromptTokens(context.messages);
	const budget = resolveCompactionBudget(options.contextWindow, options);
	return { instructions, role, tools, memory, history, toolOutputs, attachments, fixed, estimated, provider,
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
	return `Tool result (${message.toolName}${message.isError ? ', error' : ''}):\n${truncateToolResultForSummary(content)}`;
}

function safeSlice(text: string, end: number): string {
	if (end <= 0) return '';
	if (end >= text.length) return text;
	let safeEnd = end;
	const last = text.charCodeAt(safeEnd - 1);
	if (last >= 0xd800 && last <= 0xdbff) safeEnd--;
	return text.slice(0, safeEnd);
}

function truncateToolResultForSummary(text: string): string {
	if (text.length <= SUMMARY_TOOL_RESULT_MAX_CHARS) return text;
	const tail = `\n[... ${text.length - SUMMARY_TOOL_RESULT_MAX_CHARS} more characters truncated]`;
	const body = `${safeSlice(text, SUMMARY_TOOL_RESULT_MAX_CHARS)}${tail}`;
	const refs = artifactRefs(text)
		.filter((ref) => !body.includes(ref));
	return refs.length > 0 ? `${body}\n${refs.join('\n')}` : body;
}

function normalizeCompactionPath(input: string): string {
	return input.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function splitCompactionReadPath(input: string): { path: string; selector?: string } {
	const colon = input.lastIndexOf(':');
	if (colon <= 0) return { path: input };
	const suffix = input.slice(colon + 1);
	if (!READ_SELECTOR_RE.test(suffix)) return { path: input };
	let base = input.slice(0, colon);
	let selector = suffix;
	const inner = base.lastIndexOf(':');
	if (inner > 0) {
		const innerSuffix = base.slice(inner + 1);
		const innerAlternate = /^(?:raw|conflicts)$/i.test(innerSuffix);
		const outerAlternate = /^(?:raw|conflicts)$/i.test(suffix);
		const innerRange = innerSuffix.split(',').every((part) => READ_RANGE_PART_RE.test(part));
		const outerRange = suffix.split(',').every((part) => READ_RANGE_PART_RE.test(part));
		if ((innerAlternate && outerRange) || (innerRange && outerAlternate)) {
			selector = `${innerSuffix}:${suffix}`;
			base = base.slice(0, inner);
		}
	}
	return { path: base, selector };
}

function defaultReadSupersedeKey(toolName: string, args: Record<string, unknown>): string | undefined {
	if (toolName.toLowerCase() !== 'read') return undefined;
	const value = args.path;
	if (typeof value !== 'string' || value.length === 0 || value.includes('://')) return undefined;
	const split = splitCompactionReadPath(value);
	const base = normalizeCompactionPath(split.path);
	if (!base) return undefined;
	const offset = typeof args.offset === 'number' && Number.isFinite(args.offset)
		? Math.max(1, Math.floor(args.offset))
		: undefined;
	const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
		? Math.max(1, Math.floor(args.limit))
		: undefined;
	const selectors = [
		split.selector?.toLowerCase(),
		offset !== undefined || limit !== undefined
			? `${offset ?? 1}..${limit !== undefined ? (offset ?? 1) + limit - 1 : ''}`
			: undefined,
	].filter((part): part is string => Boolean(part));
	if (selectors.length === 0) return base;
	const selector = selectors.join(':');
	const alternate = selectors.some((part) => /(?:^|:)(?:raw|conflicts)(?:$|:)/i.test(part));
	return `${base}${alternate ? '\u0001' : '\u0000'}${selector}`;
}

function readKeyBase(key: string): string {
	const range = key.indexOf('\u0000');
	const alternate = key.indexOf('\u0001');
	if (range >= 0 && (alternate < 0 || range < alternate)) return key.slice(0, range);
	return alternate >= 0 ? key.slice(0, alternate) : key;
}

function defaultMutationKeys(toolName: string, args: Record<string, unknown>): readonly string[] | undefined {
	const name = toolName.toLowerCase();
	if (!MUTATION_TOOLS.has(name)) return undefined;
	const paths = new Set<string>();
	const add = (value: unknown) => {
		if (typeof value !== 'string' || !value.trim() || value.includes('://')) return;
		const cleaned = value.trim().replace(/^\*+\s*(?:(?:Add|Update|Delete|Move to)\s+)?(?:File:\s*)?/i, '');
		const normalized = normalizeCompactionPath(cleaned);
		if (normalized) paths.add(normalized);
	};
	for (const key of ['path', 'file_path', 'file', 'filename', 'target']) add(args[key]);
	if (Array.isArray(args.edits)) {
		for (const edit of args.edits) {
			if (!edit || typeof edit !== 'object') continue;
			const record = edit as Record<string, unknown>;
			add(record.path);
			add(record.file_path);
			add(record.file);
		}
	}
	if (name === 'apply_patch' || name === 'patch' || name === 'edit') {
		for (const key of ['patch', 'input', 'diff', 'text']) {
			const value = args[key];
			if (typeof value !== 'string') continue;
			for (const match of value.matchAll(new RegExp(APPLY_PATCH_HEADER_RE.source, 'gm'))) add(match[1]);
			for (const match of value.matchAll(new RegExp(UNIFIED_PATCH_HEADER_RE.source, 'gm'))) add(match[1]);
			for (const match of value.matchAll(new RegExp(HASHLINE_PATCH_HEADER_RE.source, 'gm'))) add(match[1]);
		}
	}
	return paths.size > 0 ? [...paths] : undefined;
}

function toolResultText(message: ToolResultMessage): string {
	return message.content
		.filter((block): block is Extract<ToolResultMessage['content'][number], { type: 'text' }> => block.type === 'text')
		.map((block) => block.text)
		.join('\n');
}

function readResultLooksComplete(message: ToolResultMessage): boolean {
	if (message.isError) return false;
	const details = message.details && typeof message.details === 'object'
		? message.details as Record<string, unknown>
		: undefined;
	if (details) {
		if (details.complete === false || details.truncated === true || details.summary === true) return false;
		const truncation = details.truncation;
		if (truncation && typeof truncation === 'object' && (truncation as Record<string, unknown>).truncated === true) return false;
	}
	const text = toolResultText(message);
	if (!text) return message.content.some((block) => block.type === 'image');
	if (/\|\s*directory\]/.test(text.slice(0, 512))) return false;
	return !/(?:\[Output truncated\b|lines elided; re-read required ranges|\[Output truncated after|first selected line exceeds)/i.test(text);
}

function artifactRefs(text: string): string[] {
	const refs = text.match(/artifact:\/\/[^\s"'<>\[\]{}()]+/g) ?? [];
	return [...new Set(refs.map((ref) => ref.replace(/[.,;:!?]+$/, '')).filter(Boolean))];
}

function withArtifactRefs(notice: string, source: string): string {
	const refs = artifactRefs(source);
	return refs.length > 0 ? `${notice}\n${refs.join('\n')}` : notice;
}

function readContentFingerprint(message: ToolResultMessage): string {
	const hash = createHash('sha256').update(toolResultText(message));
	const nonText = message.content.filter((block) => block.type !== 'text');
	if (nonText.length > 0) hash.update('\u0000').update(JSON.stringify(nonText));
	return hash.digest('hex');
}

function pathAffected(paths: ReadonlySet<string>, base: string): boolean {
	if (paths.has(base)) return true;
	for (const path of paths) {
		if (path.endsWith(`/${base}`) || base.endsWith(`/${path}`)) return true;
	}
	return false;
}

interface NewerReadState {
	success: boolean;
	complete: boolean;
	fingerprint: string;
	stale: boolean;
}

interface ReadRefreshPlan {
	messages: Message[];
	changed: number;
	saved: number;
}

function planReadRefresh(messages: readonly Message[], options: CompactionOptions): ReadRefreshPlan | undefined {
	if (options.dedupeReads === false) return undefined;
	const countTokens = options.countTokens ?? estimateTokens;
	const calls = new Map<string, ToolCall>();
	for (const message of messages) {
		if (message.role !== 'assistant') continue;
		for (const block of message.content) {
			if (block.type === 'toolCall') calls.set(block.id, block);
		}
	}
	const mutationsAt = new Map<number, string[]>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== 'toolResult' || message.isError) continue;
		const call = calls.get(message.toolCallId);
		if (!call) continue;
		const raw = options.mutationKeys
			? options.mutationKeys(call.name, call.arguments)
			: defaultMutationKeys(call.name, call.arguments);
		if (!raw?.length) continue;
		const paths = [...new Set(raw.map(normalizeCompactionPath).filter(Boolean))];
		if (paths.length > 0) mutationsAt.set(index, paths);
	}

	const supersedeKey = options.supersedeKey ?? defaultReadSupersedeKey;
	const supersedeComplete = options.supersedeComplete ?? readResultLooksComplete;
	const pinned = pinnedMessages(messages, options.pinned);
	const newer = new Map<string, NewerReadState>();
	const mutated = new Set<string>();
	const replacements = new Map<number, Message>();
	let changed = 0;
	let saved = 0;

	for (let index = messages.length - 1; index >= 0; index--) {
		for (const path of mutationsAt.get(index) ?? []) mutated.add(path);
		const message = messages[index]!;
		if (message.role !== 'toolResult' || message.isError) continue;
		const call = calls.get(message.toolCallId);
		if (!call) continue;
		const key = supersedeKey(call.name, call.arguments);
		if (!key) continue;
		const originalText = toolResultText(message);
		if (!originalText) continue;

		const base = readKeyBase(key);
		const separator = key.length > base.length ? key[base.length] : undefined;
		const same = newer.get(key);
		const parent = separator === '\u0000' ? newer.get(base) : undefined;
		const complete = supersedeComplete(message);
		const fingerprint = readContentFingerprint(message);
		const staleByMutation = pathAffected(mutated, base);
		const preserve = pinned.has(message) || isProtectedToolResult(message);
		if (!preserve) {
			let replacementText: string | undefined;
			let compactKind: string | undefined;

			if (same?.success && same.complete && !same.stale) {
				if (same.fingerprint === fingerprint) {
					replacementText = DUPLICATE_READ_NOTICE;
					compactKind = 'duplicate-read';
				} else {
					replacementText = SUPERSEDED_READ_NOTICE;
					compactKind = 'superseded-read';
				}
			} else if (staleByMutation || same?.stale) {
				replacementText = withArtifactRefs(STALE_READ_NOTICE, originalText);
				compactKind = 'stale-read';
			} else if (separator === '\u0000' && parent?.success && parent.complete && !parent.stale) {
				replacementText = SUPERSEDED_FULL_READ_NOTICE;
				compactKind = 'superseded-full-read';
			}

			if (replacementText) {
				const before = estimateMessageTokens(message, { countTokens, excludeOpaqueReasoning: true });
				const next: ToolResultMessage = {
					...message,
					content: [{ type: 'text', text: replacementText }],
					metadata: { ...message.metadata, compactKind },
				};
				const after = estimateMessageTokens(next, { countTokens, excludeOpaqueReasoning: true });
				if (after < before) {
					replacements.set(index, next);
					saved += before - after;
					changed++;
				}
			}
		}

		if (!same || (!same.complete && complete)) {
			newer.set(key, {
				success: true,
				complete,
				fingerprint,
				stale: staleByMutation,
			});
		}
	}

	if (changed === 0) return undefined;
	return {
		messages: messages.map((message, index) => replacements.get(index) ?? message),
		changed,
		saved,
	};
}

function escapeSummaryBoundaryTags(summary: string): string {
	return summary.replace(/<\s*\/?\s*(?:previous-summary|conversation)\s*>/gi, '[tag removed]');
}

export function isCompactionSummaryMessage(message: Message): boolean {
	if (message.role !== 'user') return false;
	if (message.metadata?.kind === 'compaction-summary') return true;
	return typeof message.content === 'string' && message.content.startsWith(COMPACTION_SUMMARY_PREFIX);
}

export function extractCompactionSummary(messages: readonly Message[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message || !isCompactionSummaryMessage(message) || typeof message.content !== 'string') continue;
		const summary = message.content.startsWith(COMPACTION_SUMMARY_PREFIX)
			? message.content.slice(COMPACTION_SUMMARY_PREFIX.length).trim()
			: message.content.trim();
		if (summary) return summary;
	}
	return undefined;
}

export function buildCompactionPrompt(messages: readonly Message[], previousSummary?: string): string {
	const summary = previousSummary?.trim();
	const previous = summary
		? `<previous-summary>\n${escapeSummaryBoundaryTags(summary)}\n</previous-summary>\n\n`
		: '';
	return SUMMARY_PROMPT + previous + messages.map(serializeMessage).join('\n\n');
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

function truncateTextToTokens(
	text: string,
	maxTokens: number,
	countTokens: TokenCounter,
): string {
	if (maxTokens <= 0) return '';
	if (countTokens(text) <= maxTokens) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (countTokens(text.slice(0, mid)) <= maxTokens) low = mid;
		else high = mid - 1;
	}
	return safeSlice(text, low);
}

function boundedSerializedText(
	text: string,
	maxTokens: number,
	countTokens: TokenCounter,
): string {
	if (maxTokens <= 0) return '';
	if (countTokens(text) <= maxTokens) return text;
	const refs = artifactRefs(text);
	const render = (marker: string, includeRefs: boolean): string | undefined => {
		const suffix = includeRefs && refs.length > 0 ? `${marker}\n${refs.join('\n')}` : marker;
		const suffixTokens = countTokens(suffix);
		if (suffixTokens >= maxTokens) return undefined;
		return truncateTextToTokens(text, maxTokens - suffixTokens, countTokens) + suffix;
	};
	return render('\n[... truncated to fit summary input ...]', true)
		?? render('\n[... truncated ...]', true)
		?? render('\n[... truncated ...]', false)
		?? '';
}

function buildBoundedCompactionPrompt(
	messages: readonly Message[],
	previousSummary: string | undefined,
	maxTokens: number,
	countTokens: TokenCounter,
): string {
	const summary = previousSummary?.trim();
	const escapedPrevious = summary ? escapeSummaryBoundaryTags(summary) : '';
	const initialPreviousHeader = escapedPrevious
		? `<previous-summary>\n${escapedPrevious}\n</previous-summary>\n\n`
		: '';
	let previous = escapedPrevious;
	if (escapedPrevious && countTokens(initialPreviousHeader) > Math.floor(maxTokens * 0.35)) {
		const wrapperTokens = countTokens('<previous-summary>\n\n</previous-summary>\n\n');
		const previousBudget = Math.max(1, Math.min(
			countTokens(escapedPrevious),
			Math.floor(maxTokens * 0.35) - wrapperTokens,
		));
		previous = boundedSerializedText(escapedPrevious, previousBudget, countTokens);
	}
	const boundedPrevious = previous
		? `<previous-summary>\n${previous}\n</previous-summary>\n\n`
		: '';
	const baseTokens = countTokens(SUMMARY_PROMPT) + countTokens(boundedPrevious) + SUMMARY_PROMPT_OVERHEAD_TOKENS;
	const messageOverhead = messages.length * SUMMARY_MESSAGE_OVERHEAD_TOKENS;
	const available = maxTokens - baseTokens - messageOverhead;
	if (available < messages.length) {
		throw new Error(`Compaction summary input cannot fit ${messages.length} messages within ${maxTokens} tokens`);
	}

	const serialized = messages.map(serializeMessage);
	const needs = serialized.map(countTokens);
	const totalSerialized = needs.reduce((sum, tokens) => sum + tokens, 0);
	let allocations: number[];
	if (totalSerialized <= available) {
		allocations = [...needs];
	} else {
		allocations = new Array<number>(serialized.length).fill(0);
		let remaining = available;
		let open = needs.map((_, index) => index).filter((index) => needs[index]! > 0);
		while (remaining > 0 && open.length > 0) {
			const share = Math.max(1, Math.floor(remaining / open.length));
			let progressed = false;
			for (const index of open) {
				const grant = Math.min(needs[index]! - allocations[index]!, share);
				if (grant <= 0) continue;
				allocations[index] = allocations[index]! + grant;
				remaining -= grant;
				progressed = true;
			}
			open = open.filter((index) => allocations[index]! < needs[index]!);
			if (!progressed) break;
		}
	}

	const render = () => SUMMARY_PROMPT + boundedPrevious + serialized
		.map((text, index) => boundedSerializedText(text, allocations[index]!, countTokens))
		.join('\n\n');
	let prompt = render();
	for (let attempt = 0; attempt < 4 && countTokens(prompt) > maxTokens; attempt++) {
		let excess = countTokens(prompt) - maxTokens;
		const order = allocations
			.map((tokens, index) => ({ index, tokens }))
			.sort((left, right) => right.tokens - left.tokens);
		for (const entry of order) {
			if (excess <= 0) break;
			const reducible = allocations[entry.index]!;
			const reduction = Math.min(reducible, excess);
			allocations[entry.index] = allocations[entry.index]! - reduction;
			excess -= reduction;
		}
		prompt = render();
	}
	if (countTokens(prompt) > maxTokens) {
		throw new Error(`Compaction summary input exceeds the ${maxTokens}-token budget`);
	}
	return prompt;
}

function replacePrefix(messages: readonly Message[], cut: number, summary: string, keep: Set<Message>, options: CompactionOptions): Message[] {
	const text = summary.trim();
	if (!text || cut <= 0 || cut >= messages.length || keep.size === cut) return [...messages];
	const compacted: Message[] = [
		{
			role: 'user',
			content: COMPACTION_SUMMARY_PREFIX + text,
			timestamp: Date.now(),
			metadata: { compactedMessageCount: cut - keep.size, kind: 'compaction-summary' },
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

type TokenCounter = (text: string) => number;

function nonNegativeOption(value: number | undefined, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}

function toolResultTextTokens(message: ToolResultMessage, countTokens: TokenCounter): number {
	let tokens = 0;
	for (const block of message.content) {
		if (block.type === 'text') tokens += countTokens(block.text);
	}
	return tokens;
}

function isProtectedToolResult(message: ToolResultMessage): boolean {
	if (message.isError) return true;
	const toolName = message.toolName.toLowerCase();
	if (toolName === 'skill' || toolName === 'skills' || toolName === 'find_skills') return true;
	if (toolName !== 'read') return false;
	for (const block of message.content) {
		if (block.type === 'text' && /^(?:\[[^\]]*?)?skills?:\/\//im.test(block.text.slice(0, 1024))) {
			return true;
		}
	}
	return false;
}

function pruneToolResult(
	message: ToolResultMessage,
	countTokens: TokenCounter,
	minimumResultTokens: number,
	previewChars = PRUNE_PREVIEW_CHARS,
	marker = '[Earlier tool output abbreviated]',
): { message: ToolResultMessage; saved: number } | undefined {
	if (isProtectedToolResult(message)) return undefined;
	if (toolResultTextTokens(message, countTokens) < minimumResultTokens) return undefined;

	let changed = false;
	const content = message.content.map(block => {
		if (block.type !== 'text') return block;
		const currentTokens = countTokens(block.text);
		if (currentTokens <= 0) return block;
		const refs = artifactRefs(block.text);
		const preview = previewChars > 0 ? safeSlice(block.text, previewChars) : '';
		const text = [preview, marker, ...refs].filter(Boolean).join('\n');
		const nextTokens = countTokens(text);
		if (nextTokens >= currentTokens || text.length >= block.text.length) return block;
		changed = true;
		return { ...block, text };
	});
	if (!changed) return undefined;

	const next: ToolResultMessage = { ...message, content };
	const saved =
		estimateMessageTokens(message, { countTokens, excludeOpaqueReasoning: true }) -
		estimateMessageTokens(next, { countTokens, excludeOpaqueReasoning: true });
	return saved > 0 ? { message: next, saved } : undefined;
}

function pruneMessagesForSummary(messages: readonly Message[], options: CompactionOptions): Message[] {
	if (options.pruneToolOutputs === false) return [...messages];
	const countTokens = options.countTokens ?? estimateTokens;
	const minimumResultTokens = nonNegativeOption(
		options.pruneMinimumResultTokens,
		DEFAULT_PRUNE_MIN_RESULT_TOKENS,
	);
	return messages.map(message => {
		if (message.role !== 'toolResult') return message;
		return pruneToolResult(message, countTokens, minimumResultTokens)?.message ?? message;
	});
}

function latestMessageTimestamp(messages: readonly Message[]): number | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const timestamp = messages[index]?.timestamp;
		if (typeof timestamp === 'number' && Number.isFinite(timestamp)) return timestamp;
	}
	return undefined;
}

interface CacheAwarePrunePlan {
	messages: Message[];
	saved: number;
	prunedCount: number;
}

function planCacheAwarePrune(
	messages: readonly Message[],
	cut: number,
	keep: ReadonlySet<Message>,
	options: CompactionOptions,
	room: number,
): CacheAwarePrunePlan | undefined {
	const countTokens = options.countTokens ?? estimateTokens;
	const protectTokens = nonNegativeOption(
		options.pruneProtectTokens,
		Math.min(DEFAULT_PRUNE_PROTECT_TOKENS, Math.max(0, Math.floor(room * 0.5))),
	);
	const minimumSavings = nonNegativeOption(
		options.pruneMinimumSavings,
		Math.min(DEFAULT_PRUNE_MIN_SAVINGS, Math.max(0, Math.floor(room * 0.125))),
	);
	const minimumResultTokens = nonNegativeOption(
		options.pruneMinimumResultTokens,
		DEFAULT_PRUNE_MIN_RESULT_TOKENS,
	);
	const cacheWarmTokens = nonNegativeOption(
		options.pruneCacheWarmTokens,
		DEFAULT_PRUNE_CACHE_WARM_TOKENS,
	);
	const cacheIdleMs = nonNegativeOption(
		options.pruneCacheIdleMs,
		DEFAULT_PRUNE_CACHE_IDLE_MS,
	);
	const lastTimestamp = latestMessageTimestamp(messages);
	const cacheCold =
		lastTimestamp !== undefined && Date.now() - lastTimestamp >= cacheIdleMs;

	const suffixTokens = new Array<number>(messages.length + 1).fill(0);
	for (let index = messages.length - 1; index >= 0; index--) {
		suffixTokens[index] =
			suffixTokens[index + 1]! +
			estimateMessageTokens(messages[index]!, { countTokens });
	}

	const replacements = new Map<number, Message>();
	let accumulatedToolTokens = 0;
	let saved = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== 'toolResult') continue;
		const messageTokens = estimateMessageTokens(message, { countTokens });
		const cacheSafe = cacheCold || suffixTokens[index + 1]! <= cacheWarmTokens;
		if (
			index < cut &&
			!keep.has(message) &&
			accumulatedToolTokens >= protectTokens &&
			cacheSafe
		) {
			const pruned = pruneToolResult(message, countTokens, minimumResultTokens);
			if (pruned) {
				replacements.set(index, pruned.message);
				saved += pruned.saved;
			}
		}
		accumulatedToolTokens += messageTokens;
	}

	if (replacements.size === 0 || saved < minimumSavings) return undefined;
	return {
		messages: messages.map((message, index) => replacements.get(index) ?? message),
		saved,
		prunedCount: replacements.size,
	};
}

function planEmergencyPrune(
	messages: readonly Message[],
	fromIndex: number,
	pinned: ReadonlySet<Message>,
	room: number,
	fitWholeContext: boolean,
	options: CompactionOptions,
): Message[] | undefined {
	const countTokens = options.countTokens ?? estimateTokens;
	const estimate = (items: readonly Message[]) =>
		estimateTotalTokens(items, { ...options, excludeOpaqueReasoning: true });
	const relevant = fitWholeContext
		? messages
		: messages.filter((message, index) => index >= fromIndex || pinned.has(message));
	const initial = estimate(relevant);
	if (fitWholeContext ? initial <= room : initial < room) return [...messages];

	const candidates: Array<{ index: number; message: ToolResultMessage }> = [];
	for (let index = Math.max(0, fromIndex); index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== 'toolResult' || pinned.has(message) || isProtectedToolResult(message)) continue;
		candidates.push({ index, message });
	}
	if (candidates.length === 0) return undefined;

	for (const previewChars of EMERGENCY_PRUNE_PREVIEWS) {
		const pruned = candidates.flatMap(({ index, message }) => {
			const next = pruneToolResult(message, countTokens, 0, previewChars, EMERGENCY_PRUNE_MARKER);
			return next ? [{ index, message: next.message, saved: next.saved }] : [];
		});
		pruned.sort((left, right) => right.saved - left.saved);
		const replacements = new Map<number, Message>();
		let saved = 0;
		for (const candidate of pruned) {
			replacements.set(candidate.index, candidate.message);
			saved += candidate.saved;
			const remaining = initial - saved;
			if (fitWholeContext ? remaining <= room : remaining < room) {
				return messages.map((message, index) => replacements.get(index) ?? message);
			}
		}
	}
	return undefined;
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

function resolveOverflowRetries(value: number | undefined): number {
	if (value === undefined) return DEFAULT_MAX_OVERFLOW_RETRIES;
	if (!Number.isFinite(value)) return DEFAULT_MAX_OVERFLOW_RETRIES;
	return Math.max(0, Math.min(MAX_OVERFLOW_RETRIES, Math.floor(value)));
}

export function createTransformContextFn(
	getModel: () => CompactionModelInfo | null,
	getApiKey: KeyResolver,
	options: CompactionOptions = {},
	callbacks: CompactionCallbacks = {},
): CompactionTransformFn {
	let cached: { source: Message[]; messages: Message[]; summary?: string } | undefined;
	let checkpoint = options.checkpoint;
	const transformInfo: CompactionTransformInfo = {
		autoContinue: options.autoContinue !== false,
		maxOverflowRetries: resolveOverflowRetries(options.maxOverflowRetries),
		compacted: false,
	};
	const transform = async (
		messages: Message[],
		signal?: AbortSignal,
		trigger?: CompactionTriggerOptions,
	): Promise<Message[]> => {
		transformInfo.compacted = false;
		let active = messages;
		try {
			if (checkpoint) {
				const { sourceLength, sourceHash } = checkpoint;
				const source = messages.slice(0, sourceLength);
				// A checkpoint can predate a stricter pin policy. Never restore it over newly pinned data.
				if (sourceLength > 0 && source.length === sourceLength && fingerprint(source) === sourceHash &&
					retainsPins(source, checkpoint.messages, options.pinned)) {
					cached = {
						source,
						messages: [...checkpoint.messages],
						summary: checkpoint.summary ?? extractCompactionSummary(checkpoint.messages),
					};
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
			const countTokens = options.countTokens ?? estimateTokens;
			const estimate = (items: readonly Message[]) => estimateTotalTokens(items, { ...options, excludeOpaqueReasoning: true });
			const original = estimate(active);
			const force = trigger?.force === true;
			if (!force && Math.max(original, latestProviderPromptTokens(newMessages) - fixed) <= room) return active;
			let working = active;
			let reduced: Message[] | undefined;
			let summaryForCheckpoint: string | undefined;
			const refreshed = planReadRefresh(working, options);
			if (refreshed) working = refreshed.messages;
			const refreshedSize = estimate(working);
			if (refreshedSize < original && refreshedSize <= room) {
				reduced = working;
			}
			const keepRecentTokens = Math.min(budget.keepRecentTokens, Math.max(1, Math.floor(room * 0.7)));
			let cut = reduced ? 0 : findCompactionCutPoint(working, keepRecentTokens, options);
			const pinned = pinnedMessages(working, options.pinned);
			const availableAt = (items: readonly Message[], index: number) =>
				room - estimate(items.filter((message, i) => i >= index || pinned.has(message)));
			let available = reduced ? room - estimate(working) : availableAt(working, cut);
			if (!reduced) {
				// A single large result can exceed the recent-history target. Retry once
				// with only the final group and pinned facts protected from summarization.
				if (available <= 0 && working.length > 1) {
					cut = safeTailStart(working, working.length - 1);
					available = availableAt(working, cut);
				}
				if (available <= 0 && options.pruneToolOutputs !== false) {
					const summaryReserve = Math.min(
						budget.summaryMaxTokens,
						Math.max(64, Math.floor(room * 0.2)),
					);
					const targetRoom = cut <= 0 ? room : Math.max(1, room - summaryReserve);
					const rescued = planEmergencyPrune(working, cut, pinned, targetRoom, cut <= 0, options);
					if (rescued) {
						working = rescued;
						available = availableAt(working, cut);
					}
				}
			}
			if (!reduced && cut <= 0) {
				const size = estimate(working);
				if (size <= room && size < original) reduced = working;
				else throw new Error('Latest message exceeds available context after reserving fixed inputs and reply space');
			} else if (!reduced) {
				if (available <= 0) throw new Error('Pinned messages and recent history exceed compaction threshold');
				if (cut >= working.length) throw new Error('No messages available for compaction');
				const prefix = working.slice(0, cut);
				const keep = new Set(prefix.filter(message => pinned.has(message)));
				const earlier = prefix.filter(message => !keep.has(message));
				const summaryMessages = earlier.filter(message => !isCompactionSummaryMessage(message));
				if (!summaryMessages.length) throw new Error('No unpinned messages available for compaction');
				const prunePlan = options.pruneToolOutputs === false
					? undefined
					: planCacheAwarePrune(working, cut, keep, options, room);
				if (prunePlan) {
					const size = estimate(prunePlan.messages);
					if (size <= room && size < original) reduced = prunePlan.messages;
				}
				if (!reduced) {
					const model = options.summaryModel ?? info.sessionModel ?? {
						id: info.model, name: info.model, provider: info.provider, api: info.api ?? info.provider,
						headers: info.headers, baseUrl: info.baseUrl,
					};
					const previousSummary = extractCompactionSummary(working) ?? cached?.summary ?? options.previousSummary;
					const summaryWindow = model.contextWindow ?? budget.contextWindow;
					const summaryMaxTokens = Math.max(1, Math.min(
						budget.summaryMaxTokens,
						available,
						Math.floor(summaryWindow * 0.25),
					));
					const summaryInputLimit = Math.max(
						256,
						summaryWindow - summaryMaxTokens - Math.min(2_048, Math.floor(summaryWindow * 0.1)),
					);
					const summarySource = pruneMessagesForSummary(summaryMessages, options);
					const request: SummaryRequest = {
						messages: summaryMessages, signal, maxTokens: summaryMaxTokens,
						prompt: options.summarize
							? buildCompactionPrompt(summarySource, previousSummary)
							: buildBoundedCompactionPrompt(summarySource, previousSummary, summaryInputLimit, countTokens),
					};
					const summary = await generateSummary(request, model, getApiKey, options);
					if (signal?.aborted) return active;
					if (countTokens(summary) > request.maxTokens) throw new Error('Summary exceeded its output budget');
					reduced = replacePrefix(working, cut, summary, keep, options);
					const size = estimate(reduced);
					if (size >= original) throw new Error('Summary did not reduce the working context');
					if (size > room) throw new Error('Summary and retained history exceed compaction threshold');
					summaryForCheckpoint = summary.trim();
				}
			}
			if (!reduced || estimate(reduced) >= original) return active;
			const retainedSummary = summaryForCheckpoint ?? extractCompactionSummary(reduced) ?? cached?.summary;
			cached = { source: [...messages], messages: reduced, summary: retainedSummary };
			active = reduced;
			transformInfo.compacted = true;
			// Persistence is best-effort. Keep the reduced working copy on storage failures.
			const onCompacted = callbacks.onCompacted ?? options.onCompacted;
			try { await onCompacted?.(reduced); }
			catch (error) { options.onError?.(error); }
			if (options.onCheckpoint) {
				await options.onCheckpoint({
					sourceHash: fingerprint(messages),
					sourceLength: messages.length,
					messages: reduced,
					...(retainedSummary ? { summary: retainedSummary } : {}),
				});
			}
			return reduced;
		} catch (error) {
			if (error instanceof BudgetExceededError) throw error;
			options.onError?.(error);
			return active;
		}
	};
	Object.defineProperty(transform, COMPACTION_TRANSFORM, {
		value: transformInfo,
		enumerable: false,
		configurable: false,
	});
	return transform as CompactionTransformFn;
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
