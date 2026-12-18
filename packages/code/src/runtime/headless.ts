import { createCodingSession } from './session.js';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { getPricingStatus, initProviders, type Message } from '@mohanscodex/spectra-ai';
import { loadConfig } from '../services/config.js';
import { loadAgentCatalog } from '../agents/index.js';
import { assembleWorkspaceTools, createWorkspaceSecurity } from '../tools/index.js';
import { loadContext } from '../services/context.js';
import { assembleCodingAgentConfig, resolveCodingModel, resolveCodingModelReference } from './assembly.js';
import { getAuthKey } from '../tui/utils/model-config.js';
import { SessionStore } from '../services/session-store.js';
import { AgentRegistry } from '../agents/registry.js';
import { connectServer, disconnectServer, getConnectedServer } from '../integrations/mcp/index.js';

export interface HeadlessRunOptions {
	input: string;
	workspace?: string;
	agent?: string;
	model?: string;
	reasoningEffort?: string;
	maxTimeMs?: number;
	maxTurns?: number;
	maxCost?: number;
	sessionId?: string;
	format?: 'text' | 'jsonl';
}

export type HeadlessRunResult = { status: 'completed' | 'denied' | 'error' | 'interrupted' | 'budget_exhausted'; text?: string; error?: string; turns?: number; sessionId?: string };
export interface HeadlessRunDependencies {
	execute?: (options: HeadlessRunOptions, signal: AbortSignal) => AsyncIterable<Record<string, unknown>>;
	signal?: AbortSignal;
	onEvent?: (event: Record<string, unknown>) => void;
	onSession?: (sessionId: string) => void;
}
export interface HeadlessIO { stdin?: AsyncIterable<string | Uint8Array>; stdout?: { write(s: string): unknown }; stderr?: { write(s: string): unknown }; signal?: AbortSignal }

export async function* createAgentEvents(options: HeadlessRunOptions, signal: AbortSignal): AsyncIterable<Record<string, unknown>> {
	signal.throwIfAborted();
	await initProviders();
	const cwd = realpathSync(resolve(options.workspace ?? process.cwd()));
	const config = loadConfig(cwd);
	const catalog = await loadAgentCatalog(cwd);
	signal.throwIfAborted();
	const agentName = options.agent ?? config.agent ?? 'build';
	const role = catalog.definitions[agentName];
	if (!role) throw new Error('Unknown agent: ' + agentName);
	const { provider, model: modelId } = resolveCodingModelReference(
		options.model ?? config.model ?? 'anthropic/claude-sonnet-4-20250514', config.provider);
	const custom = config.providers?.[provider];
	const store = new SessionStore();
	const owned: string[] = [];
	try {
		const saved = options.sessionId ? store.get(options.sessionId) : null;
		if (options.sessionId && !saved) throw new Error('Resume session not found: ' + options.sessionId);
		if (saved && (!saved.directory || realpathSync(saved.directory) !== cwd || saved.agent !== agentName ||
			saved.model !== modelId || saved.provider !== provider)) {
			throw new Error('Resume session workspace, agent, or model does not match the selected runtime.');
		}
		const effort = options.reasoningEffort ?? saved?.thinkingEffort ?? (role.thinkingLevel === 'off' ? 'none' : role.thinkingLevel);
		const session = saved ?? store.create({ title: options.input.slice(0, 80), agent: agentName, model: modelId,
			provider, thinkingEffort: effort, directory: cwd });
		const model = resolveCodingModel(provider, modelId, custom, session.id, effort);
		const { contextWindow } = model;
		let spend = 0;
		const charge = (message: Message, prior = false) => {
			if (options.maxCost === undefined || message.role !== 'assistant' ||
				message.stopReason === 'error' || message.stopReason === 'aborted') return;
			const cost = message.usage.cost?.total;
			if (!message.usage.totalTokens || cost === undefined || !Number.isFinite(cost) ||
				(cost === 0 && getPricingStatus(model) === 'unknown')) {
				throw new HeadlessBudgetError('Cannot enforce --max-cost without priced usage.');
			}
			spend += cost;
			const pending = prior || message.content.some(block => block.type === 'toolCall');
			if (spend > options.maxCost || (pending && spend === options.maxCost)) {
				throw new HeadlessBudgetError('Cost limit reached ($' + spend + ').');
			}
		};
		for (const message of session.messages) charge(message, true);
		if (options.maxCost !== undefined && getPricingStatus(model) === 'unknown') {
			throw new HeadlessBudgetError('Cannot enforce --max-cost without model pricing.');
		}
		const security = createWorkspaceSecurity(cwd);
		security.setListener(request => security.respondToRequest(request.id, { action: 'deny' }));
		signal.throwIfAborted();
		for (const server of config.mcp ?? []) {
			if (server.enabled === false || getConnectedServer(server.name)) continue;
			try {
				await connectServer(server, signal);
				owned.push(server.name);
			} catch (error) {
				signal.throwIfAborted();
				console.error('MCP connection failed:', server.name, error);
			}
		}
		const registryConfig = { model, getApiKey: getAuthKey, safety: config.safety, catalog, cwd,
			parentRoles: [role], thinkingEffort: effort };
		const pool = await assembleWorkspaceTools(security, registryConfig, agentName, store, session.id);
		signal.throwIfAborted();
		const context = loadContext(cwd, { model: modelId, provider, references: config.references, sessionStartedAt: new Date(session.created) });
		const agentConfig = assembleCodingAgentConfig({ context, tools: pool, contextWindow, provider,
			rolePrompt: role.prompt, model, cwd, memory: config.memory, getApiKey: getAuthKey, safety: config.safety,
			thinkingEffort: effort, maxTurns: options.maxTurns ?? role.maxTurns });
		const agent = createCodingSession(agentConfig, { sessionId: session.id, history: session.messages });
		AgentRegistry.setConfig(registryConfig);
		yield { type: 'session_start', sessionId: session.id };
		// The SDK awaits subscribers before dispatching tools or beginning another turn.
		let failure: unknown;
		const unsubscribe = agent.subscribe(event => {
			try {
				if (event.type === 'message_end') {
					session.messages.push(event.message);
					store.save(session);
					charge(event.message);
				}
				if (event.type === 'tool_execution_end' && event.isError && isDenied(event.result)) agent.abort();
			} catch (error) {
				failure = error;
				agent.abort();
			}
		});
		try {
			for await (const event of agent.run(options.input, { signal })) {
				if (failure) throw failure;
				yield event as unknown as Record<string, unknown>;
			}
			if (failure) throw failure;
			if (agent.errorMessage?.startsWith('Reached turn limit')) throw new HeadlessBudgetError(agent.errorMessage);
			if (agent.errorMessage) throw new Error(agent.errorMessage);
		} finally {
			unsubscribe();
		}
	} finally {
		store.close();
		await Promise.allSettled(owned.map(name => disconnectServer(name)));
	}
}

function isDenied(result: unknown) {
	return (result as { denied?: boolean } | undefined)?.denied === true;
}

class HeadlessBudgetError extends Error { readonly status = 'budget_exhausted'; }

export async function runHeadless(options: HeadlessRunOptions, deps: HeadlessRunDependencies = {}): Promise<HeadlessRunResult> {
	if (!options.input.trim()) return { status: 'error', error: 'Input is required.' };
	const controller = new AbortController();
	const externalSignal = deps.signal;
	const abort = () => controller.abort();
	if (externalSignal?.aborted) return { status: 'interrupted' };
	else externalSignal?.addEventListener('abort', abort, { once: true });
	const timeout = options.maxTimeMs ? setTimeout(abort, options.maxTimeMs) : undefined;
	let sessionId: string | undefined;
	try {
		let text = '', turns = 0;
		for await (const event of (deps.execute ?? createAgentEvents)(options, controller.signal)) {
			if (event.type === 'session_start' && typeof event.sessionId === 'string') { sessionId = event.sessionId; deps.onSession?.(sessionId); continue; }
			deps.onEvent?.(event);
			if (event.type === 'turn_start') turns++;
			if (event.type === 'message_update' && (event.assistantMessageEvent as { type?: string; delta?: string } | undefined)?.type === 'text_delta') text += (event.assistantMessageEvent as { delta?: string }).delta ?? '';
			if (event.type === 'tool_execution_end' && event.isError) {
				const detail = String((event.result as { content?: Array<{ text?: string }> } | undefined)?.content?.map(c => c.text ?? '').join('') ?? 'Tool failed');
				if (isDenied(event.result)) return { status: 'denied', text, turns, sessionId, error: detail };
			}
			if (event.type === 'message_end' && event.message && typeof event.message === 'object' && 'stopReason' in event.message) {
				const message = event.message as { stopReason?: string; errorMessage?: string };
				if (message.stopReason === 'error') return { status: 'error', text, turns, sessionId, error: message.errorMessage ?? 'Provider returned an error.' };
				if (message.stopReason === 'aborted') return { status: 'interrupted', text, turns, sessionId };
			}
			if (controller.signal.aborted) return { status: 'interrupted', text, turns, sessionId };
		}
		return { status: controller.signal.aborted ? 'interrupted' : 'completed', text, turns, sessionId };
	} catch (error) { return { status: controller.signal.aborted ? 'interrupted' : error instanceof HeadlessBudgetError ? 'budget_exhausted' : 'error', sessionId, error: error instanceof Error ? error.message : String(error) }; }
	finally { if (timeout) clearTimeout(timeout); externalSignal?.removeEventListener('abort', abort); }
}

export async function runHeadlessCli(args: HeadlessRunOptions, io: HeadlessIO = {}, deps: HeadlessRunDependencies = {}): Promise<number> {
	const stdout = io.stdout ?? process.stdout, stderr = io.stderr ?? process.stderr;
	const options = { ...args };
	const stdin = io.stdin ?? (process.stdin.isTTY ? undefined : process.stdin);
	if (!options.input && stdin) {
		const decoder = new TextDecoder();
		for await (const chunk of stdin) options.input += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
		options.input += decoder.decode();
	}
	if (!options.input.trim() || [options.maxTimeMs, options.maxTurns, options.maxCost].some(n => n !== undefined && (!Number.isFinite(n) || n <= 0)) ||
		(options.maxTurns !== undefined && !Number.isSafeInteger(options.maxTurns)) ||
		(options.maxTimeMs ?? 0) > 2147483647 ||
		[options.sessionId, options.model, options.workspace, options.agent, options.reasoningEffort].some(v => v !== undefined && (typeof v !== 'string' || !v.trim()))) {
		const error = 'Invalid arguments or missing input.';
		if (options.format === 'jsonl') stdout.write(JSON.stringify({ version: 1, type: 'terminal', status: 'error', error }) + '\n');
		stderr.write(error + '\n');
		return 2;
	}
	const localAbort = new AbortController();
	const signal = io.signal ?? localAbort.signal;
	const onSigint = () => localAbort.abort();
	if (!io.signal) process.once('SIGINT', onSigint);
	try {
		const result = await runHeadless(options, { ...deps, signal, onEvent: options.format === 'jsonl' ? event => stdout.write(JSON.stringify({ version: 1, type: 'event', event }) + '\n') : deps.onEvent });
		if (options.format === 'jsonl') stdout.write(JSON.stringify({ version: 1, type: 'terminal', ...result }) + '\n');
		else if (result.text) stdout.write(result.text + '\n');
		if (result.error) stderr.write(result.error + '\n');
		return result.status === 'completed' ? 0 : result.status === 'interrupted' ? 130 : 1;
	} finally {
		if (!io.signal) process.removeListener('SIGINT', onSigint);
	}
}
