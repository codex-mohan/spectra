import {
	cacheReuseFromUsage,
	createAgentCompaction,
	getCompactionTransformInfo,
	inspectContextBudget,
	type CompactionOptions,
	type CompactionTransformFn,
	type CompactionTransformInfo,
} from './compaction.js';
import { createHash } from 'node:crypto';
import { AgentMemory, memoryByteBudget } from './memory.js';
import { BudgetExceededError, RunBudget, canRetryRequest, type RunLimits } from './limits.js';
import type {
	Model,
	StreamOptions,
	Context,
	Message,
	AssistantMessage,
	ToolCall,
	ToolResultMessage,
	ProviderErrorDetails,
	TextContent,
} from '@mohanscodex/spectra-ai';
import { normalizeProviderError, resolveModel, stream, EventStream } from '@mohanscodex/spectra-ai';
import type { Usage, UsageCost } from '@mohanscodex/spectra-ai';
import type { ZodType } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { RepetitionDetector, type RepetitionDetection } from './repetition.js';
import { buildResponseFormat } from './strict-schema.js';
import type {
	AgentTool,
	ToolResult,
	ToolUpdateCallback,
	ToolExecutionMode,
	BeforeToolCallContext,
	AfterToolCallContext,
	AgentEvent,
	AgentEventListener,
	AgentConfig,
	AgentRuntimeConfig,
	BeforeModelCallContext,
	RetryContext,
	RetryDecision,
	AgentQueueMode,
	ContextMessage,
	AgentGenerateResult,
	AgentGenerateOptions,
	AgentRunOptions,
	AgentStructuredResult,
} from './types.js';

type EmitFn = (event: AgentEvent) => void | Promise<void>;

function providerFailureFrom(message: AssistantMessage): ProviderErrorDetails | undefined {
	const error = message.metadata?.error;
	if (!error || typeof error !== 'object') return undefined;
	const details = error as Partial<ProviderErrorDetails>;
	return typeof details.message === 'string' && typeof details.kind === 'string' && typeof details.retryable === 'boolean'
		? details as ProviderErrorDetails
		: undefined;
}

function isContextOverflowError(error: unknown): boolean {
	return normalizeProviderError(error).kind === 'context_overflow';
}

function isContextOverflowMessage(message: AssistantMessage): boolean {
	if (message.stopReason !== 'error') return false;
	const details = providerFailureFrom(message);
	if (details?.kind === 'context_overflow') return true;
	return typeof message.errorMessage === 'string' && isContextOverflowError(new Error(message.errorMessage));
}

function isTerminalAssistantAnswer(message: AssistantMessage): boolean {
	if (message.stopReason !== 'stop') return false;
	return message.content.some((block) => block.type === 'text' && block.text.trim().length > 0);
}
type ResolvedProvenanceConfig = {
	enabled: boolean;
	audit: boolean;
	messageProvenance: boolean;
	includeArgs: 'none' | 'hash' | 'redacted' | 'full';
	includeContextDiff: boolean;
};

const DEFAULT_PROVENANCE_CONFIG: ResolvedProvenanceConfig = {
	enabled: true,
	audit: true,
	messageProvenance: true,
	includeArgs: 'hash',
	includeContextDiff: false,
};

function resolveProvenanceConfig(config: AgentConfig['provenance']): ResolvedProvenanceConfig {
	if (config === false) {
		return { ...DEFAULT_PROVENANCE_CONFIG, enabled: false, audit: false, messageProvenance: false };
	}
	if (config === true || config === undefined) return { ...DEFAULT_PROVENANCE_CONFIG };
	return {
		...DEFAULT_PROVENANCE_CONFIG,
		...config,
		audit: config.enabled === false ? false : (config.audit ?? DEFAULT_PROVENANCE_CONFIG.audit),
		messageProvenance:
			config.enabled === false ? false : (config.messageProvenance ?? DEFAULT_PROVENANCE_CONFIG.messageProvenance),
	};
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
		.join(',')}}`;
}

function hashValue(value: unknown): string {
	const text = stableStringify(value);
	let hash = 2166136261;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}


class PendingMessageQueue {
	private messages: Message[] = [];
	constructor(public mode: AgentQueueMode) {}

	enqueue(message: Message): void {
		this.messages.push(message);
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	drain(): Message[] {
		if (this.mode === 'all') {
			const drained = this.messages.slice();
			this.messages = [];
			return drained;
		}
		const first = this.messages[0];
		if (!first) return [];
		this.messages = this.messages.slice(1);
		return [first];
	}

	clear(): void {
		this.messages = [];
	}
}

interface PreparedToolCall {
	toolCall: ToolCall;
	tool: AgentTool | null;
	args: Record<string, unknown>;
	blocked: boolean;
	blockReason?: string;
	blockedBy?: string;
	argsTransformed?: boolean;
}

class AgentEventStream extends EventStream<AgentEvent, Message[]> {
	constructor() {
		super(
			(event) => event.type === 'agent_end',
			(event) => {
				if (event.type === 'agent_end') {
					return event.messages;
				}
				return [];
			},
		);
	}
}

function aggregateUsage(messages: readonly Message[]): Usage {
	const totals: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	const cost: UsageCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let hasCost = false;
	let inputUncached: number | undefined;
	for (const message of messages) {
		if (message.role !== 'assistant') continue;
		totals.input += message.usage.input;
		totals.output += message.usage.output;
		totals.cacheRead += message.usage.cacheRead;
		totals.cacheWrite += message.usage.cacheWrite;
		totals.totalTokens += message.usage.totalTokens;
		if (message.usage.inputUncached !== undefined) inputUncached = (inputUncached ?? 0) + message.usage.inputUncached;
		if (message.usage.cost) {
			hasCost = true;
			cost.input += message.usage.cost.input;
			cost.output += message.usage.cost.output;
			cost.cacheRead += message.usage.cost.cacheRead;
			cost.cacheWrite += message.usage.cost.cacheWrite;
			cost.total += message.usage.cost.total;
		}
	}
	if (inputUncached !== undefined) totals.inputUncached = inputUncached;
	if (hasCost) totals.cost = cost;
	return totals;
}

function structuredOutputInstruction(schema: ZodType): string {
	const jsonSchema = zodToJsonSchema(schema, { target: 'openApi3' });
	return [
		'Respond with ONLY a JSON value that conforms to this JSON Schema.',
		'Do not wrap it in markdown fences and do not add prose.',
		'',
		JSON.stringify(jsonSchema),
	].join('\n');
}

function extractJsonText(text: string): string {
	const trimmed = text.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced?.[1]?.trim() ?? trimmed;
	try {
		JSON.parse(candidate);
		return candidate;
	} catch {
		// Fall through to bracket extraction.
	}
	for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
		const start = candidate.indexOf(open);
		const end = candidate.lastIndexOf(close);
		if (start < 0 || end <= start) continue;
		const slice = candidate.slice(start, end + 1);
		try {
			JSON.parse(slice);
			return slice;
		} catch {
			// Try the other bracket pair.
		}
	}
	return candidate;
}

export function parseStructuredOutput<T>(text: string, schema: ZodType<T>): T {
	const candidate = extractJsonText(text);
	let value: unknown;
	try {
		value = JSON.parse(candidate);
	} catch {
		const preview = candidate.length > 400 ? `${candidate.slice(0, 400)}…` : candidate;
		throw new Error(`Structured output is not valid JSON: ${preview}`);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`Structured output validation failed: ${parsed.error.message}`);
	}
	return parsed.data;
}

function formatOutputBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${Math.round(bytes / 1024)} KiB`;
}

function truncateUtf8Head(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return '';
	const buffer = Buffer.from(text, 'utf8');
	if (buffer.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString('utf8');
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return '';
	const buffer = Buffer.from(text, 'utf8');
	if (buffer.length <= maxBytes) return text;
	let start = buffer.length - maxBytes;
	while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
	return buffer.subarray(start).toString('utf8');
}

function outputTextDigest(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

function truncationMarker(bytes: number, maxBytes: number, artifactId?: string): string | undefined {
	const full = artifactId
		? `\n\n...[Output truncated: ${formatOutputBytes(bytes)} total; full output at artifact://${artifactId}]...\n\n`
		: `\n\n...[Output truncated: ${formatOutputBytes(bytes)} total; narrow the request to inspect more.]...\n\n`;
	if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
	const short = artifactId ? `\n...[artifact://${artifactId}]...\n` : '\n...[truncated]...\n';
	if (Buffer.byteLength(short, 'utf8') <= maxBytes) return short;
	return undefined;
}

function capToolOutput(result: ToolResult, truncateBytes: number | undefined): ToolResult {
	if (truncateBytes === undefined || truncateBytes <= 0) return result;
	const detailsRecord = result.details && typeof result.details === 'object'
		? result.details as Record<string, unknown>
		: undefined;
	const outputGuard = detailsRecord?.outputGuard && typeof detailsRecord.outputGuard === 'object'
		? detailsRecord.outputGuard as Record<string, unknown>
		: undefined;
	const candidateArtifactId = typeof outputGuard?.artifactId === 'string' && outputGuard.artifactId.length > 0
		? outputGuard.artifactId
		: undefined;
	const text = result.content
		.filter((block): block is Extract<ToolResult['content'][number], { type: 'text' }> => block.type === 'text')
		.map(block => block.text)
		.join('\n');
	const currentDigest = outputTextDigest(text);
	const guardMatches = typeof outputGuard?.inlineDigest === 'string' &&
		outputGuard.inlineDigest === currentDigest;
	const artifactId = candidateArtifactId && guardMatches
		? candidateArtifactId
		: undefined;
	const bytes = Buffer.byteLength(text, 'utf8');
	if (bytes <= truncateBytes) return result;
	const reportedBytes = guardMatches && typeof outputGuard?.bytes === 'number' && Number.isFinite(outputGuard.bytes)
		? Math.max(outputGuard.bytes, bytes)
		: bytes;
	const marker = truncationMarker(reportedBytes, truncateBytes, artifactId);
	const preservedDetails = detailsRecord ? { ...detailsRecord } : undefined;
	if (preservedDetails && !guardMatches) delete preservedDetails.outputGuard;
	const outputBloat = {
		bytes: reportedBytes,
		truncated: true,
		truncateBytes,
		...(artifactId ? { artifactId } : {}),
	};
	const details = preservedDetails
		? { ...preservedDetails, outputBloat }
		: { outputBloat };
	if (marker === undefined) {
		const content: ToolResult['content'] = [];
		let inserted = false;
		for (const block of result.content) {
			if (block.type !== 'text') {
				content.push(block);
			} else if (!inserted) {
				content.push({ type: 'text', text: truncateUtf8Head(text, truncateBytes) });
				inserted = true;
			}
		}
		if (!inserted) content.push({ type: 'text', text: truncateUtf8Head(text, truncateBytes) });
		return {
			...result,
			content,
			details,
		};
	}
	const markerBytes = Buffer.byteLength(marker, 'utf8');
	const previewBytes = Math.max(0, truncateBytes - markerBytes);
	const headBytes = Math.floor(previewBytes / 2);
	const tailBytes = previewBytes - headBytes;
	const replacement = truncateUtf8Head(text, headBytes) + marker + truncateUtf8Tail(text, tailBytes);
	const content: ToolResult['content'] = [];
	let inserted = false;
	for (const block of result.content) {
		if (block.type !== 'text') {
			content.push(block);
		} else if (!inserted) {
			content.push({ type: 'text', text: replacement });
			inserted = true;
		}
	}
	if (!inserted) content.push({ type: 'text', text: replacement });
	return {
		...result,
		content,
		details,
	};
}

function withoutOutputMetadata(details: unknown): unknown {
	if (!details || typeof details !== 'object' || Array.isArray(details)) return details;
	const { outputGuard: _outputGuard, outputBloat: _outputBloat, ...rest } = details as Record<string, unknown>;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

export class Agent {
	private tools = new Map<string, AgentTool>();
	private listeners: AgentEventListener[] = [];
	private abortController: AbortController | null = null;
	private sessionId?: string;
	private _isStreaming = false;
	private _streamingMessage?: AssistantMessage;
	private _pendingToolCalls = new Set<string>();
	private _errorMessage?: string;
	private _messages: Message[] = [];

	private model: Model;
	private systemPrompt?: string;
	private maxTurns?: number;
	private toolExecution: ToolExecutionMode;
	private beforeToolCallHook?: AgentConfig['beforeToolCall'];
	private afterToolCallHook?: AgentConfig['afterToolCall'];
	private readonly contextOptions?: AgentConfig['context'];
	readonly memory?: AgentMemory;
	private compact?: CompactionTransformFn;
	private transformContextFn?: AgentConfig['transformContext'];
	private beforeModelCallHook?: AgentConfig['beforeModelCall'];
	private getApiKeyFn?: AgentConfig['getApiKey'];
	private _contextMessages?: readonly ContextMessage[];
	private streamOptions?: StreamOptions;
	private steeringQueue: PendingMessageQueue;
	private followUpQueue: PendingMessageQueue;
	private convertToLlmFn?: (messages: Message[]) => Message[] | Promise<Message[]>;
	private maxRetryDelayMs: number;
	private retryCount = 0;
	private pauseRequested = false;
	private provenanceConfig: ResolvedProvenanceConfig;
	private onRetryHook?: (context: RetryContext) => RetryDecision | void;
	private repetitionDetector?: RepetitionDetector;
	private repetitionWarnOnly = false;
	private outputWarnBytes?: number;
	private outputTruncateBytes?: number;
	private _runMaxTurns?: number;
	private _runContextMessages?: readonly ContextMessage[];
	private _runStreamOptions?: StreamOptions;
	private budgetConfig?: RunBudget | RunLimits;
	private _runBudget?: RunBudget;
	private _budgetError?: BudgetExceededError;

	constructor(config: AgentConfig) {
		this.model = resolveModel(config.model, { validateProvider: false });
		this.systemPrompt = config.systemPrompt ?? config.instructions;
		this.maxTurns = config.maxTurns;
		this.toolExecution = config.toolExecution ?? 'parallel';
		this.beforeToolCallHook = config.beforeToolCall;
		this.afterToolCallHook = config.afterToolCall;
		this.contextOptions = config.context;
		if (config.memory) this.memory = new AgentMemory(config.memory === true ? {} : config.memory);
		this.transformContextFn = config.transformContext;
		this.beforeModelCallHook = config.beforeModelCall;
		this.getApiKeyFn = config.getApiKey;
		this.streamOptions = config.streamOptions;
		this.steeringQueue = new PendingMessageQueue(config.steeringMode ?? 'one-at-a-time');
		this.followUpQueue = new PendingMessageQueue(config.followUpMode ?? 'one-at-a-time');
		this.convertToLlmFn = config.convertToLlm;
		this.maxRetryDelayMs = config.maxRetryDelayMs ?? 30000;
		this.provenanceConfig = resolveProvenanceConfig(config.provenance);
		this.onRetryHook = config.onRetry;
		this.applySafetyConfig(config.safety);
		this.sessionId = config.sessionId;
		this.replaceRuntimeConfig(config);
	}

	get messages(): Message[] {
		return [...this._messages];
	}

	restoreHistory(messages: Message[]): void {
		this.compact = undefined;
		this._messages = [...messages];
	}
	get isStreaming(): boolean {
		return this._isStreaming;
	}
	get streamingMessage(): AssistantMessage | undefined {
		return this._streamingMessage;
	}
	get pendingToolCalls(): ReadonlySet<string> {
		return this._pendingToolCalls;
	}
	get errorMessage(): string | undefined {
		return this._errorMessage;
	}
	get signal(): AbortSignal | undefined {
		return this.abortController?.signal;
	}

	registerTool(tool: AgentTool): void {
		this.tools.set(tool.name, tool);
	}

	configure(config: AgentRuntimeConfig): void {
		if (this._isStreaming) {
			throw new Error('Cannot configure an agent while it is processing a prompt');
		}
		this.replaceRuntimeConfig(config);
		this.compact = undefined;
	}

	subscribe(listener: AgentEventListener): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((l) => l !== listener);
		};
	}

	steer(message: string | Message): void {
		const msg =
			typeof message === 'string' ? { role: 'user' as const, content: message, timestamp: Date.now() } : message;
		this.steeringQueue.enqueue(msg);
	}

	/** Append to canonical history without starting a run (late diagnostics, reminders). */
	appendMessage(input: string | Message): void {
		for (const message of this.normalizeInput(input)) this._messages.push(message);
	}

	followUp(message: string | Message): void {
		const msg =
			typeof message === 'string' ? { role: 'user' as const, content: message, timestamp: Date.now() } : message;
		this.followUpQueue.enqueue(msg);
	}

	abort(): void {
		this.abortController?.abort();
	}

	/** Ask the loop to stop at the next turn boundary (after the active tool finishes). */
	requestPause(): void {
		this.pauseRequested = true;
	}

	reset(): void {
		this.compact = undefined;
		this._messages = [];
		this._isStreaming = false;
		this._streamingMessage = undefined;
		this._pendingToolCalls = new Set();
		this._errorMessage = undefined;
		this._runMaxTurns = undefined;
		this._runContextMessages = undefined;
		this._runStreamOptions = undefined;
		this._runBudget = undefined;
		this._budgetError = undefined;
		this.steeringQueue.clear();
		this.followUpQueue.clear();
	}

	private resolveRunBudget(override?: RunBudget): RunBudget | undefined {
		if (override) return override;
		if (!this.budgetConfig) return undefined;
		return this.budgetConfig instanceof RunBudget ? this.budgetConfig : new RunBudget(this.budgetConfig);
	}

	private throwIfBudgetStopped(): void {
		if (this._budgetError) throw this._budgetError;
	}

	async *run(
		input: string | Message | Message[],
		options?: AgentRunOptions,
	): AsyncGenerator<AgentEvent> {
		const agentStream = new AgentEventStream();
		const emit: EmitFn = async (event) => {
			agentStream.push(event);
			for (const listener of this.listeners) {
				try {
					await listener(event, this.abortController?.signal);
				} catch {
					// Isolate listener errors so one failing subscriber doesn't break others
				}
			}
			if (event.type === 'agent_end') {
				agentStream.end(event.messages);
			}
		};

		const userMessages = this.normalizeInput(input);
		if (this._isStreaming) throw new Error('Agent is already processing a prompt');

		this.abortController = new AbortController();
		this.pauseRequested = false;

		const controller = this.abortController;
		const cancel = () => controller.abort();
		if (options?.signal?.aborted) cancel();
		else options?.signal?.addEventListener('abort', cancel, { once: true });
		this._isStreaming = true;
		this._errorMessage = undefined;
		this._runMaxTurns = options?.maxTurns;
		this._runContextMessages = options?.contextMessages;
		this._runStreamOptions = options?.streamOptions;
		const runBudget = this.resolveRunBudget(options?.budget);
		this._runBudget = runBudget;
		this._budgetError = undefined;
		let budgetTimer: ReturnType<typeof setTimeout> | undefined;
		const stopForBudget = (error: BudgetExceededError) => {
			if (!this._budgetError) this._budgetError = error;
			if (!controller.signal.aborted) controller.abort(error);
		};
		const scheduleBudgetDeadline = (): void => {
			if (!runBudget || controller.signal.aborted) return;
			const remaining = runBudget.remainingMs();
			if (remaining === undefined) return;
			budgetTimer = setTimeout(() => {
				try {
					runBudget.check();
				} catch (error) {
					if (error instanceof BudgetExceededError) {
						stopForBudget(error);
						return;
					}
				}
				scheduleBudgetDeadline();
			}, Math.max(1, remaining));
		};
		if (runBudget) {
			try {
				runBudget.check();
			} catch (error) {
				if (error instanceof BudgetExceededError) stopForBudget(error);
				else throw error;
			}
			scheduleBudgetDeadline();
		}

		for (const msg of userMessages) {
			this._messages.push(msg);
		}

		// Emit initial events synchronously before starting the loop
		await emit({ type: 'agent_start' });
		for (const msg of userMessages) {
			await emit({ type: 'message_start', message: msg });
			await emit({ type: 'message_end', message: msg });
		}
		await emit({ type: 'turn_start' });

		// Start runLoop fire-and-forget so we can yield events progressively
		const runPromise = this.runLoop(emit, runBudget)
			.catch(async (err) => {
				const failure = this._budgetError ?? err;
				if (failure instanceof BudgetExceededError) this._budgetError = failure;
				this._errorMessage = failure instanceof Error ? failure.message : String(failure);
				// Safety net: always emit agent_end so the generator doesn't hang
				await emit({ type: 'agent_end', messages: this._messages });
			})
			.finally(() => {
				if (budgetTimer) clearTimeout(budgetTimer);
				this._isStreaming = false;
				this._streamingMessage = undefined;
				this._pendingToolCalls = new Set();
				this.abortController = null;
				this._runMaxTurns = undefined;
				this._runContextMessages = undefined;
				this._runStreamOptions = undefined;
				this._runBudget = undefined;
				this._budgetError = undefined;
			});

		try {
			for await (const event of agentStream) yield event;
		} finally {
			options?.signal?.removeEventListener('abort', cancel);
			if (this._isStreaming) controller.abort();
			await runPromise;
		}
	}

	/**
	 * Run the agent to completion and return the final assistant text plus the
	 * transcript. Provider failures follow the same convention as {@link run}:
	 * they surface through `stopReason` and `errorMessage` rather than throwing.
	 */
	async generate(
		input: string | Message | Message[],
		options?: AgentRunOptions,
	): Promise<AgentGenerateResult>;
	/** Run with a schema; the final text is parsed and validated into `object`. */
	async generate<T>(
		input: string | Message | Message[],
		options: AgentGenerateOptions<T> & { schema: ZodType<T> },
	): Promise<AgentStructuredResult<T>>;
	async generate<T>(
		input: string | Message | Message[],
		options: AgentGenerateOptions<T> = {},
	): Promise<AgentGenerateResult | AgentStructuredResult<T>> {
		if (!options.schema) {
			return this.collectResult(input, options);
		}
		const schema = options.schema;
		const instruction = structuredOutputInstruction(schema);
		const responseFormat = buildResponseFormat(this.model.provider, schema, options.schemaStrict === true);
		if (options.schemaStrict && !responseFormat) {
			throw new Error(`schemaStrict is not supported by provider "${this.model.provider}"`);
		}
		const attempts = Math.max(0, options.schemaRetries ?? 1);
		let lastError: Error | undefined;
		const runBudget = this.resolveRunBudget(options.budget);
		for (let attempt = 0; attempt <= attempts; attempt++) {
			const contextMessages = [
				...(options.contextMessages ?? []),
				{ role: 'developer' as const, content: instruction },
				...(lastError
					? [{ role: 'developer' as const, content: `The previous response failed validation: ${lastError.message}\nReturn ONLY the corrected JSON value.` }]
					: []),
			];
			const result = await this.collectResult(
				lastError ? 'Return the corrected JSON only.' : input,
				{
					signal: options.signal,
					maxTurns: options.maxTurns,
					...(runBudget ? { budget: runBudget } : {}),
					contextMessages,
					streamOptions: responseFormat
						? { ...options.streamOptions, responseFormat }
						: options.streamOptions,
				},
			);
			if (result.errorMessage) throw new Error(result.errorMessage);
			try {
				return { ...result, object: parseStructuredOutput(result.text, schema) };
			} catch (err) {
				lastError = err instanceof Error ? err : new Error(String(err));
			}
		}
		throw lastError ?? new Error('Structured output failed');
	}

	/** Yield only assistant text deltas across the whole tool loop. */
	async *streamText(
		input: string | Message | Message[],
		options?: AgentRunOptions,
	): AsyncGenerator<string> {
		for await (const event of this.run(input, options)) {
			if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
				yield event.assistantMessageEvent.delta;
			}
		}
	}

	private async collectResult(
		input: string | Message | Message[],
		options?: AgentRunOptions,
	): Promise<AgentGenerateResult> {
		let finalAssistant: AssistantMessage | undefined;
		for await (const event of this.run(input, options)) {
			if (event.type === 'message_end' && event.message.role === 'assistant') {
				finalAssistant = event.message;
			}
		}

		const messages = this.messages;
		const toolCalls: ToolCall[] = [];
		const toolResults: ToolResultMessage[] = [];
		for (const message of messages) {
			if (message.role === 'assistant') {
				toolCalls.push(...message.content.filter((content): content is ToolCall => content.type === 'toolCall'));
			} else if (message.role === 'toolResult') {
				toolResults.push(message);
			}
		}

		const text = finalAssistant
			? finalAssistant.content
				.filter((content): content is TextContent => content.type === 'text')
				.map((content) => content.text)
				.join('')
			: '';
		const usage = aggregateUsage(messages);
		const result: AgentGenerateResult = {
			text,
			messages,
			toolCalls,
			toolResults,
			usage,
			cacheReuse: cacheReuseFromUsage(this.model.provider, usage),
			stopReason: finalAssistant?.stopReason ?? (this.errorMessage ? 'error' : 'stop'),
		};
		const errorMessage = finalAssistant?.errorMessage ?? this.errorMessage;
		if (errorMessage) result.errorMessage = errorMessage;
		return result;
	}

	private async runLoop(emit: EmitFn, budget?: RunBudget): Promise<void> {
		let turns = 0;
		let autoContinued = false;
		let compactedDuringTurn = false;

		while (!this.abortController?.signal.aborted) {
			// Check maxTurns limit only if configured
			const maxTurns = this._runMaxTurns ?? this.maxTurns;
			if (maxTurns !== undefined && turns >= maxTurns) {
				this._errorMessage = `Reached turn limit (${maxTurns}). Continue the conversation to keep going.`;
				break;
			}
			this.throwIfBudgetStopped();
			budget?.turn();
			if (turns > 0) {
				await emit({ type: 'turn_start' });
			}
			turns++;
			const transformInput = [...this._messages];
			let transformedMessages = [...transformInput];
			let transformCompactionInfo: CompactionTransformInfo | undefined;

			if (this.transformContextFn) {
				const beforeHash = hashValue(transformedMessages);
				const beforeMessageCount = transformedMessages.length;
				try {
					transformedMessages = await this.transformContextFn(transformedMessages, this.abortController!.signal);
					transformCompactionInfo = getCompactionTransformInfo(this.transformContextFn);
					if (transformCompactionInfo?.compacted) compactedDuringTurn = true;
					const afterHash = hashValue(transformedMessages);
					await this.emitAudit(
						'context_transformed',
						{
							hook: 'transformContext',
							beforeMessageCount,
							afterMessageCount: transformedMessages.length,
							beforeHash,
							afterHash,
							changed: beforeHash !== afterHash,
						},
						emit,
					);
				} catch (err) {
					await this.emitAudit(
						'hook_error',
						{
							hook: 'transformContext',
							errorMessage: err instanceof Error ? err.message : String(err),
							fallbackBehavior: 'aborted',
						},
						emit,
					);
					throw err;
				}
			}

			const compaction = this.contextOptions?.compaction;
			const compactionConfig: CompactionOptions = compaction === true || !compaction ? {} : compaction;
			if (compaction && !this.compact) {
				const self = this;
				this.compact = createAgentCompaction({
					...compactionConfig,
					get budget() {
						return compactionConfig.budget ?? self._runBudget;
					},
				}, () => this.model,
					async provider => (await this.getApiKeyFn?.(provider))
						?? (provider === this.model.provider ? this._runStreamOptions?.apiKey ?? this.streamOptions?.apiKey : undefined),
					() => {
						const fixed = inspectContextBudget(this.buildContext([]), { countTokens: compactionConfig.countTokens }).fixed;
						const window = compactionConfig.contextWindow ?? this.model.contextWindow;
						return fixed + (this.memory ? Math.ceil(memoryByteBudget(window) / 4) : 0);
					}, () => this._runStreamOptions?.maxTokens ?? this.streamOptions?.maxTokens);
			}
			const compactionInfo: CompactionTransformInfo | undefined = compaction
				? getCompactionTransformInfo(this.compact)
				: transformCompactionInfo;
			let overflowRetries = 0;
			let forceCompaction = false;
			let assistantMessage: AssistantMessage | undefined;

			requestLoop: for (;;) {
				let ctxMessages = transformedMessages;
				if (this.compact) {
					ctxMessages = await this.compact(ctxMessages, this.abortController!.signal, { force: forceCompaction });
					forceCompaction = false;
					if (compactionInfo?.compacted) compactedDuringTurn = true;
					this.throwIfBudgetStopped();
					if (this.abortController?.signal.aborted) break requestLoop;
				} else if (forceCompaction && transformCompactionInfo && this.transformContextFn) {
					transformedMessages = await (this.transformContextFn as CompactionTransformFn)(
						transformInput,
						this.abortController!.signal,
						{ force: true },
					);
					forceCompaction = false;
					if (transformCompactionInfo.compacted) compactedDuringTurn = true;
					this.throwIfBudgetStopped();
					if (this.abortController?.signal.aborted) break requestLoop;
					ctxMessages = transformedMessages;
				}
				if (this.memory) {
					ctxMessages = await this.memory.prepare(ctxMessages, this.model.contextWindow, this.abortController!.signal);
					this.throwIfBudgetStopped();
					if (this.abortController?.signal.aborted) break requestLoop;
				}
				const context = this.buildContext(ctxMessages);
				if (this.beforeModelCallHook) {
					const beforeHash = hashValue(context);
					try {
						const result = await this.beforeModelCallHook(
							this.createBeforeModelCallContext(context, turns),
							this.abortController!.signal,
						);
						if (result?.messages !== undefined) context.messages = [...result.messages];
						if (result?.contextMessages !== undefined) {
							context.contextMessages = result.contextMessages.map((message) => ({ ...message }));
						}
						const afterHash = hashValue(context);
						await this.emitAudit(
							'context_prepared',
							{ hook: 'beforeModelCall', iteration: turns, beforeHash, afterHash, changed: beforeHash !== afterHash },
							emit,
						);
					} catch (err) {
						await this.emitAudit(
							'hook_error',
							{
								hook: 'beforeModelCall',
								errorMessage: err instanceof Error ? err.message : String(err),
								fallbackBehavior: 'aborted',
							},
							emit,
						);
						throw err;
					}
				}

				let requestBudget: ReturnType<typeof inspectContextBudget> | undefined;
				if (compactionInfo) {
					const window = compactionConfig.contextWindow ?? this.model.contextWindow;
					const reply = this._runStreamOptions?.maxTokens ?? this.streamOptions?.maxTokens;
					const reserveTokens = Math.max(compactionConfig.reserveTokens ?? 0, reply ?? 0) || undefined;
					requestBudget = inspectContextBudget(context, {
						...compactionConfig,
						contextWindow: window,
						...(reserveTokens !== undefined ? { reserveTokens } : {}),
					});
					const effectiveReply = reply ?? requestBudget.reply ?? 0;
					if (requestBudget.threshold !== undefined && window && requestBudget.estimated + effectiveReply > window) {
						const overflowMessage = 'Context overflow after compaction: ' + requestBudget.fixed + ' fixed, ' +
							(requestBudget.history + requestBudget.toolOutputs + requestBudget.attachments) +
							' message/output and ' + effectiveReply + ' reply tokens exceed ' + window;
						if (compactionInfo && overflowRetries < compactionInfo.maxOverflowRetries) {
							overflowRetries++;
							forceCompaction = true;
							await this.emitAudit(
								'compaction_retry',
								{ reason: 'preflight_overflow', attempt: overflowRetries, message: overflowMessage },
								emit,
							);
							continue requestLoop;
						}
						throw new Error(overflowMessage);
					}
				}
				const resolvedApiKey = (this.getApiKeyFn ? await this.getApiKeyFn(this.model.provider) : undefined)
					?? this._runStreamOptions?.apiKey ?? this.streamOptions?.apiKey;
				const opts = { ...this.streamOptions, ...this._runStreamOptions, apiKey: resolvedApiKey, signal: this.abortController?.signal };

				try {
					const deferContextOverflow = Boolean(
						compactionInfo && overflowRetries < compactionInfo.maxOverflowRetries,
					);
					assistantMessage = await this.streamAssistantResponse(
						context,
						opts,
						emit,
						budget,
						deferContextOverflow,
					);
					this.throwIfBudgetStopped();
				} catch (err) {
					if (
						!(err instanceof BudgetExceededError) &&
						isContextOverflowError(err) &&
						compactionInfo &&
						overflowRetries < compactionInfo.maxOverflowRetries
					) {
						const last = this._messages[this._messages.length - 1];
						if (last?.role === 'assistant' && last.stopReason === 'error') this._messages.pop();
						this._streamingMessage = undefined;
						overflowRetries++;
						forceCompaction = true;
						await this.emitAudit(
							'compaction_retry',
							{ reason: 'provider_overflow', errorMessage: err instanceof Error ? err.message : String(err), attempt: overflowRetries },
							emit,
						);
						continue requestLoop;
					}
					const failure = this._budgetError ?? err;
					if (failure instanceof BudgetExceededError) this._budgetError = failure;
					this._errorMessage = failure instanceof Error ? failure.message : String(failure);
					const errorMsg = this.createErrorMessage(failure);
					this._messages.push(errorMsg);
					await emit({ type: 'message_start', message: errorMsg });
					await emit({ type: 'message_end', message: errorMsg });
					await emit({ type: 'agent_end', messages: this._messages });
					return;
				}

				if (
					assistantMessage.stopReason === 'error' &&
					isContextOverflowMessage(assistantMessage) &&
					compactionInfo &&
					overflowRetries < compactionInfo.maxOverflowRetries
				) {
					if (this._messages[this._messages.length - 1] === assistantMessage) this._messages.pop();
					this._streamingMessage = undefined;
					overflowRetries++;
					forceCompaction = true;
					await this.emitAudit(
						'compaction_retry',
						{
							reason: 'provider_overflow',
							errorMessage: assistantMessage.errorMessage ?? providerFailureFrom(assistantMessage)?.message ?? 'Context overflow',
							attempt: overflowRetries,
						},
						emit,
					);
					continue requestLoop;
				}
				break requestLoop;
			}

			if (!assistantMessage) break;
			if (assistantMessage.stopReason === 'error' || assistantMessage.stopReason === 'aborted') {
				this._errorMessage = assistantMessage.errorMessage ?? providerFailureFrom(assistantMessage)?.message ?? 'Model request failed';
				await emit({ type: 'agent_end', messages: this._messages });
				return;
			}
			if (this.abortController?.signal.aborted) break;
			const toolCalls = assistantMessage.content.filter((c): c is ToolCall => c.type === 'toolCall');
			const cacheReuse = cacheReuseFromUsage(assistantMessage.provider, assistantMessage.usage);

			if (toolCalls.length === 0) {
				await emit({ type: 'turn_end', message: assistantMessage, toolResults: [], cacheReuse });
				this.throwIfBudgetStopped();
				if (this.pauseRequested) {
					this.pauseRequested = false;
					await emit({ type: 'agent_end', messages: this._messages, paused: true });
					return;
				}
				const drained = await this.drainEndOfTurnQueues(emit);
				if (drained) {
					turns = 0;
					compactedDuringTurn = false;
					continue;
				}
				if (
					compactionInfo?.autoContinue &&
					compactedDuringTurn &&
					!autoContinued &&
					!isTerminalAssistantAnswer(assistantMessage)
				) {
					autoContinued = true;
					const continuation: Message = {
						role: 'user',
						content: 'Continue the unfinished work from where you left off. Do not repeat already completed steps. If the task is complete, provide the final answer.',
						timestamp: Date.now(),
						metadata: { kind: 'compaction-continuation' },
					};
					this._messages.push(continuation);
					await emit({ type: 'message_start', message: continuation });
					await emit({ type: 'message_end', message: continuation });
					continue;
				}
				await emit({ type: 'agent_end', messages: this._messages });
				return;
			}

			const toolResults =
				this.toolExecution === 'sequential'
					? await this.executeToolCallsSequential(toolCalls, assistantMessage, emit)
					: await this.executeToolCallsParallel(toolCalls, assistantMessage, emit);

			this.throwIfBudgetStopped();
			budget?.check();
			await emit({ type: 'turn_end', message: assistantMessage, toolResults, cacheReuse });
			if (this.pauseRequested) {
				this.pauseRequested = false;
				await emit({ type: 'agent_end', messages: this._messages, paused: true });
				return;
			}

			const drained = await this.drainSteeringQueue(emit);
			if (drained) {
				turns = 0;
				compactedDuringTurn = false;
				continue;
			}
		}

		this.throwIfBudgetStopped();
		budget?.check();
		await emit({ type: 'agent_end', messages: this._messages });
	}

	private async drainQueuedMessages(queue: PendingMessageQueue, emit: EmitFn): Promise<boolean> {
		const queuedMessages = queue.drain();
		if (queuedMessages.length === 0) return false;
		for (const msg of queuedMessages) {
			this._messages.push(msg);
			await emit({ type: 'message_start', message: msg });
			await emit({ type: 'message_end', message: msg });
		}
		return true;
	}

	private async drainQueueAfterYield(queue: PendingMessageQueue, emit: EmitFn): Promise<boolean> {
		// Drain messages already submitted.
		if (await this.drainQueuedMessages(queue, emit)) return true;

		// Yield to let pending steer()/followUp() calls triggered during this turn
		// enqueue before we commit to ending the turn.
		await Promise.resolve();

		// Final drain check for messages that arrived during the yield.
		return this.drainQueuedMessages(queue, emit);
	}

	private async drainSteeringQueue(emit: EmitFn): Promise<boolean> {
		return this.drainQueueAfterYield(this.steeringQueue, emit);
	}

	private async drainEndOfTurnQueues(emit: EmitFn): Promise<boolean> {
		if (await this.drainSteeringQueue(emit)) return true;
		return this.drainQueueAfterYield(this.followUpQueue, emit);
	}

	private async streamAssistantResponse(
		context: Context,
		opts: StreamOptions,
		emit: EmitFn,
		budget?: RunBudget,
		deferContextOverflow = false,
	): Promise<AssistantMessage> {
		// Apply convertToLlm hook if provided
		if (this.convertToLlmFn) {
			context.messages = await this.convertToLlmFn(context.messages);
		}

		return this.streamWithRetry(context, opts, emit, budget, deferContextOverflow);
	}

	private async streamWithRetry(
		context: Context,
		opts: StreamOptions,
		emit: EmitFn,
		budget?: RunBudget,
		deferContextOverflow = false,
	): Promise<AssistantMessage> {
		const maxRetries = 3;
		let lastError: Error | undefined;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			let committed = false;
			try {
				this.throwIfBudgetStopped();
				budget?.attempt(this.model);
				const message = await this.doStream(context, opts, emit, () => {
					committed = true;
				}, deferContextOverflow);
				budget?.record(message.usage, this.model);
				return message;
			} catch (err) {
				if (err instanceof BudgetExceededError) {
					this._budgetError = err;
					throw err;
				}
				if (this._budgetError) throw this._budgetError;
				lastError = err instanceof Error ? err : new Error(String(err));

				if (this._streamingMessage && this._messages[this._messages.length - 1] === this._streamingMessage) {
					this._messages.pop();
					this._streamingMessage = undefined;
				}

				if (this.abortController?.signal.aborted) {
					await this.emitAudit(
						'retry_cancelled',
						{ attempt: attempt + 1, errorMessage: lastError.message, reason: 'aborted' },
						emit,
					);
					throw lastError;
				}
				if (committed || !this.isRetryableError(err)) throw lastError;

				if (attempt < maxRetries) {
					if (!canRetryRequest(lastError, {
						attempt: attempt + 1,
						maxAttempts: maxRetries + 1,
						committed,
						signal: this.abortController?.signal,
					})) throw lastError;
					let delay = Math.min(1000 * Math.pow(2, attempt), this.maxRetryDelayMs) + Math.random() * 1000;
					let decidedBy: 'default' | 'onRetry' = 'default';

					if (this.onRetryHook) {
						try {
							const decision = this.onRetryHook({ error: lastError, attempt: attempt + 1, delay });
							if (decision?.shouldRetry === false) {
								await this.emitAudit(
									'retry_cancelled',
									{
										attempt: attempt + 1,
										errorMessage: lastError.message,
										decidedBy: 'onRetry',
										reason: 'hook_returned_false',
									},
									emit,
								);
								throw lastError;
							}
							if (decision?.delay !== undefined) delay = decision.delay;
							decidedBy = 'onRetry';
						} catch (hookErr) {
							if (hookErr === lastError) throw hookErr;
							await this.emitAudit(
								'hook_error',
								{
									hook: 'onRetry',
									errorMessage: hookErr instanceof Error ? hookErr.message : String(hookErr),
									fallbackBehavior: 'default_retry',
								},
								emit,
							);
						}
					}

					await this.emitAudit(
						'retry_scheduled',
						{
							attempt: attempt + 1,
							maxRetries,
							errorMessage: lastError.message,
							delayMs: delay,
							decidedBy,
							willRetry: true,
						},
						emit,
					);
					await this.sleep(delay);
				} else {
					await this.emitAudit(
						'retry_exhausted',
						{ attempts: maxRetries + 1, errorMessage: lastError.message },
						emit,
					);
				}
			}
		}

		throw lastError;
	}

	private isRetryableError(err: unknown): boolean {
		const status = (err as any)?.status ?? (err as any)?.statusCode;
		if (status && status >= 400 && status < 500 && status !== 429) return false;
		if (status && (status >= 500 || status === 429)) return true;
		const msg = err instanceof Error ? err.message : String(err);
		return /overloaded|rate.?limit|network.?error|connection.?(error|refused|reset)|socket hang up|fetch failed|timed? ?out|timeout|ECONNRESET|ENOTFOUND|EPIPE/i.test(msg);
	}

	private sleep(ms: number): Promise<void> {
		const signal = this.abortController?.signal;
		if (signal?.aborted) return Promise.reject(new Error('Aborted'));
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				clearTimeout(timer);
				reject(new Error('Aborted'));
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener('abort', onAbort);
				resolve();
			}, ms);
			signal?.addEventListener('abort', onAbort, { once: true });
		});
	}

	private shouldAttachMessageProvenance(): boolean {
		return this.provenanceConfig.enabled && this.provenanceConfig.messageProvenance;
	}

	private async emitAudit(eventType: string, details: Record<string, unknown>, emit: EmitFn): Promise<void> {
		if (!this.provenanceConfig.enabled || !this.provenanceConfig.audit) return;
		await emit({ type: 'audit', eventType, details, timestamp: Date.now() });
	}

	private async stopForRepetition(
		partial: AssistantMessage,
		detection: RepetitionDetection,
		emit: EmitFn,
	): Promise<AssistantMessage | null> {
		const message = `Repetition loop detected in ${detection.kind}: the same ${detection.unit.length}-character unit repeated ${detection.repeats} times.`;
		await emit({
			type: 'safety',
			kind: 'repetition',
			severity: this.repetitionWarnOnly ? 'warning' : 'interrupt',
			message,
			details: {
				block: detection.kind,
				repeats: detection.repeats,
				unitChars: detection.unit.length,
				unitPreview: detection.unit.slice(0, 200),
			},
		});
		if (this.repetitionWarnOnly) return null;

		const stopped: AssistantMessage = {
			...partial,
			content: [...partial.content],
			stopReason: 'error',
			errorMessage: message,
		};
		this._messages[this._messages.length - 1] = stopped;
		this._streamingMessage = stopped;
		await emit({ type: 'message_end', message: stopped });
		this._streamingMessage = undefined;
		this.abortController?.abort();
		return stopped;
	}

	private async warnOnOutputBloat(toolName: string, result: ToolResult, emit: EmitFn): Promise<void> {
		if (this.outputWarnBytes === undefined) return;
		const details = result.details && typeof result.details === 'object'
			? result.details as Record<string, unknown>
			: undefined;
		const outputGuard = details?.outputGuard && typeof details.outputGuard === 'object'
			? details.outputGuard as Record<string, unknown>
			: undefined;
		const observed = typeof outputGuard?.bytes === 'number' && Number.isFinite(outputGuard.bytes)
			? outputGuard.bytes
			: undefined;
		const bytes = observed ?? Buffer.byteLength(
			result.content.map((part) => part.type === 'text' ? part.text : '').join('\n'),
			'utf8',
		);
		if (bytes < this.outputWarnBytes) return;
		await emit({
			type: 'safety',
			kind: 'output_bloat',
			severity: 'warning',
			message: `${toolName} returned ${Math.round(bytes / 1024)} KiB of text (warning threshold ${Math.round(this.outputWarnBytes / 1024)} KiB).`,
			details: { toolName, bytes, warnBytes: this.outputWarnBytes },
		});
	}

	private async doStream(
		context: Context,
		opts: StreamOptions,
		emit: EmitFn,
		onVisible?: () => void,
		deferContextOverflow = false,
	): Promise<AssistantMessage> {
		let partialMessage: AssistantMessage | null = null;
		let addedPartial = false;
		let messageStarted = false;
		const hasVisibleContent = (message: AssistantMessage) => message.content.some((block) => {
			if (block.type === 'text') return block.text.length > 0;
			if (block.type === 'thinking') return block.thinking.length > 0;
			return true;
		});
		const emitMessageStart = async (message: AssistantMessage) => {
			if (messageStarted) return;
			messageStarted = true;
			await emit({ type: 'message_start', message: { ...message } });
		};

		const eventStream = stream(this.model, context, opts);

		for await (const event of eventStream) {
			if (this.abortController?.signal.aborted) break;

			switch (event.type) {
				case 'start':
					this.repetitionDetector?.reset();
					partialMessage = event.partial;
					this._streamingMessage = partialMessage;
					this._messages.push(partialMessage);
					addedPartial = true;
					onVisible?.();
					if (hasVisibleContent(partialMessage)) await emitMessageStart(partialMessage);
					break;

				case 'text_start':
				case 'text_delta':
				case 'text_end':
				case 'thinking_start':
				case 'thinking_delta':
				case 'thinking_end':
				case 'toolcall_start':
				case 'toolcall_delta':
				case 'toolcall_end':
					if (partialMessage) {
						partialMessage = event.partial;
						this._messages[this._messages.length - 1] = partialMessage;
						this._streamingMessage = partialMessage;
						onVisible?.();
						await emitMessageStart(partialMessage);
						await emit({ type: 'message_update', message: { ...partialMessage }, assistantMessageEvent: event });
						if (event.type === 'text_delta' || event.type === 'thinking_delta') {
							const detection = this.repetitionDetector?.push(
								event.type === 'text_delta' ? 'text' : 'thinking',
								event.delta,
							);
							if (detection) {
								const stopped = await this.stopForRepetition(partialMessage, detection, emit);
								if (stopped) return stopped;
							}
						}
					}
					break;

				case 'done':
				case 'error':
					const finalMessage = await eventStream.result();
					if (
						deferContextOverflow &&
						!messageStarted &&
						isContextOverflowMessage(finalMessage)
					) {
						if (addedPartial && this._messages[this._messages.length - 1] === partialMessage) {
							this._messages.pop();
						}
						this._streamingMessage = undefined;
						return finalMessage;
					}
					if (addedPartial) {
						this._messages[this._messages.length - 1] = finalMessage;
					} else {
						this._messages.push(finalMessage);
					}
					if (!addedPartial) {
						onVisible?.();
					}
					await emitMessageStart(finalMessage);
					await emit({ type: 'message_end', message: finalMessage });
					this._streamingMessage = undefined;
					return finalMessage;
			}
		}

		const finalMessage = await eventStream.result();
		if (addedPartial) {
			this._messages[this._messages.length - 1] = finalMessage;
		} else {
			this._messages.push(finalMessage);
			onVisible?.();
		}
		await emitMessageStart(finalMessage);
		await emit({ type: 'message_end', message: finalMessage });
		this._streamingMessage = undefined;
		return finalMessage;
	}

	private async executeToolCallsSequential(
		toolCalls: ToolCall[],
		assistantMessage: AssistantMessage,
		emit: EmitFn,
	): Promise<ToolResultMessage[]> {
		const results: ToolResultMessage[] = [];
		for (const tc of toolCalls) {
			if (this.abortController?.signal.aborted) break;
			const result = await this.executeSingleToolCall(tc, assistantMessage, emit);
			results.push(result);
		}
		return results;
	}

	private async executeToolCallsParallel(
		toolCalls: ToolCall[],
		assistantMessage: AssistantMessage,
		emit: EmitFn,
	): Promise<ToolResultMessage[]> {
		// Phase 1: Prepare all tool calls sequentially (validation + hooks)
		const prepared = await this.prepareToolCalls(toolCalls, assistantMessage, emit);
		const executable = prepared.filter(call => !call.blocked).length;
		if (executable > 0) this._runBudget?.toolCalls(executable);

		// Phase 2: Execute all prepared tool calls in parallel
		const executed = await Promise.all(prepared.map((p) =>
			this.executePreparedToolCall(p, assistantMessage, emit, false)));

		return executed;
	}

	private async prepareToolCalls(
		toolCalls: ToolCall[],
		assistantMessage: AssistantMessage,
		emit: EmitFn,
	): Promise<PreparedToolCall[]> {
		const prepared: PreparedToolCall[] = [];

		for (const toolCall of toolCalls) {
			if (this.abortController?.signal.aborted) break;

			await emit({
				type: 'tool_execution_start',
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});
			this._pendingToolCalls.add(toolCall.id);

			const tool = this.tools.get(toolCall.name);
			if (!tool) {
				prepared.push({
					toolCall,
					tool: null,
					args: toolCall.arguments,
					blocked: true,
					blockReason: `Unknown tool "${toolCall.name}"`,
					blockedBy: 'toolRegistry',
				});
				continue;
			}

			let args = toolCall.arguments;
			if (tool.prepareArguments) {
				try {
					args = tool.prepareArguments(args);
				} catch (err) {
					prepared.push({
						toolCall,
						tool: null,
						args,
						blocked: true,
						blockReason: `Argument validation failed: ${err instanceof Error ? err.message : String(err)}`,
						blockedBy: 'prepareArguments',
					});
					continue;
				}
			}

			let argsTransformed = false;
			if (this.beforeToolCallHook) {
				try {
					const result = await this.beforeToolCallHook(
						{ assistantMessage, toolCall, args, context: this.buildContext() },
						this.abortController?.signal,
					);
					if (result?.block) {
						prepared.push({
							toolCall,
							tool: null,
							args,
							blocked: true,
							blockReason: result.reason ?? 'Tool call blocked',
							blockedBy: 'beforeToolCall',
						});
						continue;
					}
					if (result?.transform) {
						const originalArgsHash = hashValue(args);
						args = result.transform.modifiedArgs;
						argsTransformed = true;
						await this.emitAudit(
							'tool_arguments_transformed',
							{
								toolCallId: toolCall.id,
								toolName: toolCall.name,
								transformedBy: 'beforeToolCall',
								originalArgsHash,
								transformedArgsHash: hashValue(args),
							},
							emit,
						);
					}
				} catch (err) {
					await this.emitAudit(
						'hook_error',
						{
							hook: 'beforeToolCall',
							toolCallId: toolCall.id,
							toolName: toolCall.name,
							errorMessage: err instanceof Error ? err.message : String(err),
							fallbackBehavior: 'blocked',
						},
						emit,
					);
					prepared.push({
						toolCall,
						tool: null,
						args,
						blocked: true,
						blockReason: `beforeToolCall hook error: ${err instanceof Error ? err.message : String(err)}`,
						blockedBy: 'beforeToolCall',
					});
					continue;
				}
			}

			prepared.push({ toolCall, tool, args, blocked: false, argsTransformed });
		}

		return prepared;
	}

	private async executePreparedToolCall(
		prepared: PreparedToolCall,
		assistantMessage: AssistantMessage,
		emit: EmitFn,
		reserveBudget = true,
	): Promise<ToolResultMessage> {
		const { toolCall, tool, args, blocked, blockReason, blockedBy, argsTransformed } = prepared;

		if (blocked) {
			this._pendingToolCalls.delete(toolCall.id);
			const reason = blockReason ?? 'Tool call blocked';
			await this.emitAudit(
				'tool_blocked',
				{ toolCallId: toolCall.id, toolName: toolCall.name, blockedBy: blockedBy ?? 'unknown', blockReason: reason },
				emit,
			);
			return this.finalizeToolCall(
				toolCall,
				{ content: [{ type: 'text', text: reason }], isError: true },
				true,
				assistantMessage,
				emit,
				this.shouldAttachMessageProvenance() ? { blockedBy: blockedBy ?? 'unknown', blockReason: reason } : undefined,
			);
		}

		if (reserveBudget) this._runBudget?.toolCall();
		let toolResult: ToolResult;
		try {
			const onUpdate: ToolUpdateCallback = (partial) => {
				emit({
					type: 'tool_execution_update',
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					args,
					partialResult: partial,
				});
			};
			toolResult = await tool!.execute(toolCall.id, args, this.abortController?.signal, onUpdate, { sessionId: this.sessionId });
		} catch (err) {
			toolResult = {
				content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
				isError: true,
			};
		}

		this._pendingToolCalls.delete(toolCall.id);
		const provenance = this.shouldAttachMessageProvenance() && argsTransformed
			? { transformedBy: 'beforeToolCall', hookDetails: { argumentsTransformed: true } }
			: undefined;
		return this.finalizeToolCall(toolCall, toolResult, toolResult.isError ?? false, assistantMessage, emit, provenance);
	}

	private async executeSingleToolCall(
		toolCall: ToolCall,
		assistantMessage: AssistantMessage,
		emit: EmitFn,
	): Promise<ToolResultMessage> {
		// Sequential path: prepare then execute immediately
		const [prepared] = await this.prepareToolCalls([toolCall], assistantMessage, emit);
		return this.executePreparedToolCall(prepared, assistantMessage, emit);
	}

	private async finalizeToolCall(
		toolCall: ToolCall,
		result: ToolResult,
		isError: boolean,
		assistantMessage: AssistantMessage,
		emit: EmitFn,
		provenance?: ToolResultMessage['provenance'],
	): Promise<ToolResultMessage> {
		let wasOverridden = false;
		const originalResultHash = hashValue({ content: result.content, isError });
		const originalIsError = isError;
		if (this.afterToolCallHook) {
			try {
				const override = await this.afterToolCallHook(
					{ assistantMessage, toolCall, args: toolCall.arguments, result, isError, context: this.buildContext() },
					this.abortController?.signal,
				);
				if (override) {
					if (override.content) {
						result = { ...result, content: override.content, details: withoutOutputMetadata(result.details) };
						wasOverridden = true;
					}
					if (override.isError !== undefined) isError = override.isError;
				}
			} catch (err) {
				await this.emitAudit(
					'hook_error',
					{
						hook: 'afterToolCall',
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						errorMessage: err instanceof Error ? err.message : String(err),
						fallbackBehavior: 'used_original_result',
					},
					emit,
				);
			}
		}

		if (wasOverridden) {
			await this.emitAudit(
				'tool_result_replaced',
				{
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					transformedBy: 'afterToolCall',
					originalResultHash,
					replacementResultHash: hashValue({ content: result.content, isError }),
					isErrorChanged: originalIsError !== isError,
				},
				emit,
			);
			if (this.shouldAttachMessageProvenance()) {
				provenance = {
					...provenance,
					transformedBy: 'afterToolCall',
					hookDetails: { ...provenance?.hookDetails, replaced: true },
				};
			}
		}

		await this.warnOnOutputBloat(toolCall.name, result, emit);
		result = capToolOutput(result, this.outputTruncateBytes);

		const msg: ToolResultMessage = {
			role: 'toolResult',
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: result.content,
			details: result.details,
			isError,
			timestamp: Date.now(),
			provenance,
		};
		this._messages.push(msg);

		// Emit message events so consumers can track tool results in the transcript
		await emit({ type: 'message_start', message: msg });
		await emit({ type: 'message_end', message: msg });

		await emit({ type: 'tool_execution_end', toolCallId: toolCall.id, toolName: toolCall.name, result, isError });

		return msg;
	}

	private replaceRuntimeConfig(config: AgentRuntimeConfig): void {
		const tools = new Map<string, AgentTool>();
		for (const tool of config.tools ?? []) {
			tools.set(tool.name, tool);
		}
		this.model = resolveModel(config.model, { validateProvider: false });
		this.systemPrompt = config.systemPrompt ?? config.instructions;
		this.maxTurns = config.maxTurns;
		this.budgetConfig = config.budget instanceof RunBudget
			? config.budget
			: config.budget ? { ...config.budget } : undefined;
		this.toolExecution = config.toolExecution ?? 'parallel';
		this.streamOptions = config.streamOptions;
		this.tools = tools;
		this.applySafetyConfig(config.safety);
		this._contextMessages = config.contextMessages?.map((m) => ({ ...m }));
	}

	private applySafetyConfig(safety: AgentConfig['safety']): void {
		const repetition = safety?.repetition;
		this.repetitionWarnOnly = repetition === 'warn';
		if (repetition === false) {
			this.repetitionDetector = undefined;
		} else {
			const options = repetition && typeof repetition === 'object' ? repetition : undefined;
			this.repetitionDetector = new RepetitionDetector({
				minRepeats: options?.minRepeats,
				minUnitChars: options?.minUnitChars,
			});
		}
		const warnBytes = safety?.outputBloat?.warnBytes ?? 50000;
		this.outputWarnBytes = warnBytes > 0 ? warnBytes : undefined;
		const truncateBytes = safety?.outputBloat?.truncateBytes;
		this.outputTruncateBytes = typeof truncateBytes === 'number' && Number.isFinite(truncateBytes) && truncateBytes > 0
			? Math.floor(truncateBytes)
			: undefined;
	}

	private createBeforeModelCallContext(context: Context, iteration: number): BeforeModelCallContext {
		return {
			model: this.model,
			systemPrompt: context.systemPrompt,
			messages: [...context.messages],
			tools: [...(context.tools ?? [])],
			iteration,
			contextMessages: this.mergedContextMessages(),
		};
	}

	private mergedContextMessages(): readonly ContextMessage[] | undefined {
		const messages = [...(this._contextMessages ?? []), ...(this._runContextMessages ?? [])];
		return messages.length > 0 ? messages.map((message) => ({ ...message })) : undefined;
	}

	private buildContext(messages?: Message[]): Context {
		const toolDefs = Array.from(this.tools.values()).map((t) => ({
			name: t.name,
			description: t.description,
			parameters: t.parameters,
		}));
		return {
			systemPrompt: this.systemPrompt,
			messages: messages ?? this._messages,
			tools: toolDefs.length > 0 ? toolDefs : undefined,
			contextMessages: this.mergedContextMessages(),
		};
	}

	private createErrorMessage(err: unknown): AssistantMessage {
		const details = normalizeProviderError(err, { aborted: this.abortController?.signal.aborted === true });
		return {
			role: 'assistant',
			content: [],
			provider: this.model.provider,
			model: this.model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			stopReason: details.kind === 'aborted' ? 'aborted' : 'error',
			errorMessage: details.message,
			timestamp: Date.now(),
			metadata: { error: details },
		};
	}

	private normalizeInput(input: string | Message | Message[]): Message[] {
		if (Array.isArray(input)) {
			return input.map((m) =>
				typeof m === 'string' ? { role: 'user' as const, content: m, timestamp: Date.now() } : m,
			);
		}
		if (typeof input === 'string') {
			return [{ role: 'user', content: input, timestamp: Date.now() }];
		}
		return [input];
	}
}
