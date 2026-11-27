export interface TextContent {
	type: 'text';
	text: string;
}

export interface ThinkingContent {
	type: 'thinking';
	thinking: string;
	thinkingSignature?: string;
	redacted?: boolean;
}

export interface ImageContent {
	type: 'image';
	data: string;
	mimeType: string;
}

export interface FileContent {
	type: 'file';
	mime: string;
	filename: string;
	/** Data URL (data:mime;base64,...) or file:// URL for directories */
	url: string;
	source?: {
		type: 'file' | 'clipboard' | 'directory';
		path?: string;
		text?: { start: number; end: number; value: string };
	};
	metadata?: {
		sizeBytes?: number;
		width?: number;
		height?: number;
		durationMs?: number;
		files?: number;
	};
}

export interface ToolCall {
	type: 'toolCall';
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	thinkingSignature?: string;
}

export type StopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';

export interface UsageCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/**
	 * Prompt tokens billed at the uncached input rate. Providers whose reported
	 * `input` includes cached tokens (OpenAI) set this to `input - cacheRead`;
	 * providers that report cached tokens separately (Anthropic) leave it
	 * undefined, which means `input` is already uncached.
	 */
	inputUncached?: number;
	totalTokens: number;
	cost?: UsageCost;
}

export interface UserMessage {
	role: 'user';
	content: string | (TextContent | ImageContent | FileContent)[];
	timestamp: number;
	/** Arbitrary metadata for app/ui use. Ignored by LLM context. */
	metadata?: Record<string, unknown>;
}

export type ProviderErrorKind = 'api' | 'network' | 'timeout' | 'context_overflow' | 'auth' | 'configuration' | 'aborted' | 'unknown';

/**
 * Sanitized diagnostics for a failed provider request. This record is safe to persist in
 * application metadata, but raw response data must never be replayed into LLM history.
 */
export interface ProviderErrorDetails {
	kind: ProviderErrorKind;
	message: string;
	retryable: boolean;
	statusCode?: number;
	providerCode?: string;
	retryAfterMs?: number;
	responseHeaders?: Record<string, string>;
	responseBody?: string;
	responseBodyTruncated?: boolean;
	metadata?: Record<string, string>;
}

export interface ProviderErrorMetadata {
	error?: ProviderErrorDetails;
}

export interface AssistantMessage {
	role: 'assistant';
	content: (TextContent | ThinkingContent | ToolCall)[];
	provider: string;
	model: string;
	responseId?: string;
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	timestamp: number;
	/** Arbitrary metadata for app/ui use. Ignored by LLM context. */
	metadata?: Record<string, unknown>;
}

export interface ToolResultMessage<TDetails = unknown> {
	role: 'toolResult';
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent | FileContent)[];
	/** Typed tool-specific metadata (e.g. diff, truncation info). Ignored by LLM context. */
	details?: TDetails;
	isError: boolean;
	timestamp: number;
	/** Arbitrary metadata for app/ui use. Ignored by LLM context. */
	metadata?: Record<string, unknown>;
	provenance?: {
		blockedBy?: string;
		blockReason?: string;
		transformedBy?: string;
		retryCount?: number;
		hookDetails?: Record<string, unknown>;
	};
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export interface Tool {
	name: string;
	description: string;
	parameters: {
		type?: string;
		properties?: Record<string, unknown>;
		required?: string[];
		[key: string]: unknown;
	};
}

/**
 * A developer/context message that providers lower into their native format.
 * These never enter canonical history (`Context.messages`) or the stable system prompt.
 */
export interface ContextMessage {
	readonly role: 'developer';
	readonly content: string;
}

export interface Context {
	systemPrompt?: string | undefined;
	messages: Message[];
	tools?: Tool[];
	contextMessages?: readonly ContextMessage[];
}

export type AssistantMessageEvent =
	| { type: 'start'; partial: AssistantMessage }
	| { type: 'text_start'; contentIndex: number; partial: AssistantMessage }
	| { type: 'text_delta'; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: 'text_end'; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: 'thinking_start'; contentIndex: number; partial: AssistantMessage }
	| { type: 'thinking_delta'; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: 'thinking_end'; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: 'toolcall_start'; contentIndex: number; partial: AssistantMessage }
	| { type: 'toolcall_delta'; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: 'toolcall_end'; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| { type: 'done'; reason: StopReason; message: AssistantMessage }
	| { type: 'error'; reason: StopReason; error: AssistantMessage };

export interface StreamOptions {
	signal?: AbortSignal;
	apiKey?: string;
	headers?: Record<string, string>;
	maxTokens?: number;
	temperature?: number;
	/** Thinking/reasoning effort level. Provider-dependent; common values: none, low, medium, high, max. */
	thinkingEffort?: string;
	/** Ask a supporting provider to constrain output to JSON. Providers without support ignore it. */
	responseFormat?:
		| { type: 'json_object' }
		| { type: 'json_schema'; name: string; schema: Record<string, unknown>; strict?: boolean };
}

export interface ModelCost {
	/** USD per 1M tokens. */
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Rates that apply once the whole prompt crosses the threshold. */
	longContext?: {
		inputThreshold: number;
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
}

export interface Model {
	id: string;
	name: string;
	provider: string;
	api: string;
	baseUrl?: string;
	reasoning?: boolean;
	maxTokens?: number;
	/** Total prompt+completion window reported by the catalog or provider. */
	contextWindow?: number;
	/** Input modalities the model accepts. Omitted means text only. */
	input?: Array<'text' | 'image' | 'file'>;
	/** Supported reasoning effort values, when the model exposes them. */
	reasoningEfforts?: string[];
	/** Whether the model supports tool calling. Omitted means unknown. */
	tools?: boolean;
	/** Rate card for this model/provider; falls back to the pricing table when absent. */
	cost?: ModelCost;
	headers?: Record<string, string>;
}
