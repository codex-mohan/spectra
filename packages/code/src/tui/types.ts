import type { PromptAttachment } from './prompt-bar.js';

export type ContentBlock =
	| { type: 'text'; content: string }
	| { type: 'thinking'; content: string }
	| { type: 'toolCall'; name: string; args: string };

export type TodoStatus = 'pending' | 'in_progress' | 'done' | 'dropped';

export interface TodoTask {
	id: string;
	title: string;
	status: TodoStatus;
	priority?: 'high' | 'medium' | 'low';
}

export interface TodoPhase {
	id: string;
	title: string;
	tasks: TodoTask[];
}

export interface TodoState {
	phases: TodoPhase[];
}

/** Patch: records which files changed during an agent turn and the pre-edit tree hash. */
export interface Patch {
	hash: string;
	files: string[];
}
export interface PendingQueueMessage {
	/** Stable UI-only id for this transient queued message */
	id: string;
	content: string;
}


export interface ChatMessage {
	/** Unique identifier for this message */
	id: string;
	/** The role of the message sender */
	role: 'user' | 'assistant' | 'tool' | 'error';
	content: string;
	/** Optional structured content blocks for the message */
	blocks?: ContentBlock[];
	/** Additional metadata for the message */
	meta?: string;
	/** Persisted message metadata (background completion, turn config, patches). */
	metadata?: Record<string, unknown>;
	/** System-injected note rendered compactly (late diagnostics). */
	hiddenSystem?: boolean;
	/** Whether the message is being streamed */
	streaming?: boolean;
	/** Stable identity and structured arguments for a tool invocation. */
	toolCallId?: string;
	toolName?: string;
	toolArguments?: Record<string, unknown>;
	/** True after the provider finishes emitting the tool arguments. */
	toolArgumentsComplete?: boolean;
	/** True after execution begins and before its final result arrives. */
	toolExecutionStarted?: boolean;
	/** Structured details returned by the tool for specialized transcript rendering. */
	toolDetails?: Record<string, unknown>;
	/** The model used for this message */
	model?: string;
	/** Attachments for user messages */
	attachments?: PromptAttachment[];
	/** Turn status — set when the assistant turn completes/interrupts/errors */
	turnStatus?: 'completed' | 'interrupted' | 'error';
	/** Human-readable reason for an interrupted or failed turn. */
	turnReason?: string;
	/** Turn duration in milliseconds */
	turnDurationMs?: number;
	/** Token usage reported by the provider for this assistant message. */
	turnTokens?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	/** Aggregated usage for the whole user turn, attached to the final assistant message. */
	turnTotals?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	/** Exit code for shell tool results (structured, no regex parsing needed) */
	exitCode?: number;
	/** Whether a tool result reported an error */
	toolError?: boolean;
	/** Shell tool wall time in milliseconds */
	wallTimeMs?: number;
	/** Shell tool timeout in milliseconds */
	timeoutMs?: number;
	/** Agent that generated this message */
	agent?: string;
	/** Child session id produced by a task tool call (for view switching) */
	childSessionId?: string;
	/** True when the task was spawned in the background (returns immediately) */
	background?: boolean;
	/** Hierarchical todo state rendered inline for todo tool results */
	todoState?: TodoState;
	/** Images returned by a tool (browser screenshots). */
	images?: Array<{ mimeType: string; data: string }>;
}
