import { TurnMeter } from '../services/turn-meter.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const keyboard = vi.hoisted(() => ({ handler: (_key: any) => {} }));
vi.mock('react', () => ({
	useRef: (current: unknown) => ({ current }),
	useCallback: (fn: unknown) => fn,
	useMemo: (fn: () => unknown) => fn(),
	useEffect: () => {},
}));
vi.mock('@opentui/react', () => ({ useKeyboard: (fn: typeof keyboard.handler) => { keyboard.handler = fn; } }));
vi.mock('../tui/components/toast.js', () => ({ showToast: vi.fn() }));
vi.mock('../services/usage-store.js', () => ({ recordUsageCost: vi.fn() }));
vi.mock('../tools/index.js', () => ({ getToolStreamingDisplay: vi.fn() }));

import { useAppKeyboard } from '../tui/hooks/use-app-keyboard.js';
import { useChatSubmit } from '../tui/hooks/use-chat-submit.js';

describe('permission keyboard ownership', () => {
	it.each(['return', 'enter', 'escape', 'up', 'down', 'left', 'right'])(
		'does not send %s to a stale message-controls handler', (name) => {
			const staleRevertHandler = vi.fn();
			useAppKeyboard({
				permissionRequest: { id: 'permission-1' },
				dialogKeyHandler: { current: staleRevertHandler },
			} as unknown as Parameters<typeof useAppKeyboard>[0]);
			keyboard.handler({ name });
			expect(staleRevertHandler).not.toHaveBeenCalled();
		},
	);

	it('still routes keys to an active shared dialog', () => {
		const handler = vi.fn();
		useAppKeyboard({
			permissionRequest: null,
			msgControls: { id: 'message-1' },
			dialogKeyHandler: { current: handler },
		} as unknown as Parameters<typeof useAppKeyboard>[0]);
		keyboard.handler({ name: 'return' });
		expect(handler).toHaveBeenCalledOnce();
	});
});

describe('drafts typed during a response', () => {
	beforeEach(() => vi.clearAllMocks());
	it.each(['completed', 'error', 'interrupted', 'superseded', 'connecting', 'tool'])('preserves the next draft when the stream is %s', async (outcome) => {
		let finish!: () => void;
		let started!: () => void;
		const pending = new Promise<void>((resolve) => { finish = resolve; });
		const streaming = new Promise<void>((resolve) => { started = resolve; });
		let draft = 'first prompt';
		const resetInput = vi.fn(() => { draft = ''; });
		const state: { meter?: TurnMeter; status: string } = { status: 'Ready' };
		const ref = <T,>(current: T) => ({ current });
		let signal: AbortSignal | undefined;
		const messages: any[] = [];
		const addMessage = vi.fn();
		const isStreamingRef = ref(false);
		const hook = useChatSubmit({
			sessionId: ref('session-1'),
			selectedAgentRef: ref('build'), selectedModelRef: ref('test-model'),
			selectedProviderRef: ref('openai'), thinkingEffortRef: ref(undefined),
			revertPoint: null,
			sessionStore: ref({ get: () => undefined, addMessage }),
			sessionState: { set: (_id: string, patch: object) => Object.assign(state, patch),
				getState: () => state, addMessageTo: (_id: string, message: any) => messages.push(message),
				setMessagesIn: (_id: string, update: (items: any[]) => any[]) => messages.splice(0, messages.length, ...update(messages)),
				updateMessageIn: (_id: string, id: string, patch: object) => Object.assign(messages.find(m => m.id === id), patch),
				setStatusIn: vi.fn(), setTokenUsageIn: vi.fn(), setElapsedMsIn: vi.fn(), setTokPerSecIn: vi.fn() },
			getPromptEstimate: () => 0, recordContextUsage: vi.fn(),
			snapshotManager: ref({ track: async () => undefined }),
			promptHistoryService: ref({ append: vi.fn() }),
			isStreamingRef,
			setDraftText: (text: string) => { draft = text; }, setSubmitKey: resetInput,
			setSlashSelected: vi.fn(), setTokPerSec: vi.fn(), setElapsedMs: vi.fn(),
			setRoute: vi.fn(),
			getOrCreateAgent: async (...args: any[]) => {
				if (outcome === 'connecting') {
					signal = args.at(-1);
					started();
					await pending;
				}
				return { async *run(_msg: unknown, options: { signal: AbortSignal }) {
					signal = options.signal;
					if (outcome === 'tool') {
						const message = { role: 'assistant', provider: 'openai', stopReason: 'toolUse',
							usage: { input: 15, output: 3 }, content: [{ type: 'toolCall', name: 'task', id: 't', arguments: {} }] };
						yield { type: 'message_start', message };
						yield { type: 'message_end', message };
						yield { type: 'tool_execution_start', toolName: 'task', toolCallId: 't', args: {} };
						yield { type: 'tool_execution_update', toolName: 'task', toolCallId: 't',
							partialResult: { content: [{ type: 'text', text: 'progress' }] } };
					}
					started();
					await pending;
					if (outcome === 'error') throw new Error('stream failed');
					if (outcome !== 'superseded') yield { type: 'agent_end', messages: [] };
				} };
			},
		} as unknown as Parameters<typeof useChatSubmit>[0]);
		const run = hook.submitPrompt({ text: 'first prompt', attachments: [] });
		await Promise.race([streaming, run.then(() => { throw new Error(messages.at(-1)?.content || 'Ended early'); })]);
		expect(state.meter?.active).toBe(true);
		expect(resetInput).toHaveBeenCalledOnce();
		draft = 'keep this next message';
		const first = state.meter;
		if (outcome === 'superseded') state.meter = new TurnMeter();
		if (outcome === 'tool') {
			await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({ content: 'progress', streaming: true }));
		}
		if (['tool', 'connecting', 'interrupted'].includes(outcome)) {
			useAppKeyboard({
				isStreamingRef, sessionId: ref('session-1'), draftText: draft, abortSession: hook.cancelTurn,
			} as unknown as Parameters<typeof useAppKeyboard>[0]);
			keyboard.handler({ name: 'escape' });
			expect(isStreamingRef.current).toBe(false);
			expect(signal?.aborted).toBe(true);
			expect(first?.active).toBe(false);
			expect(state.status).toBe('Interrupted');
			if (outcome === 'tool') {
				expect(messages.at(-1).streaming).toBe(false);
				expect(addMessage).toHaveBeenLastCalledWith('session-1', expect.objectContaining({
					role: 'toolResult', toolCallId: 't', isError: true,
				}));
			}
			await run; // Must resolve before the provider releases its pending request.
		}
		finish();
		await run;
		expect(first?.active).toBe(false);
		expect(state.meter?.active).toBe(outcome === 'superseded');
		expect(draft).toBe('keep this next message');
		expect(resetInput).toHaveBeenCalledOnce();
	});
});

describe('interrupted turn persistence', () => {
	beforeEach(() => vi.clearAllMocks());

	it('persists partial assistant text with the interruption reason for session reopen', async () => {
		let started!: () => void;
		let release!: () => void;
		const pending = new Promise<void>((resolve) => { release = resolve; });
		const streaming = new Promise<void>((resolve) => { started = resolve; });
		const state: { meter?: TurnMeter; status: string } = { status: 'Ready' };
		const messages: any[] = [];
		const persisted: any[] = [];
		const ref = <T,>(current: T) => ({ current });
		const hook = useChatSubmit({
			sessionId: ref('session-1'),
			selectedAgentRef: ref('build'), selectedModelRef: ref('test-model'),
			selectedProviderRef: ref('openai'), thinkingEffortRef: ref(undefined),
			revertPoint: null,
			sessionStore: ref({ get: () => undefined, addMessage: (_id: string, message: any) => persisted.push(message) }),
			sessionState: {
				set: (_id: string, patch: object) => Object.assign(state, patch),
				getState: () => state,
				addMessageTo: (_id: string, message: any) => messages.push(message),
				setMessagesIn: (_id: string, update: (items: any[]) => any[]) => messages.splice(0, messages.length, ...update(messages)),
				updateMessageIn: (_id: string, id: string, patch: object) => Object.assign(messages.find((m) => m.id === id), patch),
				setStatusIn: (_id: string, status: string) => { state.status = status; },
				setTokenUsageIn: vi.fn(), setElapsedMsIn: vi.fn(), setTokPerSecIn: vi.fn(),
			},
			getPromptEstimate: () => 0, recordContextUsage: vi.fn(),
			snapshotManager: ref({ track: async () => undefined }),
			promptHistoryService: ref({ append: vi.fn() }),
			isStreamingRef: ref(false),
			setDraftText: vi.fn(), setSubmitKey: vi.fn(), setSlashSelected: vi.fn(),
			setTokPerSec: vi.fn(), setElapsedMs: vi.fn(), setRoute: vi.fn(),
			getOrCreateAgent: async () => ({
				async *run() {
					const message = {
						role: 'assistant', provider: 'openai', model: 'test-model',
						usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
						content: [{ type: 'text', text: 'Partial answer' }], stopReason: 'stop', timestamp: Date.now(),
					};
					yield { type: 'message_start', message };
					yield {
						type: 'message_update', message,
						assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial answer', partial: message },
					};
					started();
					await pending;
				},
			}),
		} as unknown as Parameters<typeof useChatSubmit>[0]);

		const run = hook.submitPrompt({ text: 'first prompt', attachments: [] });
		await streaming;
		hook.cancelTurn('session-1');
		release();
		await run;

		expect(messages.at(-1)).toMatchObject({
			role: 'assistant',
			content: 'Partial answer',
			streaming: false,
			turnStatus: 'interrupted',
			turnReason: 'Interrupted by user',
		});
		const assistant = persisted.find((message) => message.role === 'assistant');
		expect(assistant).toMatchObject({
			role: 'assistant',
			content: [{ type: 'text', text: 'Partial answer' }],
			stopReason: 'aborted',
			errorMessage: 'Interrupted by user',
			metadata: expect.objectContaining({
				turnStatus: 'interrupted',
				turnReason: 'Interrupted by user',
			}),
		});
		expect(persisted).toContainEqual(expect.objectContaining({
			role: 'user', content: '[Response interrupted by user]', metadata: { hidden: true },
		}));
	});
});
