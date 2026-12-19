import type { AgentTool, ToolResult, ToolUpdateCallback } from './types.js';
import { errorResult } from './define-tool.js';

/** Keep the first tool from a trusted, ordered list of sources. */
export function uniqueTools<T extends { name: string }>(tools: readonly T[]): T[] {
	const names = new Set<string>();
	return tools.filter(tool => {
		const key = tool.name.toLowerCase();
		if (names.has(key)) return false;
		names.add(key);
		return true;
	});
}

export interface ToolInvocation {
	readonly name: string;
	readonly toolCallId: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
	readonly sessionId?: string;
}

export type Middleware<Request, Response> = (
	request: Request, next: () => Promise<Response>,
) => Promise<Response>;

/** Apply reusable request and response hooks. Each invocation gets its own single-use continuations. */
export function composeMiddleware<Request, Response>(
	middleware: readonly Middleware<Request, Response>[],
	handler: (request: Request) => Promise<Response>,
): (request: Request) => Promise<Response> {
	const chain = [...middleware];
	return async request => {
		const invoke = async (index: number): Promise<Response> => {
			const current = chain[index];
			if (!current) return handler(request);
			let used = false;
			return current(request, async () => {
				if (used) throw new Error('Middleware cannot call next twice');
				used = true;
				return invoke(index + 1);
			});
		};
		return invoke(0);
	};
}

export type ToolMiddleware<T = unknown> = Middleware<ToolInvocation, ToolResult<T>>;

/** An external executor. The local handler is never invoked when an adapter is configured. */
export interface ToolSandbox<T = unknown> {
	execute(call: ToolInvocation, onUpdate?: ToolUpdateCallback<T>): Promise<ToolResult<T>>;
}

export interface ToolPolicy<T = unknown> {
	/** Return true to authorize, false or a reason string to deny. Missing responses fail closed. */
	approve?: (call: ToolInvocation) => boolean | string | Promise<boolean | string>;
	middleware?: readonly ToolMiddleware<T>[];
	sandbox?: ToolSandbox<T>;
	/** Combined UTF-8 text and base64 image payload limit, per result or update. Details stay app-side. */
	maxOutputBytes?: number;
}

function bound<T>(result: ToolResult<T>, limit?: number): ToolResult<T> {
	if (limit === undefined) return result;
	const encoder = new TextEncoder();
	const size = result.content.reduce((sum, part) =>
		sum + (part.type === 'text' ? encoder.encode(part.text).length : part.data.length), 0);
	if (size <= limit) return result;
	const marker = limit >= 11 ? '[truncated]' : '.'.repeat(Math.min(3, limit));
	const content: ToolResult<T>['content'] = [];
	let room = limit - marker.length;
	for (const block of result.content) {
		if (room === 0) break;
		if (block.type === 'image') {
			if (block.data.length > room) break;
			content.push(block);
			room -= block.data.length;
		} else {
			const bytes = encoder.encode(block.text);
			if (bytes.length > room) {
				const buffer = new Uint8Array(room);
				const { written } = encoder.encodeInto(block.text, buffer);
				if (written) content.push({ type: 'text', text: new TextDecoder().decode(buffer.subarray(0, written)) });
				break;
			}
			content.push(block);
			room -= bytes.length;
		}
	}
	if (marker) content.push({ type: 'text', text: marker });
	return { ...result, content };
}

const guardedExecutors = new WeakSet<object>();

/** Wrap a tool after schema preparation. Middleware runs in registration order and unwinds in reverse. */
export function withToolPolicy<T>(tool: AgentTool<T>, policy: ToolPolicy<T>): AgentTool<T> {
	const { approve, sandbox, maxOutputBytes } = policy;
	if (maxOutputBytes !== undefined && (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1)) {
		throw new RangeError('maxOutputBytes must be a positive integer');
	}
	if (sandbox && guardedExecutors.has(tool.execute)) {
		throw new Error('Configure the sandbox on the innermost policy to preserve inherited restrictions');
	}
	const chain = [...(policy.middleware ?? [])];
	const guarded: AgentTool<T> = {
		...tool,
		async execute(toolCallId, args, signal, onUpdate, context) {
			signal?.throwIfAborted();
			const call = { name: tool.name, toolCallId, args, signal, sessionId: context?.sessionId };
			const update = onUpdate && ((partial: ToolResult<T>) => onUpdate(bound(partial, maxOutputBytes)));
			const invoke = composeMiddleware(chain, async () => {
				signal?.throwIfAborted();
				if (approve) {
					const decision = await approve(call);
					if (decision !== true) return { ...errorResult<T>(typeof decision === 'string' && decision ? decision : 'Permission denied'), denied: true };
				}
				signal?.throwIfAborted();
				if (sandbox) return sandbox.execute(call, update);
				return tool.execute(toolCallId, args, signal, update, context);
			});
			return bound(await invoke(call), maxOutputBytes);
		},
	};
	guardedExecutors.add(guarded.execute);
	return guarded;
}

export interface LazyTool {
	name: string;
	description: string;
	load: () => AgentTool | Promise<AgentTool>;
}

/** Per-host registry. Discover metadata without loading tools and resolve only the selected subset. */
export class ToolRegistry {
	private readonly entries = new Map<string, LazyTool>();
	private readonly pending = new Map<string, Promise<AgentTool>>();

	constructor(tools: readonly AgentTool[] = []) {
		for (const tool of tools) this.register(tool);
	}

	register(tool: AgentTool): this {
		return this.registerLazy({ name: tool.name, description: tool.description, load: () => tool });
	}

	registerLazy({ name, description, load }: LazyTool): this {
		const key = name.toLowerCase();
		if (!name.trim() || name !== name.trim()) throw new Error('Expected a nonempty, trimmed tool name');
		if (this.entries.has(key)) throw new Error('Duplicate tool: ' + name);
		this.entries.set(key, { name, description, load });
		return this;
	}

	discover(query = ''): Pick<LazyTool, 'name' | 'description'>[] {
		const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
		return Array.from(this.entries.values(), ({ name, description }) => ({ name, description }))
			.filter(item => terms.every(term => (item.name + ' ' + item.description).toLowerCase().includes(term)));
	}

	async load(name: string): Promise<AgentTool> {
		const key = name.toLowerCase();
		const entry = this.entries.get(key);
		if (!entry) throw new Error('Unknown tool: ' + name);
		const cached = this.pending.get(key);
		if (cached) return cached;
		const request = Promise.resolve().then(() => entry.load()).then(tool => {
			if (tool.name !== entry.name || typeof tool.execute !== 'function') throw new Error('Invalid tool loader for ' + name);
			return tool;
		}).catch(error => {
			this.pending.delete(key);
			throw error;
		});
		this.pending.set(key, request);
		return request;
	}

	async resolve(names?: readonly string[]): Promise<AgentTool[]> {
		const keys = names ? names.map(name => name.toLowerCase()) : this.entries.keys();
		return Promise.all(Array.from(new Set(keys), key => this.load(key)));
	}
}

/**
 * Transport-neutral MCP boundary. The client owns transport, authentication, JSON Schema validation,
 * cancellation propagation and MCP result decoding; Spectra owns tool naming, policy hooks and output limits.
 */
export interface McpToolClient {
	listTools(signal?: AbortSignal): Promise<{ tools: readonly { name: string; description?: string; inputSchema: Record<string, unknown> }[] }>;
	callTool(request: { name: string; arguments: Record<string, unknown> }, signal?: AbortSignal): Promise<ToolResult>;
}

/**
 * Discover MCP tools and map them into Agent tools. Input/output schema validation remains owned by
 * the MCP client and server; this adapter forwards the advertised schema and the call signal unchanged.
 */
export async function toolsFromMcp(
	client: McpToolClient,
	options: { prefix?: string; policy?: ToolPolicy; signal?: AbortSignal } = {},
): Promise<AgentTool[]> {
	options.signal?.throwIfAborted();
	const { tools } = await (options.signal ? client.listTools(options.signal) : client.listTools());
	options.signal?.throwIfAborted();
	const registry = new ToolRegistry();
	for (const { name, description, inputSchema } of tools) {
		const tool: AgentTool = {
			name: (options.prefix ?? '') + name,
			description: description ?? name,
			parameters: inputSchema,
			execute: (_id, args, signal) => client.callTool({ name, arguments: args }, signal),
		};
		registry.register(options.policy ? withToolPolicy(tool, options.policy) : tool);
	}
	return registry.resolve();
}
