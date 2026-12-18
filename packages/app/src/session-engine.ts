import type { Message, StreamOptions, Usage, ToolCall, ToolResultMessage, StopReason } from '@mohanscodex/spectra-ai';
import type { AgentEvent, AgentConfig } from '@mohanscodex/spectra-agent';
import { Agent, parseStructuredOutput } from '@mohanscodex/spectra-agent';
import type {
	Session,
	SessionEngineConfig,
	SessionEngineResult,
	SessionRunOptions,
	EngineLifecycle,
	EngineEvent,
	RateLimiter,
	ConnectionBridge,
	HealthStatus,
	MessageEntry,
	SessionConfig,
} from './types.js';

interface ActiveSession {
	session: Session;
	agent: Agent;
	startTime: number;
	abortController: AbortController;
}

function isMessageEntry(entry: Session['entries'][number]): entry is MessageEntry {
	return entry.type === 'message';
}

function summarizeMessages(messages: readonly Message[]): {
	text: string;
	usage: Usage;
	toolCalls: ToolCall[];
	toolResults: ToolResultMessage[];
	stopReason: StopReason;
	errorMessage?: string;
} {
	const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	const toolCalls: ToolCall[] = [];
	const toolResults: ToolResultMessage[] = [];
	let finalAssistant: Extract<Message, { role: 'assistant' }> | undefined;
	for (const message of messages) {
		if (message.role === 'assistant') {
			finalAssistant = message;
			usage.input += message.usage.input;
			usage.output += message.usage.output;
			usage.cacheRead += message.usage.cacheRead;
			usage.cacheWrite += message.usage.cacheWrite;
			usage.totalTokens += message.usage.totalTokens;
			toolCalls.push(...message.content.filter((content): content is ToolCall => content.type === 'toolCall'));
		} else if (message.role === 'toolResult') {
			toolResults.push(message);
		}
	}
	const text = finalAssistant
		? finalAssistant.content
			.filter((content): content is Extract<typeof content, { type: 'text' }> => content.type === 'text')
			.map((content) => content.text)
			.join('')
		: '';
	return {
		text,
		usage,
		toolCalls,
		toolResults,
		stopReason: finalAssistant?.stopReason ?? 'stop',
		...(finalAssistant?.errorMessage ? { errorMessage: finalAssistant.errorMessage } : {}),
	};
}

function splitSessionArgs<T>(
	first?: string | SessionRunOptions<T>,
	second?: SessionRunOptions<T>,
): { sessionId?: string; options: SessionRunOptions<T> } {
	if (typeof first === 'string') return { sessionId: first, options: second ?? {} };
	if (first === undefined) return { options: second ?? {} };
	return { options: first };
}

export class SessionEngine {
	private config: SessionEngineConfig;
	private activeSessions = new Map<string, ActiveSession>();
	private _lifecycle: EngineLifecycle = 'stopped';
	private _startTime = 0;
	private bridge?: ConnectionBridge;

	constructor(config: SessionEngineConfig) {
		this.config = {
			maxConcurrentSessions: 100,
			sessionTimeoutMs: 300000,
			engineId: `engine-${Math.random().toString(36).slice(2, 10)}`,
			...config,
		};
	}

	get lifecycle(): EngineLifecycle {
		return this._lifecycle;
	}

	get activeSessionCount(): number {
		return this.activeSessions.size;
	}

	attachBridge(bridge: ConnectionBridge): void {
		this.bridge = bridge;
	}

	start(): void {
		if (this._lifecycle === 'running') return;
		this._lifecycle = 'running';
		this._startTime = Date.now();
		this.emit('engine_start', { engineId: this.config.engineId });
	}

	async stop(drain = true): Promise<void> {
		this._lifecycle = 'draining';
		this.emit('engine_stop', { draining: drain });

		if (drain) {
			await this.drainActiveSessions();
		} else {
			for (const [id, active] of this.activeSessions) {
				active.abortController.abort();
				this.activeSessions.delete(id);
			}
		}

		this._lifecycle = 'stopped';
	}

	private newSessionConfig(options?: { model?: AgentConfig['model']; systemPrompt?: string }): SessionConfig {
		const model = options?.model ?? this.config.defaultModel;
		if (!model) {
			throw new Error('A model is required to create a session. Pass options.model or set defaultModel on SessionEngine.');
		}
		const systemPrompt = options?.systemPrompt ?? this.config.defaultSystemPrompt;
		return systemPrompt ? { model, systemPrompt } : { model };
	}

	private createAgent(session: Session, options?: SessionRunOptions): Agent {
		return new Agent({
			model: session.model,
			systemPrompt: session.config.systemPrompt ?? session.config.instructions,
			tools: options?.tools ?? session.config.tools,
			maxTurns: session.config.maxTurns,
			toolExecution: session.config.toolExecution,
			beforeToolCall: session.config.beforeToolCall,
			afterToolCall: session.config.afterToolCall,
			context: session.config.context,
			memory: session.config.memory,
			transformContext: session.config.transformContext,
			beforeModelCall: session.config.beforeModelCall,
			convertToLlm: session.config.convertToLlm,
			getApiKey: session.config.getApiKey,
			contextMessages: session.config.contextMessages,
			safety: session.config.safety,
			streamOptions: options?.streamOptions ?? session.config.streamOptions ?? this.config.defaultStreamOptions,
			provenance: this.config.provenance ?? session.config.provenance,
		});
	}

	async run(
		userId: string,
		input: string,
		options?: SessionRunOptions,
	): Promise<SessionEngineResult>;
	async run(
		userId: string,
		input: string,
		sessionId?: string,
		options?: SessionRunOptions,
	): Promise<SessionEngineResult>;
	async run<T>(
		userId: string,
		input: string,
		options: SessionRunOptions<T> & { schema: NonNullable<SessionRunOptions<T>['schema']> },
	): Promise<SessionEngineResult<T> & { object: T }>;
	async run<T>(
		userId: string,
		input: string,
		sessionId: string | undefined,
		options: SessionRunOptions<T> & { schema: NonNullable<SessionRunOptions<T>['schema']> },
	): Promise<SessionEngineResult<T> & { object: T }>;
	async run<T>(
		userId: string,
		input: string,
		sessionIdOrOptions?: string | SessionRunOptions<T>,
		maybeOptions?: SessionRunOptions<T>,
	): Promise<SessionEngineResult<T>> {
		const { sessionId, options } = splitSessionArgs(sessionIdOrOptions, maybeOptions);
		if (this._lifecycle === 'stopped') {
			throw new Error('Engine is stopped. Call start() first.');
		}
		if (this._lifecycle === 'draining') {
			throw new Error('Engine is draining. No new sessions accepted.');
		}

		if (this.activeSessions.size >= (this.config.maxConcurrentSessions ?? 100)) {
			throw new Error(`Max concurrent sessions reached (${this.config.maxConcurrentSessions}).`);
		}

		if (this.config.rateLimiter) {
			const limitKey = options?.tenantId ? `${options.tenantId}:${userId}` : userId;
			const limit = await this.config.rateLimiter.checkLimit(limitKey);
			if (!limit.allowed) {
				throw new RateLimitExceededError(`Rate limit exceeded. Reset at ${limit.resetAt.toISOString()}`);
			}
		}

		let session: Session;
		if (sessionId) {
			const loaded = await this.config.sessionManager.load(sessionId);
			if (!loaded) {
				throw new Error(`Session not found: ${sessionId}`);
			}
			session = loaded;
		} else {
			session = await this.config.sessionManager.create(this.newSessionConfig(options), userId, options?.tenantId);
		}

		const abortController = new AbortController();
		let timeoutFired = false;
		const timeout = setTimeout(() => {
			timeoutFired = true;
			abortController.abort();
		}, this.config.sessionTimeoutMs ?? 300000);

		const agent = this.createAgent(session, options);

		agent.restoreHistory(session.entries.filter(isMessageEntry).map((entry) => entry.message));

		const active: ActiveSession = {
			session,
			agent,
			startTime: Date.now(),
			abortController,
		};
		this.activeSessions.set(session.id, active);

		const events: AgentEvent[] = [];

		try {
			for await (const event of agent.run(input)) {
				events.push(event);

				if (this.bridge) {
					this.bridge.send({
						type: 'agent_event',
						data: event,
						timestamp: Date.now(),
					});
				}

				if (event.type === 'message_end') {
					this.config.sessionManager.appendMessage(session, event.message);
					await this.config.sessionManager.save(session);
				}
				if (event.type === 'audit') {
					this.config.sessionManager.appendAudit(session, event.eventType, event.details);
					await this.config.sessionManager.save(session);
				}
			}
		} catch (err) {
			this.emit('error', {
				sessionId: session.id,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			clearTimeout(timeout);
			if (timeoutFired) {
				this.config.sessionManager.appendAudit(session, 'session_timed_out', {
					timeoutMs: this.config.sessionTimeoutMs ?? 300000,
				});
				await this.config.sessionManager.save(session);
			} else if (abortController.signal.aborted) {
				this.config.sessionManager.appendAudit(session, 'session_aborted', {});
				await this.config.sessionManager.save(session);
			}
			this.activeSessions.delete(session.id);
		}

		const summary = summarizeMessages(agent.messages);
		const usage = summary.usage;
		const result: SessionEngineResult<T> = {
			sessionId: session.id,
			events,
			finalMessage: summary.text,
			text: summary.text,
			tokenUsage: usage,
			usage,
			toolCalls: summary.toolCalls,
			toolResults: summary.toolResults,
			stopReason: summary.stopReason,
			...(summary.errorMessage ? { errorMessage: summary.errorMessage } : {}),
		};
		if (options.schema) {
			result.object = parseStructuredOutput(summary.text, options.schema);
		}
		return result;
	}

	async runStreaming(
		userId: string,
		input: string,
		options?: SessionRunOptions,
	): Promise<AsyncGenerator<AgentEvent>>;
	async runStreaming(
		userId: string,
		input: string,
		sessionId?: string,
		options?: SessionRunOptions,
	): Promise<AsyncGenerator<AgentEvent>>;
	async runStreaming(
		userId: string,
		input: string,
		sessionIdOrOptions?: string | SessionRunOptions,
		maybeOptions?: SessionRunOptions,
	): Promise<AsyncGenerator<AgentEvent>> {
		const { sessionId, options } = splitSessionArgs(sessionIdOrOptions, maybeOptions);
		if (this._lifecycle === 'stopped') {
			throw new Error('Engine is stopped. Call start() first.');
		}
		if (this._lifecycle === 'draining') {
			throw new Error('Engine is draining. No new sessions accepted.');
		}

		if (this.activeSessions.size >= (this.config.maxConcurrentSessions ?? 100)) {
			throw new Error(`Max concurrent sessions reached (${this.config.maxConcurrentSessions}).`);
		}

		if (this.config.rateLimiter) {
			const limitKey = options?.tenantId ? `${options.tenantId}:${userId}` : userId;
			const limit = await this.config.rateLimiter.checkLimit(limitKey);
			if (!limit.allowed) {
				throw new RateLimitExceededError(`Rate limit exceeded. Reset at ${limit.resetAt.toISOString()}`);
			}
		}

		let session: Session;
		if (sessionId) {
			const loaded = await this.config.sessionManager.load(sessionId);
			if (!loaded) throw new Error(`Session not found: ${sessionId}`);
			session = loaded;
		} else {
			session = await this.config.sessionManager.create(this.newSessionConfig(options), userId, options?.tenantId);
		}

		const abortController = new AbortController();
		let timeoutFired = false;
		const timeout = setTimeout(() => {
			timeoutFired = true;
			abortController.abort();
		}, this.config.sessionTimeoutMs ?? 300000);

		const agent = this.createAgent(session, options);

		agent.restoreHistory(session.entries.filter(isMessageEntry).map((entry) => entry.message));

		const active: ActiveSession = {
			session,
			agent,
			startTime: Date.now(),
			abortController,
		};
		this.activeSessions.set(session.id, active);

		return (async function* (engine: SessionEngine, sess: Session, ag: Agent, tm: ReturnType<typeof setTimeout>) {
			try {
				for await (const event of ag.run(input)) {
					yield event;

					if (engine.bridge) {
						engine.bridge.send({
							type: 'agent_event',
							data: event,
							timestamp: Date.now(),
						});
					}

					if (event.type === 'message_end') {
						engine.config.sessionManager.appendMessage(sess, event.message);
						await engine.config.sessionManager.save(sess);
					}
					if (event.type === 'audit') {
						engine.config.sessionManager.appendAudit(sess, event.eventType, event.details);
						await engine.config.sessionManager.save(sess);
					}
				}
			} catch (err) {
				engine.emit('error', {
					sessionId: sess.id,
					error: err instanceof Error ? err.message : String(err),
				});
			} finally {
				clearTimeout(tm);
				if (timeoutFired) {
					engine.config.sessionManager.appendAudit(sess, 'session_timed_out', {
						timeoutMs: engine.config.sessionTimeoutMs ?? 300000,
					});
					await engine.config.sessionManager.save(sess);
				} else if (abortController.signal.aborted) {
					engine.config.sessionManager.appendAudit(sess, 'session_aborted', {});
					await engine.config.sessionManager.save(sess);
				}
				engine.activeSessions.delete(sess.id);
			}
		})(this, session, agent, timeout);
	}

	/** Yield only assistant text deltas for this turn. */
	streamText(
		userId: string,
		input: string,
		options?: SessionRunOptions,
	): AsyncGenerator<string>;
	streamText(
		userId: string,
		input: string,
		sessionId?: string,
		options?: SessionRunOptions,
	): AsyncGenerator<string>;
	async *streamText(
		userId: string,
		input: string,
		sessionIdOrOptions?: string | SessionRunOptions,
		maybeOptions?: SessionRunOptions,
	): AsyncGenerator<string> {
		const { sessionId, options } = splitSessionArgs(sessionIdOrOptions, maybeOptions);
		const events = await this.runStreaming(userId, input, sessionId, options);
		for await (const event of events) {
			if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
				yield event.assistantMessageEvent.delta;
			}
		}
	}

	async health(): Promise<HealthStatus> {
		const checks: Record<string, { status: 'ok' | 'error'; message?: string }> = {};

		try {
			await this.config.sessionManager.load('__health_check__');
			checks['session_store'] = { status: 'ok' };
		} catch {
			checks['session_store'] = { status: 'error', message: 'Session store error' };
		}

		let degraded = false;
		for (const check of Object.values(checks)) {
			if (check.status === 'error') degraded = true;
		}

		return {
			status: this._lifecycle === 'running' ? (degraded ? 'degraded' : 'healthy') : 'unhealthy',
			uptime: this._startTime ? Date.now() - this._startTime : 0,
			activeSessions: this.activeSessions.size,
			engineState: this._lifecycle,
			checks,
		};
	}

	abortSession(sessionId: string): void {
		const active = this.activeSessions.get(sessionId);
		if (active) {
			active.abortController.abort();
			this.activeSessions.delete(sessionId);
		}
	}

	private emit(type: EngineEvent['type'], data?: unknown): void {
		if (this.bridge) {
			this.bridge.send({ type, data, timestamp: Date.now() });
		}
	}

	private async drainActiveSessions(): Promise<void> {
		const activeSessions = Array.from(this.activeSessions.entries());
		const drainPromises = activeSessions.map(
			([id]) =>
				new Promise<void>((resolve) => {
					const check = () => {
						if (!this.activeSessions.has(id)) {
							resolve();
						} else {
							setTimeout(check, 250);
						}
					};
					check();
				}),
		);

		const timeout = new Promise<void>((resolve) => setTimeout(resolve, 30000));

		await Promise.race([Promise.all(drainPromises), timeout]);

		for (const [id, active] of this.activeSessions) {
			active.abortController.abort();
			this.activeSessions.delete(id);
		}
	}
}

export class RateLimitExceededError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RateLimitExceededError';
	}
}
