import { randomUUID } from 'node:crypto';
import {
	AssistantMessageEventStream,
	type AssistantMessage,
	type Message,
	type Model,
	type Provider,
	type StopReason,
	type TextContent,
	type Usage,
	type UsageCost,
} from '@mohanscodex/spectra-ai';
import type { AgentEvent, AgentRunOptions } from '@mohanscodex/spectra-agent';
import { Redactor, rehydrateSecretPlaceholders, type RedactionOptions } from './redaction.js';
import type { TraceStore } from './trace-store.js';

export type TraceStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface TraceEvent {
	sequence: number;
	timestamp: number;
	type: string;
	data?: unknown;
}

export interface TraceUsageBase {
	requests: number;
	turns: number;
	usage: Usage;
	unpricedRequests: number;
}

export interface TraceUsageSummary extends TraceUsageBase {
	toolCalls: number;
	toolErrors: number;
}

export interface TraceModelUsage extends TraceUsageBase {
	provider: string;
	model: string;
}

export interface TraceToolUsage {
	toolName: string;
	calls: number;
	errors: number;
	totalDurationMs: number;
}

export interface TraceRecord {
	schemaVersion: 1;
	id: string;
	name?: string;
	version?: string;
	parentId?: string;
	tags?: string[];
	status: TraceStatus;
	startedAt: number;
	finishedAt?: number;
	durationMs?: number;
	input?: unknown;
	output?: unknown;
	error?: string;
	metadata?: Record<string, unknown>;
	events: TraceEvent[];
	usage: TraceUsageSummary;
	models: Record<string, TraceModelUsage>;
	tools: Record<string, TraceToolUsage>;
}

export type TraceCostEstimator = (
	model: { provider: string; model: string },
	usage: Usage,
) => UsageCost | number | undefined;

export interface TraceRecorderOptions {
	id?: string;
	name?: string;
	version?: string;
	parentId?: string;
	tags?: readonly string[];
	metadata?: Record<string, unknown>;
	now?: () => number;
	redaction?: RedactionOptions;
	costEstimator?: TraceCostEstimator;
}

interface UsageAccumulator {
	requests: number;
	turns: number;
	toolCalls: number;
	toolErrors: number;
	usage: Usage;
	cost?: UsageCost;
	unpricedRequests: number;
}

interface ModelAccumulator extends UsageAccumulator {
	provider: string;
	model: string;
}

interface ToolAccumulator extends TraceToolUsage {}

export interface TraceAgentLike {
	run(input: string | Message | Message[], options?: AgentRunOptions): AsyncIterable<AgentEvent>;
}

export interface TraceAgentRunOptions extends TraceRecorderOptions {
	runOptions?: AgentRunOptions;
	onEvent?: (event: AgentEvent, traceEvent: TraceEvent) => void;
}

export interface TracedAgentRun {
	trace: TraceRecord;
	events: AgentEvent[];
	text: string;
}

export interface TraceReplayOptions {
	/** Playback speed multiplier relative to recorded timestamps. 0 or omitted is immediate. */
	speed?: number;
	signal?: AbortSignal;
	onEvent?: (event: TraceEvent) => void;
	/** Rehydrate named secret placeholders for this playback without modifying the stored trace. */
	secretRefs?: Readonly<Record<string, string>>;
}

export interface TraceReplayBundle {
	provider: Provider;
	model: Model;
	reset(): void;
	remaining(): number;
}

function cloneJson<T>(value: T, label: string): T {
	if (value === undefined) return value;
	try {
		const text = JSON.stringify(value);
		if (text === undefined) throw new Error('not JSON serializable');
		return JSON.parse(text) as T;
	} catch (error) {
		throw new TypeError(`${label} must be JSON serializable: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function finiteNumber(value: unknown, fallback = 0): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		inputUncached: 0,
		totalTokens: 0,
	};
}

function normalizeUsage(raw: Usage | undefined): Usage {
	const input = finiteNumber(raw?.input);
	const output = finiteNumber(raw?.output);
	const cacheRead = finiteNumber(raw?.cacheRead);
	const cacheWrite = finiteNumber(raw?.cacheWrite);
	const totalTokens = finiteNumber(raw?.totalTokens, input + output + cacheRead + cacheWrite);
	const inputUncached = typeof raw?.inputUncached === 'number' && Number.isFinite(raw.inputUncached)
		? raw.inputUncached
		: input;
	return { input, output, cacheRead, cacheWrite, inputUncached, totalTokens };
}

function zeroCost(): UsageCost {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function normalizeCost(raw: UsageCost | number | undefined): UsageCost | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw === 'number') {
		if (!Number.isFinite(raw)) return undefined;
		return { ...zeroCost(), total: raw };
	}
	if (!raw || typeof raw !== 'object') return undefined;
	const input = finiteNumber(raw.input);
	const output = finiteNumber(raw.output);
	const cacheRead = finiteNumber(raw.cacheRead);
	const cacheWrite = finiteNumber(raw.cacheWrite);
	const total = typeof raw.total === 'number' && Number.isFinite(raw.total)
		? raw.total
		: input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

function createAccumulator(): UsageAccumulator {
	return {
		requests: 0,
		turns: 0,
		toolCalls: 0,
		toolErrors: 0,
		usage: emptyUsage(),
		unpricedRequests: 0,
	};
}

function addUsage(target: UsageAccumulator, usage: Usage): void {
	target.usage.input += usage.input;
	target.usage.output += usage.output;
	target.usage.cacheRead += usage.cacheRead;
	target.usage.cacheWrite += usage.cacheWrite;
	target.usage.inputUncached = (target.usage.inputUncached ?? 0) + (usage.inputUncached ?? usage.input);
	target.usage.totalTokens += usage.totalTokens;
}

function addCost(target: UsageAccumulator, cost: UsageCost): void {
	if (!target.cost) target.cost = zeroCost();
	target.cost.input += cost.input;
	target.cost.output += cost.output;
	target.cost.cacheRead += cost.cacheRead;
	target.cost.cacheWrite += cost.cacheWrite;
	target.cost.total += cost.total;
}

function formatUsage(target: UsageAccumulator): Usage {
	const usage = { ...target.usage };
	if (target.cost) usage.cost = { ...target.cost };
	return usage;
}

function roundMs(value: number): number {
	return Math.max(0, Math.round(value));
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Trace replay aborted'));
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, Math.min(ms, 2_147_483_647));
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error('Trace replay aborted'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function toolNameOf(event: Record<string, unknown>): string {
	return typeof event.toolName === 'string' && event.toolName.trim()
		? event.toolName.trim()
		: 'unknown';
}

function modelKey(provider: string, model: string): string {
	return `${provider}/${model}`;
}

export class TraceRecorder {
	readonly id: string;
	private readonly name?: string;
	private readonly version?: string;
	private readonly parentId?: string;
	private readonly tags?: string[];
	private readonly metadata?: Record<string, unknown>;
	private readonly now: () => number;
	private readonly redactor: Redactor;
	private readonly costEstimator?: TraceCostEstimator;
	private readonly events: TraceEvent[] = [];
	private readonly totals = createAccumulator();
	private readonly models = new Map<string, ModelAccumulator>();
	private readonly tools = new Map<string, ToolAccumulator>();
	private readonly toolStarts = new Map<string, { toolName: string; startedAt: number }>();
	private readonly accountedMessages = new WeakSet<object>();
	private assistantMessageEnds = 0;
	private startedAt: number;
	private finishedAt?: number;
	private status: TraceStatus = 'running';
	private input?: unknown;
	private output?: unknown;
	private error?: string;
	private sequence = 0;
	private begun = false;
	private closed = false;

	constructor(options: TraceRecorderOptions = {}) {
		const id = options.id ?? randomUUID();
		if (typeof id !== 'string' || !id.trim()) throw new TypeError('Trace id must be a nonempty string');
		this.id = id.trim();
		if (options.name !== undefined) {
			if (typeof options.name !== 'string' || !options.name.trim()) throw new TypeError('Trace name must be a nonempty string');
			this.name = options.name.trim();
		}
		if (options.version !== undefined) {
			if (typeof options.version !== 'string' || !options.version.trim()) throw new TypeError('Trace version must be a nonempty string');
			this.version = options.version.trim();
		}
		if (options.parentId !== undefined) {
			if (typeof options.parentId !== 'string' || !options.parentId.trim()) {
				throw new TypeError('Trace parentId must be a nonempty string');
			}
			this.parentId = options.parentId.trim();
		}
		if (options.tags !== undefined) {
			if (!Array.isArray(options.tags) || options.tags.some(tag => typeof tag !== 'string' || !tag.trim())) {
				throw new TypeError('Trace tags must be nonempty strings');
			}
			this.tags = [...new Set(options.tags.map(tag => tag.trim()))];
		}
		this.now = options.now ?? Date.now;
		this.redactor = new Redactor(options.redaction);
		this.costEstimator = options.costEstimator;
		this.startedAt = this.now();
		if (options.metadata !== undefined) {
			if (!options.metadata || typeof options.metadata !== 'object' || Array.isArray(options.metadata)) {
				throw new TypeError('Trace metadata must be an object');
			}
			const sanitized = this.redactor.redactValue(options.metadata);
			this.metadata = cloneJson(sanitized as Record<string, unknown>, 'Trace metadata');
		}
	}

	begin(input?: unknown): this {
		if (this.closed) throw new Error('Trace is already finalized');
		if (this.begun) throw new Error('Trace has already started');
		this.begun = true;
		this.startedAt = this.now();
		if (input !== undefined) this.input = this.redactor.redactValue(input);
		return this;
	}

	record(type: string, data?: unknown, at?: number): TraceEvent {
		this.assertOpen();
		this.begun = true;
		const timestamp = this.timestamp(at);
		return this.append(type, data, timestamp);
	}

	recordAgentEvent(event: AgentEvent | ({ type: string } & Record<string, unknown>), at?: number): TraceEvent {
		this.assertOpen();
		if (!event || typeof event !== 'object' || typeof event.type !== 'string' || !event.type.trim()) {
			throw new TypeError('Agent event must be an object with a nonempty type');
		}
		this.begun = true;
		const timestamp = this.timestamp(at);
		const raw = event as unknown as Record<string, unknown>;
		this.accountAgentEvent(raw, timestamp);
		return this.append(event.type, raw, timestamp);
	}

	complete(output?: unknown, at?: number): TraceRecord {
		return this.finalize('completed', at, output, undefined);
	}

	fail(error: unknown, output?: unknown, at?: number): TraceRecord {
		return this.finalize('failed', at, output, errorMessage(error));
	}

	cancel(reason?: unknown, output?: unknown, at?: number): TraceRecord {
		return this.finalize('cancelled', at, output, reason === undefined ? 'Trace cancelled' : errorMessage(reason));
	}

	snapshot(): TraceRecord {
		const usage = formatUsage(this.totals);
		const record: TraceRecord = {
			schemaVersion: 1,
			id: this.id,
			...(this.name !== undefined ? { name: this.name } : {}),
			...(this.version !== undefined ? { version: this.version } : {}),
			...(this.parentId !== undefined ? { parentId: this.parentId } : {}),
			...(this.tags !== undefined ? { tags: [...this.tags] } : {}),
			status: this.status,
			startedAt: this.startedAt,
			...(this.finishedAt !== undefined ? { finishedAt: this.finishedAt } : {}),
			...(this.finishedAt !== undefined ? { durationMs: roundMs(this.finishedAt - this.startedAt) } : {}),
			...(this.input !== undefined ? { input: this.input } : {}),
			...(this.output !== undefined ? { output: this.output } : {}),
			...(this.error !== undefined ? { error: this.error } : {}),
			...(this.metadata !== undefined ? { metadata: this.metadata } : {}),
			events: this.events,
			usage: {
				requests: this.totals.requests,
				turns: this.totals.turns,
				toolCalls: this.totals.toolCalls,
				toolErrors: this.totals.toolErrors,
				usage,
				unpricedRequests: this.totals.unpricedRequests,
			},
			models: {},
			tools: {},
		};
		for (const [key, accumulator] of [...this.models.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			record.models[key] = {
				provider: accumulator.provider,
				model: accumulator.model,
				requests: accumulator.requests,
				turns: accumulator.turns,
				usage: formatUsage(accumulator),
				unpricedRequests: accumulator.unpricedRequests,
			};
		}
		for (const [key, tool] of [...this.tools.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			record.tools[key] = { ...tool };
		}
		return cloneJson(record, 'trace');
	}

	async save(store: TraceStore): Promise<TraceRecord> {
		const trace = this.snapshot();
		await store.save(trace);
		return trace;
	}

	toJSON(): TraceRecord {
		return this.snapshot();
	}

	private assertOpen(): void {
		if (this.closed) throw new Error('Trace is already finalized');
	}

	private timestamp(at?: number): number {
		const value = at ?? this.now();
		if (!Number.isFinite(value)) throw new RangeError('Trace event timestamp must be finite');
		return Math.trunc(value);
	}

	private append(type: string, data: unknown, timestamp: number): TraceEvent {
		if (typeof type !== 'string' || !type.trim()) throw new TypeError('Trace event type must be a nonempty string');
		const event: TraceEvent = {
			sequence: ++this.sequence,
			timestamp,
			type: type.trim(),
			...(data !== undefined ? { data: this.redactor.redactValue(data) } : {}),
		};
		this.events.push(event);
		return cloneJson(event, 'trace event');
	}

	private finalize(
		status: Exclude<TraceStatus, 'running'>,
		at: number | undefined,
		output: unknown,
		error: string | undefined,
	): TraceRecord {
		this.assertOpen();
		this.begun = true;
		if (output !== undefined) this.output = this.redactor.redactValue(output);
		if (error !== undefined) this.error = this.redactor.redactString(error);
		this.status = status;
		this.finishedAt = this.timestamp(at);
		this.closed = true;
		return this.snapshot();
	}

	private modelAccumulator(provider: string, model: string): ModelAccumulator {
		const key = modelKey(provider, model);
		let accumulator = this.models.get(key);
		if (!accumulator) {
			accumulator = { ...createAccumulator(), provider, model };
			this.models.set(key, accumulator);
		}
		return accumulator;
	}

	private toolAccumulator(toolName: string): ToolAccumulator {
		let tool = this.tools.get(toolName);
		if (!tool) {
			tool = { toolName, calls: 0, errors: 0, totalDurationMs: 0 };
			this.tools.set(toolName, tool);
		}
		return tool;
	}

	private accountAgentEvent(event: Record<string, unknown>, timestamp: number): void {
		const assistantMessage = event.message && typeof event.message === 'object' &&
			(event.message as { role?: unknown }).role === 'assistant'
			? event.message
			: undefined;
		if (event.type === 'message_end' && assistantMessage) {
			this.accountAssistantMessage(assistantMessage);
			this.assistantMessageEnds += 1;
		}
		if (event.type === 'turn_end') {
			if (assistantMessage && this.assistantMessageEnds === 0) {
				this.accountAssistantMessage(assistantMessage);
			}
			this.totals.turns += 1;
			const message = event.message as { provider?: unknown; model?: unknown } | undefined;
			if (message && typeof message === 'object') {
				const provider = typeof message.provider === 'string' ? message.provider : 'unknown';
				const model = typeof message.model === 'string' ? message.model : 'unknown';
				this.modelAccumulator(provider, model).turns += 1;
			}
		} else if (event.type === 'tool_execution_start') {
			const toolName = toolNameOf(event);
			const tool = this.toolAccumulator(toolName);
			tool.calls += 1;
			this.totals.toolCalls += 1;
			if (typeof event.toolCallId === 'string' && event.toolCallId) {
				this.toolStarts.set(event.toolCallId, { toolName, startedAt: timestamp });
			}
		} else if (event.type === 'tool_execution_end') {
			const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
			const started = toolCallId ? this.toolStarts.get(toolCallId) : undefined;
			if (toolCallId) this.toolStarts.delete(toolCallId);
			const toolName = started?.toolName ?? toolNameOf(event);
			const tool = this.toolAccumulator(toolName);
			if (!started) {
				tool.calls += 1;
				this.totals.toolCalls += 1;
			}
			if (started) tool.totalDurationMs += Math.max(0, timestamp - started.startedAt);
			if (event.isError === true) {
				tool.errors += 1;
				this.totals.toolErrors += 1;
			}
		} else if (event.type === 'agent_end' && this.assistantMessageEnds === 0 && Array.isArray(event.messages)) {
			for (const message of event.messages) this.accountAssistantMessage(message);
		}
	}

	private accountAssistantMessage(value: unknown): void {
		if (!value || typeof value !== 'object') return;
		const message = value as Partial<AssistantMessage>;
		if (message.role !== 'assistant' || this.accountedMessages.has(value)) return;
		this.accountedMessages.add(value);
		const provider = typeof message.provider === 'string' && message.provider ? message.provider : 'unknown';
		const model = typeof message.model === 'string' && message.model ? message.model : 'unknown';
		const rawUsage = message.usage as Usage | undefined;
		const usage = normalizeUsage(rawUsage);
		const modelAccumulator = this.modelAccumulator(provider, model);
		this.totals.requests += 1;
		modelAccumulator.requests += 1;
		addUsage(this.totals, usage);
		addUsage(modelAccumulator, usage);

		let cost = normalizeCost(rawUsage?.cost);
		if (!cost && this.costEstimator) {
			try {
				cost = normalizeCost(this.costEstimator({ provider, model }, { ...usage, ...(rawUsage?.cost ? { cost: rawUsage.cost } : {}) }));
			} catch {
				// Cost estimation is optional attribution and must not break tracing.
			}
		}
		if (cost) {
			addCost(this.totals, cost);
			addCost(modelAccumulator, cost);
		} else {
			this.totals.unpricedRequests += 1;
			modelAccumulator.unpricedRequests += 1;
		}
	}
}

export async function traceAgentRun(
	agent: TraceAgentLike,
	input: string | Message | Message[],
	options: TraceAgentRunOptions = {},
): Promise<TracedAgentRun> {
	if (!agent || typeof agent.run !== 'function') throw new TypeError('traceAgentRun requires an Agent-like object');
	const recorder = new TraceRecorder(options);
	recorder.begin(input);
	const events: AgentEvent[] = [];
	let messages: Message[] = [];
	try {
		for await (const event of agent.run(input, options.runOptions)) {
			events.push(event);
			const traceEvent = recorder.recordAgentEvent(event);
			options.onEvent?.(event, traceEvent);
			if (event.type === 'agent_end') messages = event.messages;
		}
		const lastAssistant = [...messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === 'assistant');
		const text = lastAssistant
			? lastAssistant.content
				.filter((block): block is TextContent => block.type === 'text')
				.map(block => block.text)
				.join('')
			: '';
		const stopReason = lastAssistant?.stopReason ?? 'stop';
		let trace: TraceRecord;
		if (stopReason === 'error') {
			trace = recorder.fail(lastAssistant?.errorMessage ?? 'Agent run failed', { text, stopReason });
		} else if (stopReason === 'aborted') {
			trace = recorder.cancel(lastAssistant?.errorMessage ?? 'Agent run aborted', { text, stopReason });
		} else {
			trace = recorder.complete({ text, stopReason });
		}
		return { trace, events, text };
	} catch (error) {
		recorder.fail(error, { text: '', stopReason: 'error' });
		throw error;
	}
}

export function traceMessages(trace: TraceRecord): Message[] {
	if (!trace || !Array.isArray(trace.events)) throw new TypeError('Invalid trace record');
	const messages: Message[] = [];
	for (const event of trace.events) {
		if (event.type !== 'message_end' || !event.data || typeof event.data !== 'object') continue;
		const data = event.data as Record<string, unknown>;
		const candidate = data.message && typeof data.message === 'object' ? data.message : data;
		const role = (candidate as { role?: unknown }).role;
		if (role === 'user' || role === 'assistant' || role === 'toolResult') {
			messages.push(cloneJson(candidate as Message, 'trace message'));
		}
	}
	return messages;
}

export async function* replayTrace(
	trace: TraceRecord,
	options: TraceReplayOptions = {},
): AsyncGenerator<TraceEvent> {
	if (!trace || !Array.isArray(trace.events)) throw new TypeError('Invalid trace record');
	const speed = options.speed ?? 0;
	if (!Number.isFinite(speed) || speed < 0) throw new RangeError('Trace replay speed must be a nonnegative number');
	let previousTimestamp = trace.events[0]?.timestamp ?? trace.startedAt;
	for (const event of trace.events) {
		if (options.signal?.aborted) throw options.signal.reason ?? new Error('Trace replay aborted');
		if (speed > 0 && event.timestamp > previousTimestamp) {
			await abortableDelay((event.timestamp - previousTimestamp) / speed, options.signal);
		}
		previousTimestamp = Math.max(previousTimestamp, event.timestamp);
		const replayed = cloneJson(event, 'trace event');
		const output = options.secretRefs
			? rehydrateSecretPlaceholders(replayed, options.secretRefs)
			: replayed;
		options.onEvent?.(output);
		yield output;
	}
}

function recordedAssistantMessages(trace: TraceRecord): AssistantMessage[] {
	if (!trace || !Array.isArray(trace.events)) throw new TypeError('Invalid trace record');
	const fromMessageEnd: AssistantMessage[] = [];
	const fallback: AssistantMessage[] = [];
	for (const event of trace.events) {
		if (!event.data || typeof event.data !== 'object') continue;
		const data = event.data as Record<string, unknown>;
		const message = data.message;
		if (!message || typeof message !== 'object' || (message as { role?: unknown }).role !== 'assistant') continue;
		if (event.type === 'message_end') fromMessageEnd.push(cloneJson(message as AssistantMessage, 'trace message'));
		else if (event.type === 'turn_end') fallback.push(cloneJson(message as AssistantMessage, 'trace message'));
	}
	const messages = fromMessageEnd.length > 0 ? fromMessageEnd : fallback;
	if (messages.length === 0) throw new Error('Trace contains no recorded assistant responses');
	return messages;
}

function makeReplayFailure(
	model: Model,
	reason: StopReason,
	errorText: string,
): AssistantMessage {
	return {
		role: 'assistant',
		content: [],
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: reason,
		errorMessage: errorText,
		timestamp: Date.now(),
	};
}

/** Create a provider that replays recorded assistant turns without calling a model endpoint. */
export function createTraceReplay(
	trace: TraceRecord,
	options: { name?: string; secretRefs?: Readonly<Record<string, string>> } = {},
): TraceReplayBundle {
	const responses = recordedAssistantMessages(trace);
	const name = options.name ?? 'trace-replay';
	if (typeof name !== 'string' || !name.trim()) throw new TypeError('Trace replay provider name must be nonempty');
	let cursor = 0;
	const provider: Provider = {
		name: name.trim(),
		stream: (model, _context, streamOptions) => {
			const stream = new AssistantMessageEventStream();
			const index = cursor;
			cursor += 1;
			queueMicrotask(() => {
				if (streamOptions?.signal?.aborted) {
					const aborted = makeReplayFailure(model, 'aborted', 'Trace replay aborted');
					stream.push({ type: 'error', reason: 'aborted', error: aborted });
					return;
				}
				const recorded = responses[index];
				if (!recorded) {
					const missing = makeReplayFailure(
						model,
						'error',
						`Trace replay exhausted after ${responses.length} recorded response(s)`,
					);
					stream.push({ type: 'error', reason: 'error', error: missing });
					return;
				}
				const message = options.secretRefs
					? rehydrateSecretPlaceholders(cloneJson(recorded, 'trace message'), options.secretRefs)
					: cloneJson(recorded, 'trace message');
				if (message.stopReason === 'error' || message.stopReason === 'aborted') {
					stream.push({ type: 'error', reason: message.stopReason, error: message });
				} else {
					stream.push({ type: 'done', reason: message.stopReason, message });
				}
			});
			return stream;
		},
	};
	const first = responses[0];
	const model: Model = {
		id: first.model || 'trace-replay',
		name: `Trace Replay (${first.model || 'recorded'})`,
		provider: name.trim(),
		api: 'trace-replay',
	};
	return {
		provider,
		model,
		reset() {
			cursor = 0;
		},
		remaining() {
			return Math.max(0, responses.length - cursor);
		},
	};
}

/** List named secret placeholders referenced by a stored trace. */
export function traceSecretRefs(trace: TraceRecord): string[] {
	const text = JSON.stringify(trace);
	const names = new Set<string>();
	for (const match of text.matchAll(/\{\{secret:([A-Za-z0-9_.-]+)\}\}/g)) names.add(match[1]);
	return [...names].sort();
}

export { Redactor } from './redaction.js';
export { rehydrateSecretPlaceholders } from './redaction.js';
export type { RedactionOptions } from './redaction.js';
export { FileTraceStore, InMemoryTraceStore } from './trace-store.js';
export type { TraceListFilter, TraceStore } from './trace-store.js';
