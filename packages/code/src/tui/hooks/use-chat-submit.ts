import { TurnMeter } from '../../services/turn-meter.js';
import { requestUsage } from '../utils/turn-usage.js';
import { retainPreference } from '../../services/memory-retention.js';
import { useRef, useCallback, useMemo } from 'react';
import type { ChatMessage, TodoState } from '../types.js';
import type { Message, AssistantMessage, FileContent, TextContent } from '@mohanscodex/spectra-ai';
import type { PromptSubmitPayload } from '../prompt-bar.js';
import { normalizeProviderError, stream } from '@mohanscodex/spectra-ai';
import type { SessionStore } from '../../services/session-store.js';
import type { SessionManager } from '../../services/session-manager.js';
import type { SnapshotManager } from '../../services/snapshot-manager.js';
import type { AgentEvent } from '@mohanscodex/spectra-agent';
import type { PromptHistoryService } from '../../services/prompt-history.js';
import { blocksToText, genId, getMessageBlocks } from '../utils.js';
import { resolveTurnOutcome, turnOutcomeMetadata } from '../utils/turn-outcome.js';
import { getAgentDefinition } from '../../agents/index.js';
import { parseSlashCommand, slashHead } from '../slash-commands.js';
import { showToast } from '../components/toast.js';
import { dispatchCommand, type CommandRegistry, type CommandRunContext, type DispatcherResult, type ResolvedCommand } from '../command-types.js';
import { executeActions, type ActionContext, type ActionResult } from '../command-action-executor.js';
import { setTerminalTitle, formatSessionTitle } from '../utils/terminal-title.js';
import { getAuthKey } from '../utils/model-config.js';
import { captureTurnConfiguration, latestTurnConfiguration, readTurnConfiguration } from '../turn-config.js';
import type { useSessionState } from './use-session-state.js';
import { recordUsageCost } from '../../services/usage-store.js';
import type { ContextUsageSnapshot } from '../../services/context-usage.js';
import { formatAttachmentReferences } from '../utils/attachment-reference.js';
import { getToolStreamingDisplay } from '../../tools/index.js';
import { autoBackground } from '../../services/auto-background.js';
import { browserManager } from '../../browser/manager.js';
import { pluginHost } from '../../plugins/host.js';
import { isRecord, parseToolArguments, toolResultImages, toolResultText } from '../live-tool-streaming.js';

type SessionState = ReturnType<typeof useSessionState>;

interface UseChatSubmitDeps {
	sessionStore: React.MutableRefObject<SessionStore>;
	sessionManager: React.MutableRefObject<SessionManager>;
	sessionState: SessionState;
	switchSession: (id: string | null) => void;
	sessionId: React.MutableRefObject<string | null>;
	securityRef: React.MutableRefObject<any>;
	snapshotManager: React.MutableRefObject<SnapshotManager>;
	isStreamingRef: React.MutableRefObject<boolean>;
	revertPoint: string | null;
	getOrCreateAgent: (
		sessionId: string,
		model: string | null,
		provider: string | null,
		agent: string,
		customProviders: any,
		effort: string | undefined,
		history?: Message[],
		signal?: AbortSignal,
	) => Promise<any>;
	getPromptEstimate: (id: string) => number;
	recordContextUsage: (sessionId: string, assistant: AssistantMessage) => ContextUsageSnapshot | undefined;
	selectedModel: string | null;
	selectedModelRef: React.MutableRefObject<string | null>;
	provider: string | null;
	selectedProviderRef: React.MutableRefObject<string | null>;
	selectedAgent: string;
	selectedAgentRef: React.MutableRefObject<string>;
	customProviders: Record<string, any>;
	thinkingEffort: string | undefined;
	thinkingEffortRef: React.MutableRefObject<string | undefined>;
	commandRegistry: CommandRegistry;
	setMessages: (fn: (prev: ChatMessage[]) => ChatMessage[]) => void;
	setStatus: (s: string) => void;
	setRoute: (r: 'home' | 'chat') => void;
	setElapsedMs: (v: number | null) => void;
	setTokPerSec: (v: number | null) => void;
	setDraftText: (t: string) => void;
	setSlashSelected: (i: number) => void;
	setSubmitKey: (fn: (k: number) => number) => void;
	setRevertPoint: (id: string | null) => void;
	discardRevert: () => void;
	setDialogStep: (step: any) => void;
	promptHistoryService: React.MutableRefObject<PromptHistoryService>;
}

// Providers may take time to acknowledge abort, especially before headers.
// Release the UI immediately and keep observing late rejections.
function untilCancelled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		if (signal.aborted) abort();
		else signal.addEventListener('abort', abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
	});
}

async function* turnEvents<T>(events: AsyncIterable<T>, signal: AbortSignal) {
	const iterator = events[Symbol.asyncIterator]();
	try {
		while (!signal.aborted) {
			const next = await untilCancelled(iterator.next(), signal);
			if (next.done) return;
			yield next.value;
		}
	} finally {
		if (signal.aborted) void iterator.return?.().catch(() => {});
		else await iterator.return?.();
	}
}

function emptyUsage(): AssistantMessage['usage'] {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

function historySafeAssistantContent(
	content: AssistantMessage['content'],
	pendingResults: Map<string, string>,
): AssistantMessage['content'] {
	// A tool call is only valid model history once its result has been
	// persisted. Partial argument previews stay UI-only.
	return content.filter((part) => part.type !== 'toolCall' || pendingResults.has(part.id));
}

export function useChatSubmit(deps: UseChatSubmitDeps) {
	const {
		sessionStore,
		sessionManager,
		sessionState,
		switchSession,
		sessionId,
		securityRef,
		snapshotManager,
		isStreamingRef,
		revertPoint,
	getOrCreateAgent,
	getPromptEstimate,
	recordContextUsage,
	selectedModel: renderedSelectedModel,
	selectedModelRef,
	provider: renderedProvider,
	selectedProviderRef,
	selectedAgent: renderedSelectedAgent,
	selectedAgentRef,
	customProviders,
	thinkingEffort: renderedThinkingEffort,
	thinkingEffortRef,
	commandRegistry,
		setMessages,
		setStatus,
		setRoute,
		setElapsedMs,
		setTokPerSec,
		setDraftText,
		setSlashSelected,
		setSubmitKey,
		setRevertPoint,
	discardRevert,
	setDialogStep,
	promptHistoryService,
	} = deps;

interface QueuedSteeringDisplay {
	id: string;
	content: string;
	attachments: PromptSubmitPayload['attachments'];
	model: string;
}

	const activeTurns = useRef(new Map<string, () => void>());
	const cancelTurn = useCallback((id: string) => activeTurns.current.get(id)?.(), []);
	const titleGeneratedRef = useRef(false);
	const firstUserMessageRef = useRef<string | null>(null);
	const steeringMessagesRef = useRef(new Set<Message>());
	const steeringDisplaysRef = useRef(new Map<Message, QueuedSteeringDisplay>());

	function persistMessage(targetSessionId: string, sdkMsg: Message) {
		if (!targetSessionId) return;
		sessionStore.current.addMessage(targetSessionId, sdkMsg);
	}


	function updatePersistedMessageMetadata(targetSessionId: string, sdkMsg: Message, metadata: Record<string, unknown>) {
		if (!targetSessionId) return;
		const sess = sessionStore.current.get(targetSessionId);
		if (!sess) return;
		const index = sess.messages.findIndex((message) => message === sdkMsg || (
			message.role === sdkMsg.role &&
			message.timestamp === sdkMsg.timestamp &&
			JSON.stringify(message.content) === JSON.stringify(sdkMsg.content)
		));
		if (index === -1) return;
		sess.messages[index] = {
			...sess.messages[index],
			metadata: { ...sess.messages[index].metadata, ...metadata },
		} as Message;
		sessionStore.current.save(sess);
	}

	function updateLastAssistantMeta(targetSessionId: string, meta: Record<string, unknown>) {
		if (!targetSessionId) return;
		const sess = sessionStore.current.get(targetSessionId);
		if (!sess) return;
		for (let i = sess.messages.length - 1; i >= 0; i--) {
			const msg = sess.messages[i];
			if (msg.role === 'assistant') {
				msg.metadata = { ...msg.metadata, ...meta };
				sessionStore.current.save(sess);
				return;
			}
		}
	}

	async function fireTitleAgent(userText: string, assistantText: string) {
		if (titleGeneratedRef.current) return;
		titleGeneratedRef.current = true;

		try {
			const titleDef = getAgentDefinition('title');
			let modelId = titleDef?.model?.id ?? deps.selectedModel;
			let prov = titleDef?.model?.provider ?? deps.provider;
			if (!modelId || !prov) return;

			let apiKey = getAuthKey(prov);

			if (!apiKey && titleDef?.model?.provider) {
				modelId = deps.selectedModel!;
				prov = deps.provider!;
				apiKey = getAuthKey(prov);
			}
			if (!apiKey) return;

			const prompt = `Generate a concise session title (3-6 words) for this conversation.

User: ${userText.slice(0, 500)}
Assistant: ${assistantText.slice(0, 500)}

Rules:
- 3-6 words maximum
- Summarize the topic or task
- No quotes, no punctuation at the end
- Title case
- Be specific, not generic

Return ONLY the title text, nothing else.`;

			let title = '';
			const modelObj = { id: modelId, name: modelId, provider: prov, api: prov };
			const ctx = { messages: [{ role: 'user' as const, content: prompt, timestamp: Date.now() }] };
			const events = stream(modelObj as any, ctx, { apiKey });

			for await (const event of events) {
				if (event.type === 'text_delta' && event.delta) {
					title += event.delta;
				}
			}

			title = title.trim().replace(/^["']|["']$/g, '').replace(/\.$/, '').split('\n')[0].trim();
			if (title.length > 50) title = title.slice(0, 50).trim();
			if (title.length === 0) return;

			if (!sessionId.current) return;
			const sess = sessionStore.current.get(sessionId.current);
			if (!sess) return;
			sess.title = title;
			sessionStore.current.save(sess);

			setTerminalTitle(formatSessionTitle(title));
		} catch {
			// Title generation failed silently
		}
	}
	const submitPrompt = useCallback(
		async (payload: PromptSubmitPayload) => {
			autoBackground.requestPromotion();
			const { text: trimmed, attachments } = payload;
			const attachmentReferences = formatAttachmentReferences(attachments);
			const promptText = [attachmentReferences, trimmed].filter(Boolean).join('\n\n');
			const turn = captureTurnConfiguration({
				agent: selectedAgentRef,
				model: selectedModelRef,
				provider: selectedProviderRef,
				thinkingEffort: thinkingEffortRef,
			});
			const { agent: selectedAgent, model: selectedModel, provider, thinkingEffort } = turn;

			const currentSessionId = sessionId.current || '';
			if (currentSessionId && activeTurns.current.has(currentSessionId)) {
				if (!selectedModel || !provider) {
					showToast('Connect a provider to send prompts', 'warn');
					return;
				}

				const agent = await getOrCreateAgent(
					currentSessionId,
					selectedModel,
					provider,
					selectedAgent,
					customProviders,
					thinkingEffort,
				);
				if (agent?.isStreaming) {
					const userContent: Message['content'] = attachments.length > 0
						? [
							...(promptText ? [{ type: 'text' as const, text: promptText } satisfies TextContent] : []),
							...attachments.map((att): FileContent => ({
								type: 'file' as const,
								mime: att.mime,
								filename: att.filename,
								url: att.url,
								source: att.source,
								metadata: att.metadata,
							})),
						]
						: trimmed;
					const activeTurn = latestTurnConfiguration(sessionStore.current.get(currentSessionId)?.messages ?? []) ?? {
						agent: selectedAgent,
						model: selectedModel,
						provider,
						thinkingEffort,
					};
					const userMsg: Message = {
						role: 'user',
						content: userContent,
						timestamp: Date.now(),
						metadata: { ...activeTurn },
					};
					const displayContent = promptText || (attachments.length > 0 ? `[${attachments.length} file${attachments.length > 1 ? 's' : ''}]` : '');
					const steeringDisplayId = genId();
					steeringMessagesRef.current.add(userMsg);
					steeringDisplaysRef.current.set(userMsg, { id: steeringDisplayId, content: displayContent, attachments, model: activeTurn.model });
					sessionState.addPendingSteeringTo(currentSessionId, { id: steeringDisplayId, content: displayContent });
					agent.steer(userMsg);
					if (trimmed) promptHistoryService.current.append(trimmed);
					setDraftText('');
					setSlashSelected(0);
					setSubmitKey((k) => k + 1);
					return;
				}

				cancelTurn(currentSessionId);
			}

			if (!selectedModel || !provider) {
				showToast('Connect a provider to send prompts', 'warn');
				return;
			}


			if (revertPoint !== null) {
				discardRevert();
			}

			setDraftText('');
			setSlashSelected(0);
			setSubmitKey((k) => k + 1);
			setTokPerSec(null);
			setElapsedMs(null);
			if (trimmed) promptHistoryService.current.append(trimmed);

			// Create session FIRST so switchSession sets activeIdRef before any messages
			if (!sessionId.current) {
				const sess = sessionStore.current.create({
					agent: selectedAgent,
					model: selectedModel,
					provider,
					thinkingEffort: thinkingEffort || undefined,
				});
				sess.title = `Session ${new Date().toISOString()}`;
				sessionStore.current.save(sess);
				sessionId.current = sess.id;
				switchSession(sess.id);
				sessionManager.current.createSession(sess.id);
				sessionManager.current.setActiveSession(sess.id);
				sessionState.setTokenUsageIn(sess.id, () => ({ input: 0, output: 0 }));
				sessionState.set(sess.id, { costSoFar: 0 });
			}

			// Capture the session ID for this run — all events target THIS session
			const runSessionId = sessionId.current!;

			// Build message content: text + file attachments
			const userContent: Message['content'] = attachments.length > 0
				? [
					...(promptText ? [{ type: 'text' as const, text: promptText } satisfies TextContent] : []),
					...attachments.map((att): FileContent => ({
						type: 'file' as const,
						mime: att.mime,
						filename: att.filename,
						url: att.url,
						source: att.source,
						metadata: att.metadata,
					})),
				]
				: trimmed;

			const uid = genId();
			const userMsg: Message = {
				role: 'user',
				content: userContent,
				timestamp: Date.now(),
				metadata: { agent: selectedAgent, model: selectedModel, provider, thinkingEffort, pastePreview: payload.pastePreview },
			};
			const persistedTurn = readTurnConfiguration(userMsg);
			const displayContent = promptText || (attachments.length > 0 ? `[${attachments.length} file${attachments.length > 1 ? 's' : ''}]` : '');
			sessionState.addMessageTo(runSessionId, { id: uid, role: 'user', content: displayContent, attachments, model: selectedModel, metadata: userMsg.metadata });
			setRoute('chat');
			const historyBeforeTurn = [...(sessionStore.current.get(runSessionId)?.messages ?? [])];

			persistMessage(runSessionId, userMsg);

			const sess = sessionStore.current.get(runSessionId);
			if (sess) {
				sess.agent = persistedTurn.agent;
				sess.model = persistedTurn.model;
				sess.provider = persistedTurn.provider;
				sessionStore.current.save(sess);
			}
			if (sess && sess.messages.length === 1) {
				const titleText = displayContent.length > 60 ? displayContent.slice(0, 57) + '...' : displayContent;
				sess.title = titleText;
				sessionStore.current.save(sess);
				firstUserMessageRef.current = displayContent;
			}

			const start = performance.now();
			let currentAssistantId: string | null = null;
			const meter = new TurnMeter();
			const turnTotals = meter.total;
			sessionState.set(runSessionId, { meter, status: 'Streaming...' });
			let lastAssistantId: string | null = null;
			let interrupted = false;
			let requestStarted = start;
			let firstTokenMs: number | undefined;
			let currentAssistant: AssistantMessage | null = null;
			const controller = new AbortController();
			const { signal } = controller;
			const pendingResults = new Map<string, string>();
			const toolMsgMap = new Map<string, string>();
			const toolArgsMap = new Map<string, unknown>();
			const lastToolViewPatchAt = new Map<string, number>();
			const partialToolJson = new Map<number, string>();
			const queuedPatches = new Map<string, Partial<ChatMessage>>();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const flushQueuedPatches = () => {
				clearTimeout(timer);
				timer = undefined;
				if (!queuedPatches.size) return;
				const patches = new Map(queuedPatches);
				queuedPatches.clear();
				sessionState.setMessagesIn(runSessionId, previous => previous.map(message => {
					const patch = patches.get(message.id);
					return patch ? { ...message, ...patch } : message;
				}));
			};
			const queuePatch = (id: string, patch: Partial<ChatMessage>) => {
				queuedPatches.set(id, { ...queuedPatches.get(id), ...patch });
				// A renderer frame callback can stall while the terminal is idle.
				timer ??= setTimeout(flushQueuedPatches, 16);
			};
			let unsubscribe: (() => void) | undefined;
			let snapshot: Promise<string | undefined> | undefined;
			let patchTarget: Message | undefined;
			const cancel = () => {
				if (!meter.active) return;
				const reason = 'Interrupted by user';
				const durationMs = Math.round(meter.snapshot().elapsedMs);
				const streamingAssistantId = currentAssistantId;
				const partial = streamingAssistantId ? currentAssistant : null;
				const partialBlocks = partial ? getMessageBlocks(partial) : undefined;
				const partialText = partialBlocks ? blocksToText(partialBlocks) : undefined;
				const partialTokens = partial ? requestUsage(partial.usage, partial.provider) : undefined;
				const meta = {
					...turnOutcomeMetadata('interrupted', reason),
					turnDurationMs: durationMs,
					turnTotals,
					...(partialTokens ? { turnTokens: partialTokens } : {}),
				};
				const hadAssistant = lastAssistantId !== null;
				meter.finish();
				controller.abort();
				unsubscribe?.();
				activeTurns.current.delete(runSessionId);
				isStreamingRef.current = activeTurns.current.size > 0;
				flushQueuedPatches();
				sessionState.set(runSessionId, { status: 'Interrupted', meter });
				if (hadAssistant) {
					sessionState.setMessagesIn(runSessionId, previous => previous.map(message => {
						if (message.id === lastAssistantId) return {
							...message,
							...(partialBlocks ? { blocks: partialBlocks, content: partialText ?? '' } : {}),
							...meta,
							streaming: false,
						};
						if (message.role !== 'tool' || !message.streaming || !message.toolCallId || !toolMsgMap.has(message.toolCallId)) return message;
						return { ...message, streaming: false, toolExecutionStarted: false, toolError: true,
							content: message.content || 'Interrupted' };
					}));
				} else {
					const outcomeId = genId();
					lastAssistantId = outcomeId;
					sessionState.addMessageTo(runSessionId, {
						id: outcomeId,
						role: 'assistant',
						content: '',
						blocks: [],
						streaming: false,
						model: persistedTurn.model,
						agent: persistedTurn.agent,
						...meta,
					});
				}
				if (streamingAssistantId) {
					const content = partial ? historySafeAssistantContent(partial.content, pendingResults) : [];
					const persisted: AssistantMessage = {
						...(partial ?? {
							role: 'assistant' as const,
							content: [],
							provider: persistedTurn.provider,
							model: persistedTurn.model,
							usage: emptyUsage(),
							stopReason: 'aborted' as const,
							timestamp: Date.now(),
						}),
						content,
						stopReason: 'aborted',
						errorMessage: reason,
						metadata: {
							...partial?.metadata,
							...persistedTurn,
							...meta,
							turnTokens: partialTokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							...(content.length === 0 ? { outcomeOnly: true } : {}),
						},
					};
					persistMessage(runSessionId, persisted);
					if (content.some((part) => part.type === 'text')) {
						persistMessage(runSessionId, {
							role: 'user',
							content: '[Response interrupted by user]',
							timestamp: Date.now(),
							metadata: { hidden: true },
						});
					}
					currentAssistantId = null;
					currentAssistant = null;
				} else if (hadAssistant) {
					updateLastAssistantMeta(runSessionId, meta);
				} else {
					persistMessage(runSessionId, {
						role: 'assistant',
						content: [],
						provider: persistedTurn.provider,
						model: persistedTurn.model,
						usage: emptyUsage(),
						stopReason: 'aborted',
						errorMessage: reason,
						timestamp: Date.now(),
						metadata: { ...persistedTurn, ...meta, outcomeOnly: true },
					});
				}
				// Providers require a result for each persisted tool call before
				// accepting another prompt. Incomplete argument previews are UI-only.
				for (const [toolCallId, toolName] of pendingResults) {
					persistMessage(runSessionId, {
						role: 'toolResult', toolCallId, toolName, isError: true, timestamp: Date.now(),
						content: [{ type: 'text', text: 'Interrupted by user. Check for partial changes before retrying.' }],
						metadata: { ...persistedTurn },
					});
				}
				void browserManager.freezeSession(runSessionId);
				void pluginHost.runTurnEnd(runSessionId, 'Interrupted');
			};
			activeTurns.current.set(runSessionId, cancel);
			isStreamingRef.current = true;

			try {
				const agent = await untilCancelled(getOrCreateAgent(
					runSessionId,
					persistedTurn.model,
					persistedTurn.provider,
					persistedTurn.agent,
					customProviders,
					persistedTurn.thinkingEffort,
					historyBeforeTurn,
					signal,
				), signal);
				if (signal.aborted) return;
				// Agent listeners are awaited before execution. A text-only request
				// never needs a Git scan, and parallel tools share one baseline.
				unsubscribe = agent.subscribe?.(async (event: AgentEvent) => {
					if (signal.aborted || event.type !== 'tool_execution_start') return;
					if (['read', 'glob', 'grep'].includes(event.toolName)) return;
					snapshot ??= snapshotManager.current.track(signal).catch(error => {
						if (!signal.aborted) console.error('Snapshot track failed:', error);
						return undefined;
					});
					await snapshot;
				});

				const upsertToolView = (
					toolCallId: string,
					toolName: string,
					args: Record<string, unknown>,
					argumentsComplete: boolean,
				) => {
					if (!toolCallId) return;
					toolArgsMap.set(toolCallId, args);
					const existingId = toolMsgMap.get(toolCallId);
					const patch: Partial<ChatMessage> = {
						// Partial writes/edits can be large; stringifying every argument
						// delta only to throw the string away is wasted work. The live
						// card reads `toolArguments`, so the JSON meta is only needed
						// once the call is complete.
						meta: argumentsComplete ? `${toolName}(${JSON.stringify(args)})` : toolName,
						streaming: true,
						toolCallId,
						toolName,
						toolArguments: args,
						toolArgumentsComplete: argumentsComplete,
					};
					if (existingId) {
						if (argumentsComplete) lastToolViewPatchAt.delete(existingId);
						else lastToolViewPatchAt.set(existingId, Date.now());
						queuePatch(existingId, patch);
						return;
					}
					const tuiId = genId();
					toolMsgMap.set(toolCallId, tuiId);
					sessionState.addMessageTo(runSessionId, {
						id: tuiId,
						role: 'tool',
						content: '',
						agent: persistedTurn.agent,
						...patch,
					});
				};

				for await (const ev of turnEvents<AgentEvent>(agent.run(userMsg, { signal }), signal)) {
					if (signal.aborted || sessionState.getState(runSessionId).meter !== meter) break;
					meter.observe(ev, ev.type === 'message_start' ? getPromptEstimate(runSessionId) : 0);
					if (ev.type === 'message_end' && ev.message.role === 'user' && steeringMessagesRef.current.has(ev.message)) {
						steeringMessagesRef.current.delete(ev.message);
						const display = steeringDisplaysRef.current.get(ev.message);
						steeringDisplaysRef.current.delete(ev.message);
						if (display) {
							sessionState.removePendingSteeringFrom(runSessionId, display.id);
							sessionState.addMessageTo(runSessionId, {
								id: display.id,
								role: 'user',
								content: display.content,
								attachments: display.attachments,
								model: display.model,
							});
						}
						persistMessage(runSessionId, ev.message);
					}
					if (ev.type === 'safety') {
						showToast(ev.message, ev.severity === 'warning' ? 'warn' : 'error');
						if (ev.severity === 'warning') {
							sessionState.addMessageTo(runSessionId, {
								id: `safety-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
								role: 'user',
								content: `[safety] ${ev.message}`,
								hiddenSystem: true,
								meta: `Safety: ${ev.kind}`,
							});
						}
					}
					if (ev.type === 'turn_start') {
						requestStarted = performance.now();
						firstTokenMs = undefined;
					}
					if (ev.type === 'message_start' && ev.message.role === 'assistant') {
						partialToolJson.clear();
						currentAssistant = ev.message as AssistantMessage;
						const newId = genId();
						currentAssistantId = lastAssistantId = newId;
						sessionState.addMessageTo(runSessionId, {
							id: newId,
							role: 'assistant',
							content: '',
							blocks: [],
							streaming: true,
							model: persistedTurn.model,
							agent: persistedTurn.agent,
						});
					}
					if (ev.type === 'message_update' && ev.message.role === 'assistant' && currentAssistantId) {
						const m = ev.message as AssistantMessage;
						currentAssistant = m;
						const assistantEvent = ev.assistantMessageEvent;
						// A partial tool call has its own card. Avoid serializing the
						// entire growing argument object on every token.
						if (assistantEvent.type !== 'toolcall_delta') {
							const blocks = getMessageBlocks(m);
							const textContent = blocksToText(blocks);
							queuePatch(currentAssistantId, { content: textContent, blocks });
						}
						if ('delta' in assistantEvent && assistantEvent.delta) firstTokenMs ??= performance.now() - requestStarted;
						if (
							assistantEvent.type === 'toolcall_start'
							|| assistantEvent.type === 'toolcall_delta'
							|| assistantEvent.type === 'toolcall_end'
						) {
							const contentIndex = assistantEvent.contentIndex;
							const partialCall = m.content[contentIndex];
							if (partialCall?.type === 'toolCall') {
								const streaming = getToolStreamingDisplay(partialCall.name);
								if (assistantEvent.type === 'toolcall_start') {
									partialToolJson.set(contentIndex, '');
								}
								if (assistantEvent.type === 'toolcall_delta') {
									const raw = (partialToolJson.get(contentIndex) ?? '') + assistantEvent.delta;
									partialToolJson.set(contentIndex, raw);
								}
								const complete = assistantEvent.type === 'toolcall_end';
								if (streaming?.arguments || complete) {
									const finalCall = complete ? assistantEvent.toolCall : partialCall;
									const existing = toolMsgMap.get(finalCall.id);
									if (!complete && existing && Date.now() - (lastToolViewPatchAt.get(existing) ?? 0) < 100) continue;
									const fallback = finalCall.arguments;
									const args = complete
										? fallback
										: parseToolArguments(partialToolJson.get(contentIndex) ?? '', fallback);
									upsertToolView(finalCall.id, finalCall.name, args, complete);
								}
							}
						}
					}
					if (ev.type === 'message_end' && ev.message.role === 'assistant' && currentAssistantId) {
						const m = ev.message as AssistantMessage;
						currentAssistant = m;
						const generationMs = performance.now() - requestStarted;
						const turnTokens = requestUsage(m.usage, m.provider);
						interrupted = m.stopReason === 'aborted';
						const contextUsage = recordContextUsage(runSessionId, m);
						const blocks = getMessageBlocks(m);
						const outcome = resolveTurnOutcome({
							status: m.metadata?.turnStatus,
							reason: m.metadata?.turnReason,
							errorMessage: m.errorMessage,
							stopReason: m.stopReason,
						});
						const outcomePatch = outcome.status
							? {
								turnStatus: outcome.status,
								...(outcome.reason ? { turnReason: outcome.reason } : {}),
							}
							: {};
						const textContent = blocksToText(blocks);
						const duration = performance.now() - start;
						const reported = { ...turnTotals };
						flushQueuedPatches();
						sessionState.updateMessageIn(runSessionId, currentAssistantId, {
							content: textContent,
							blocks,
							streaming: false,
							...outcomePatch,
							turnTokens,
							turnTotals: reported,
							turnDurationMs: Math.round(duration),
						});

						patchTarget = {
							...m,
							metadata: {
								...m.metadata,
								agent: persistedTurn.agent,
								model: persistedTurn.model,
								turnDurationMs: Math.round(duration),
								turnTokens,
								contextUsage,
								...outcomePatch,
								...(outcome.status && outcome.status !== 'completed' ? { turnTotals: reported } : {}),
							},
						};
						persistMessage(runSessionId, patchTarget);
						for (const part of m.content) {
							if (part.type === 'toolCall') pendingResults.set(part.id, part.name);
						}
						const e = performance.now() - start;
						sessionState.setElapsedMsIn(runSessionId, e);
						const ot = m.usage.output;
						sessionState.setTokPerSecIn(runSessionId, meter.averageSpeed || null);
						if (contextUsage) sessionState.set(runSessionId, { contextUsage });
						const currentContextTokens = contextUsage
							? contextUsage.nonMessageTokens + contextUsage.messagesTokens
							: m.usage.input;
						sessionState.setTokenUsageIn(runSessionId, (p) => ({ input: currentContextTokens, output: p.output + ot }));
						const turnCost = m.usage.cost?.total ?? 0;
						if (turnCost > 0) sessionState.addCostIn(runSessionId, turnCost);
						recordUsageCost({
							recordedAt: Date.now(),
							provider: persistedTurn.provider,
							model: persistedTurn.model,
							sessionId: runSessionId,
							generationMs, firstTokenMs,
							inputTokens: turnTokens.input,
							outputTokens: m.usage.output,
							cacheReadTokens: m.usage.cacheRead,
							cacheWriteTokens: m.usage.cacheWrite,
							costUsd: turnCost,
						});
						currentAssistantId = null;
						currentAssistant = null;

						if (firstUserMessageRef.current) {
							const userText = firstUserMessageRef.current;
							firstUserMessageRef.current = null;
							const assistantText = textContent;
							fireTitleAgent(userText, assistantText).catch(() => {});
						}

					}
					if (ev.type === 'tool_execution_start') {
						const args = isRecord(ev.args) ? ev.args : {};
						upsertToolView(ev.toolCallId, ev.toolName, args, true);
						const tuiId = toolMsgMap.get(ev.toolCallId);
						if (tuiId) {
							sessionState.updateMessageIn(runSessionId, tuiId, { toolExecutionStarted: true });
						}
					}
					if (ev.type === 'tool_execution_update' && (ev.toolName === 'task' || getToolStreamingDisplay(ev.toolName)?.output)) {
						const tuiId = toolMsgMap.get(ev.toolCallId);
						if (tuiId) {
							const partialDetails = isRecord(ev.partialResult.details) ? ev.partialResult.details : undefined;
							queuePatch(tuiId, {
								content: toolResultText(ev.partialResult.content),
								...(ev.toolName === 'task' ? { toolDetails: partialDetails } : {}),
								streaming: true,
								toolExecutionStarted: true,
							});
						}
					}
					if (ev.type === 'tool_execution_end') {
						const args = toolArgsMap.get(ev.toolCallId) || {};
						const resultDetails = isRecord(ev.result?.details) ? ev.result.details : {};
						const toolOutput = toolResultText(ev.result?.content).trim();
						const images = toolResultImages(ev.result?.content);
						const toolMsg: Message = {
							role: 'toolResult',
							toolCallId: ev.toolCallId,
							toolName: ev.toolName,
							content: ev.result?.content || [],
							details: { args, ...resultDetails },
							isError: ev.isError || false,
							timestamp: Date.now(),
							metadata: { ...persistedTurn },
						};
						persistMessage(runSessionId, toolMsg);
						pendingResults.delete(ev.toolCallId);
						const tuiId = toolMsgMap.get(ev.toolCallId);
						if (tuiId) {
							// A partial frame may still be queued for this tool. Drop it
							// before applying the final result so stale streaming content
							// cannot overwrite the completed message on the next flush.
							queuedPatches.delete(tuiId);
							const exitCode = typeof resultDetails.exitCode === 'number' ? resultDetails.exitCode : undefined;
							const wallTimeMs = typeof resultDetails.wallTimeMs === 'number' ? resultDetails.wallTimeMs : undefined;
							const timeoutMs = typeof resultDetails.timeoutMs === 'number' ? resultDetails.timeoutMs : undefined;
							const childSessionId = typeof resultDetails.childSessionId === 'string' ? resultDetails.childSessionId : undefined;
							const isBackground = resultDetails.background === true ? true : undefined;
							const todoState = ev.toolName === 'todo' && resultDetails.todoState && typeof resultDetails.todoState === 'object'
								? resultDetails.todoState as TodoState
								: undefined;
							sessionState.updateMessageIn(runSessionId, tuiId, {
								content: toolOutput,
								streaming: false,
								toolExecutionStarted: false,
								toolDetails: resultDetails,
								exitCode,
								toolError: ev.isError || undefined,
								wallTimeMs,
								timeoutMs,
								childSessionId,
								background: isBackground,
								todoState,
								...(images.length > 0 ? { images } : {}),
							});
						}
					}
					if (ev.type === 'agent_end') {
						meter.finish();
						const turnDurationMs = Math.round(meter.snapshot().elapsedMs);
						if (lastAssistantId) {
							sessionState.updateMessageIn(runSessionId, lastAssistantId, { turnDurationMs });
							updateLastAssistantMeta(runSessionId, { turnDurationMs });
						}
						void browserManager.freezeSession(runSessionId);
						const errMsg = agent.errorMessage;
						const last = ev.messages.at(-1);
						if (!errMsg && !attachments.length && last?.role === 'assistant' && last.stopReason === 'stop') {
							try {
								retainPreference(sess?.directory || process.cwd(), trimmed);
							} catch {
								// Local memory errors must not turn a completed response into a failure.
							}
						}
						void pluginHost.runTurnEnd(runSessionId, errMsg);
						if (interrupted || sessionState.getState(runSessionId).status === 'Interrupted') {
							const reason = last?.role === 'assistant' && last.errorMessage
								? last.errorMessage
								: 'Response interrupted';
							const outcome = turnOutcomeMetadata('interrupted', reason);
							sessionState.setStatusIn(runSessionId, 'Interrupted');
							if (lastAssistantId) sessionState.updateMessageIn(runSessionId, lastAssistantId, { ...outcome, turnTotals });
							updateLastAssistantMeta(runSessionId, { ...outcome, turnTotals });
						} else if (errMsg) {
							const outcome = turnOutcomeMetadata('error', errMsg);
							sessionState.setStatusIn(runSessionId, 'Error');
							if (lastAssistantId) {
								sessionState.updateMessageIn(runSessionId, lastAssistantId, { ...outcome, turnTotals });
							}
							updateLastAssistantMeta(runSessionId, { ...outcome, turnTotals });
						} else {
							sessionState.setStatusIn(runSessionId, 'Ready');
							if (lastAssistantId) {
								sessionState.updateMessageIn(runSessionId, lastAssistantId, { turnStatus: 'completed', turnTotals });
							}
							updateLastAssistantMeta(runSessionId, { turnStatus: 'completed', turnTotals });
						}
					}
			}
			} catch (err) {
				if (signal.aborted || sessionState.getState(runSessionId).meter !== meter) return;
				const details = normalizeProviderError(err);
				const reason = details.message || 'Model request failed';
				const durationMs = Math.round(meter.snapshot().elapsedMs);
				const partial = currentAssistantId ? currentAssistant : null;
				const blocks = partial ? getMessageBlocks(partial) : [];
				const textContent = blocksToText(blocks);
				const turnTokens = partial ? requestUsage(partial.usage, partial.provider) : undefined;
				const meta = {
					...turnOutcomeMetadata('error', reason),
					turnDurationMs: durationMs,
					turnTotals,
					...(turnTokens ? { turnTokens } : {}),
				};
				const hadAssistant = lastAssistantId !== null;
				flushQueuedPatches();
				if (currentAssistantId) {
					sessionState.updateMessageIn(runSessionId, currentAssistantId, {
						content: textContent,
						blocks,
						streaming: false,
						...meta,
					});
				} else if (lastAssistantId) {
					sessionState.updateMessageIn(runSessionId, lastAssistantId, { ...meta, streaming: false });
				} else {
					const errId = genId();
					lastAssistantId = errId;
					sessionState.addMessageTo(runSessionId, {
						id: errId,
						role: 'assistant',
						content: '',
						blocks: [],
						streaming: false,
						model: persistedTurn.model,
						agent: persistedTurn.agent,
						...meta,
					});
				}
				if (currentAssistantId) {
					const content = partial ? historySafeAssistantContent(partial.content, pendingResults) : [];
					const errorAssistant: AssistantMessage = {
						...(partial ?? {
							role: 'assistant' as const,
							content: [],
							provider: persistedTurn.provider,
							model: persistedTurn.model,
							usage: emptyUsage(),
							stopReason: 'error' as const,
							timestamp: Date.now(),
						}),
						content,
						stopReason: 'error',
						errorMessage: reason,
						metadata: {
							...partial?.metadata,
							...persistedTurn,
							...meta,
							turnTokens: turnTokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							error: details,
							...(content.length === 0 ? { outcomeOnly: true } : {}),
						},
					};
					persistMessage(runSessionId, errorAssistant);
					currentAssistantId = null;
					currentAssistant = null;
				} else if (hadAssistant) {
					updateLastAssistantMeta(runSessionId, meta);
				} else {
					persistMessage(runSessionId, {
						role: 'assistant',
						content: [],
						provider: persistedTurn.provider,
						model: persistedTurn.model,
						usage: emptyUsage(),
						stopReason: 'error',
						errorMessage: reason,
						timestamp: Date.now(),
						metadata: { ...persistedTurn, ...meta, error: details, outcomeOnly: true },
					});
				}
				for (const [toolCallId, toolName] of pendingResults) {
					persistMessage(runSessionId, {
						role: 'toolResult',
						toolCallId,
						toolName,
						isError: true,
						timestamp: Date.now(),
						content: [{ type: 'text', text: `Turn failed: ${reason}` }],
						metadata: { ...persistedTurn },
					});
				}
				pendingResults.clear();
				sessionState.setStatusIn(runSessionId, 'Error');
			} finally {
				unsubscribe?.();
				meter.finish();
				clearTimeout(timer);
				if (activeTurns.current.get(runSessionId) === cancel) {
					activeTurns.current.delete(runSessionId);
					isStreamingRef.current = activeTurns.current.size > 0;
					if (sessionState.getState(runSessionId).meter === meter) {
						flushQueuedPatches();
						sessionState.set(runSessionId, { meter });
					}
				}
				// Never hold the event consumer behind a working-tree diff.
				if (snapshot && patchTarget) {
					const target = patchTarget;
					void snapshot.then(async hash => {
						if (!hash) return;
						const patch = await snapshotManager.current.patch(hash);
						if (patch.files.length) updatePersistedMessageMetadata(runSessionId, target, { patch });
					}).catch(error => {
						if (!signal.aborted) console.error('Snapshot patch failed:', error);
					});
				}
			}
		},
	[
			cancelTurn,
			renderedSelectedModel,
			selectedModelRef,
			renderedProvider,
			selectedProviderRef,
			renderedSelectedAgent,
			selectedAgentRef,
			renderedThinkingEffort,
			thinkingEffortRef,
			customProviders,
			getOrCreateAgent,
			revertPoint,
			sessionState,
			switchSession,
			sessionStore,
			sessionId,
			securityRef,
			snapshotManager,
			isStreamingRef,
			setRoute,
			setSubmitKey,
			setRevertPoint,
			discardRevert,
			promptHistoryService,
		],
	);

	const actionCtx: ActionContext = useMemo(() => ({
		onSubmitPrompt: submitPrompt,
		onOpenDialog: (dialog) => setDialogStep(dialog),
		onShowToast: showToast,
	}), [submitPrompt, setDialogStep]);

	const executeResolvedCommand = useCallback(
		async (
			resolved: ResolvedCommand,
			ctx: CommandRunContext,
		): Promise<{ dispatcher: DispatcherResult; action: ActionResult }> => {
			const dispatcher = await dispatchCommand(resolved, ctx);
			const action = dispatcher.actions.length > 0
				? await executeActions(dispatcher.actions, actionCtx)
				: { submitted: false as const };
			return { dispatcher, action };
		},
		[actionCtx],
	);

	const handleSubmit = useCallback(
		async (payload: PromptSubmitPayload) => {
			const { text: trimmed, attachments } = payload;
			if (!trimmed && attachments.length === 0) return;

			// Slash commands only work when there are no attachments. A partial slash token is UI
			// state, not a prompt; never send it to the model.
			if (!payload.containsPaste && attachments.length === 0 && trimmed.startsWith('/')) {
				const parsed = parseSlashCommand(trimmed, commandRegistry.slashNames);
				if (parsed.type === 'command') {
					const resolved = commandRegistry.resolve(parsed.command.name);
					if (resolved) {
						const { action } = await executeResolvedCommand(resolved, { source: 'slash', args: parsed.command.arguments });
						// Only reset draft/submitKey if the command did NOT produce a submit_prompt action.
						// submit_prompt actions are handled by submitPrompt which does its own reset.
						if (!action.submitted) {
							setDraftText('');
							setSlashSelected(0);
							setSubmitKey((k) => k + 1);
						}
						return;
					}
				}
				if (slashHead(trimmed)) {
					showToast('Select a slash command with tab or enter before submitting', 'warn');
					return;
				}
			}

			await submitPrompt(payload);
		},
		[commandRegistry, executeResolvedCommand, submitPrompt, setDraftText, setSlashSelected, setSubmitKey],
	);

	return {
		cancelTurn,
		handleSubmit,
		submitPrompt,
		executeResolvedCommand,
		persistMessage,
	};

}
