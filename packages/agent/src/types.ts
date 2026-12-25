import type {
	Message,
	AssistantMessage,
	AssistantMessageEvent,
	ToolCall,
	ToolResultMessage,
	TextContent,
	ImageContent,
	Model,
	Context,
	ContextMessage,
	StreamOptions,
	StopReason,
	Tool,
	Usage,
} from '@mohanscodex/spectra-ai';
import type { ZodType } from 'zod';
import type { RunBudget, RunLimits } from './limits.js';
import type { CacheReuseMetrics } from './compaction.js';
export type { Context, ContextMessage } from '@mohanscodex/spectra-ai';

/** Schema accepted by structured generation. */
export type StructuredSchema<T = unknown> = ZodType<T>;
export interface AgentTool<TDetails = unknown> {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	promptGuidelines?: string[];
	prepareArguments?: (args: unknown) => Record<string, unknown>;
	execute: (
		toolCallId: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: ToolUpdateCallback<TDetails>,
		context?: { sessionId?: string },
	) => Promise<ToolResult<TDetails>>;
}

export interface ToolResult<TDetails = unknown> {
	/** A policy decision, distinct from an ordinary execution error. */
	denied?: boolean;
	content: (TextContent | ImageContent)[];
	details?: TDetails;
	isError?: boolean;
}

export type ToolUpdateCallback<TDetails = unknown> = (partial: ToolResult<TDetails>) => void;

export type ToolExecutionMode = 'sequential' | 'parallel';

export type AgentQueueMode = 'all' | 'one-at-a-time';

export interface BeforeToolCallContext {
	assistantMessage: AssistantMessage;
	toolCall: ToolCall;
	args: Record<string, unknown>;
	context: Context;
}

export interface AfterToolCallContext {
	assistantMessage: AssistantMessage;
	toolCall: ToolCall;
	args: Record<string, unknown>;
	result: ToolResult;
	isError: boolean;
	context: Context;
}

export interface BeforeToolCallResult {
	block?: boolean;
	reason?: string;
	transform?: {
		modifiedArgs: Record<string, unknown>;
	};
}

export interface AfterToolCallResult {
	content?: (TextContent | ImageContent)[];
	isError?: boolean;
}

export type ProvenanceDetailLevel = 'none' | 'hash' | 'redacted' | 'full';

export interface ProvenanceConfig {
	/** Enabled by default. Disables all automatic provenance/audit capture when false. */
	enabled?: boolean;
	/** Emit durable audit events. Defaults to true when provenance is enabled. */
	audit?: boolean;
	/** Attach provenance directly to affected messages. Defaults to true when provenance is enabled. */
	messageProvenance?: boolean;
	/** Controls how much tool argument/result data may be recorded. Defaults to "hash". */
	includeArgs?: ProvenanceDetailLevel;
	/** Full context diffs are off by default; hashes/counts are recorded instead. */
	includeContextDiff?: boolean;
}

export type AgentEvent =
	| { type: 'agent_start' }
	| { type: 'agent_end'; messages: Message[]; paused?: boolean }
	| { type: 'turn_start' }
	| { type: 'turn_end'; message: AssistantMessage; toolResults: ToolResultMessage[]; cacheReuse?: CacheReuseMetrics }
	| { type: 'message_start'; message: Message }
	| { type: 'message_update'; message: AssistantMessage; assistantMessageEvent: AssistantMessageEvent }
	| { type: 'message_end'; message: Message }
	| { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
	| { type: 'tool_execution_update'; toolCallId: string; toolName: string; args: unknown; partialResult: ToolResult }
	| { type: 'tool_execution_end'; toolCallId: string; toolName: string; result: ToolResult; isError: boolean }
	| {
			type: 'safety';
			kind: 'repetition' | 'output_bloat';
			severity: 'warning' | 'interrupt';
			message: string;
			details: Record<string, unknown>;
	  }
	| { type: 'audit'; eventType: string; details: Record<string, unknown>; timestamp: number };

export type AgentEventListener = (event: AgentEvent, signal?: AbortSignal) => Promise<void> | void;

export interface AgentState {
	systemPrompt?: string;
	model: Model;
	messages: Message[];
	isStreaming: boolean;
	streamingMessage?: AssistantMessage;
	pendingToolCalls: ReadonlySet<string>;
	errorMessage?: string;
}

export interface RetryContext {
	error: Error;
	attempt: number;
	delay: number;
}

export interface RetryDecision {
	shouldRetry?: boolean;
	delay?: number;
}


export interface AgentRuntimeConfig {
	model: Model | string;
	systemPrompt?: string;
	/** Alias for systemPrompt. Explicit systemPrompt wins. */
	instructions?: string;
	tools?: readonly AgentTool[];
	maxTurns?: number;
	/** Shared run ledger, or per-run limits applied to turns, attempts, tool calls, tokens, cost and time. */
	budget?: RunBudget | RunLimits;
	toolExecution?: ToolExecutionMode;
	streamOptions?: StreamOptions;
	contextMessages?: readonly ContextMessage[];
	safety?: SafetyConfig;
}
export interface BeforeModelCallContext {
	readonly model: Model;
	readonly systemPrompt?: string;
	readonly messages: readonly Message[];
	readonly tools: readonly Tool[];
	readonly iteration: number;
	readonly contextMessages?: readonly ContextMessage[];
}
export interface BeforeModelCallResult {
	messages?: Message[];
	contextMessages?: readonly ContextMessage[];
}
export interface RepetitionSafetyConfig {
	/** `false` disables detection, `'warn'` emits without stopping, `true` stops the turn. */
	enabled?: boolean | 'warn';
	/** Consecutive identical units required to fire. Default 4. */
	minRepeats?: number;
	/** Minimum unit length in characters. Default 24. */
	minUnitChars?: number;
}

export interface OutputBloatSafetyConfig {
	/** Emit a warning when a tool result reaches this many bytes. Default 50000. */
	warnBytes?: number;
	/** Opt in to keeping inline tool text within this many bytes; unset or 0 leaves output unchanged. */
	truncateBytes?: number;
}

export interface SafetyConfig {
	repetition?: boolean | 'warn' | RepetitionSafetyConfig;
	outputBloat?: OutputBloatSafetyConfig;
}

export interface AgentConfig {
	context?: { compaction?: boolean | import('./compaction.js').CompactionOptions };
	/** Opt in to request-only recall. True uses a private in-memory store. */
	memory?: boolean | import('./memory.js').AgentMemoryOptions;
	sessionId?: string;
	model: Model | string;
	systemPrompt?: string;
	/** Alias for systemPrompt. Explicit systemPrompt wins. */
	instructions?: string;
	tools?: readonly AgentTool[];
	maxTurns?: number;
	/** Shared run ledger, or per-run limits applied to turns, attempts, tool calls, tokens, cost and time. */
	budget?: RunBudget | RunLimits;
	toolExecution?: ToolExecutionMode;
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	transformContext?: (messages: Message[], signal?: AbortSignal) => Promise<Message[]>;
	beforeModelCall?: (context: BeforeModelCallContext, signal?: AbortSignal) => Promise<BeforeModelCallResult | void>;
	convertToLlm?: (messages: Message[]) => Message[] | Promise<Message[]>;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	streamOptions?: StreamOptions;
	steeringMode?: AgentQueueMode;
	followUpMode?: AgentQueueMode;
	maxRetryDelayMs?: number;
	onRetry?: (context: RetryContext) => RetryDecision | void;
	provenance?: boolean | ProvenanceConfig;
	contextMessages?: readonly ContextMessage[];
	safety?: SafetyConfig;
}

/** Collected result of one non-streaming agent run. */
export interface AgentGenerateResult {
	/** Text of the final assistant turn. */
	text: string;
	/** Full transcript after the run. */
	messages: Message[];
	toolCalls: ToolCall[];
	toolResults: ToolResultMessage[];
	usage: Usage;
	/** Prompt-cache reuse measured from the aggregate run usage. */
	cacheReuse?: CacheReuseMetrics;
	stopReason: StopReason;
	errorMessage?: string;
}

/** Per-run overrides. They apply to one call and are not persisted on the agent. */
export interface AgentRunOptions {
	signal?: AbortSignal;
	/** Turn cap for this run; overrides the constructor value. */
	maxTurns?: number;
	/** Shared ledger for this run. Overrides AgentConfig.budget while this run is active. */
	budget?: RunBudget;
	/** Request-only developer context appended after `config.contextMessages`. */
	contextMessages?: readonly ContextMessage[];
	/** Stream options merged over `config.streamOptions` for this run only. */
	streamOptions?: StreamOptions;
}

export interface AgentGenerateOptions<T = unknown> extends AgentRunOptions {
	/** Validate the final text as JSON matching this schema and return it as `object`. */
	schema?: ZodType<T>;
	/** Repair attempts after invalid JSON or a schema miss. Default 1. */
	schemaRetries?: number;
	/** Request OpenAI strict JSON-schema decoding. Off by default; requires an object schema with no optional properties. */
	schemaStrict?: boolean;
}

export interface AgentStructuredResult<T> extends AgentGenerateResult {
	/** Parsed and validated `schema` value. */
	object: T;
}
