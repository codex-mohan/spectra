import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChatMessage } from '../tui/types.js';

vi.mock('@opentui/core', () => ({
	RGBA: class RGBA {
		static fromHex(value: string) { return value; }
	},
	SyntaxStyle: class SyntaxStyle {
		static fromStyles(value: unknown) { return value; }
	},
}));

describe('session cost hydration', () => {
	it('sums stored usage cost instead of repricing turns', async () => {
		// Dynamic import keeps the hoisted OpenTUI mock in place before the module loads.
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'assistant',
					content: 'First',
					timestamp: Date.now(),
					usage: {
						input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
						cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
					},
				},
				{
					role: 'assistant',
					content: 'Second',
					timestamp: Date.now(),
					usage: {
						input: 20, output: 10, cacheRead: 100, cacheWrite: 5, totalTokens: 30,
						cost: { input: 0.02, output: 0.04, cacheRead: 0.001, cacheWrite: 0.001, total: 0.062 },
					},
				},
			],
		});

		expect(converted.costSoFar).toBeCloseTo(0.092, 6);
		expect(converted.tokenUsage).toEqual({ input: 20, output: 15 });
	});

	it('hydrates aggregated turn totals separately from per-message usage', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [{
				role: 'assistant',
				content: 'Final',
				timestamp: Date.now(),
				usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 },
				metadata: {
					turnStatus: 'completed',
					turnTokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
					turnTotals: { input: 120, output: 40, cacheRead: 0, cacheWrite: 0 },
				},
			}],
		});

		expect(converted.messages[0]).toMatchObject({
			turnStatus: 'completed',
			turnTokens: { input: 20, output: 10 },
			turnTotals: { input: 120, output: 40 },
		});
	});

	it('preserves background completion metadata on the synthetic user message', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const completion = { jobNumber: 13, producer: 'bash', jobId: 'bg_13', state: 'completed', queuedAt: 1, settledAt: 2 };
		const converted = sdkMessagesToChatMessages({
			messages: [{
				role: 'user',
				content: '<task id="bg_13" state="completed">…</task>',
				timestamp: Date.now(),
				metadata: { backgroundCompletion: completion },
			}],
		});
		expect(converted.messages[0]).toMatchObject({ role: 'user', metadata: { backgroundCompletion: completion } });
	});

	it('keeps legacy turns without stored cost at zero', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'claude-sonnet-4-5',
			messages: [{
				role: 'assistant',
				content: 'Legacy',
				timestamp: Date.now(),
				usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
			}],
		});

		expect(converted.costSoFar).toBe(0);
	});
});

describe('agent history filtering', () => {
	it('drops outcome-only assistant records before restoring model history', async () => {
		const { filterHistoryForAgent } = await import('../services/session-history.js');
		const history = filterHistoryForAgent([
			{ role: 'user', content: 'hello', timestamp: 1 },
			{
				role: 'assistant', content: [], provider: 'openai', model: 'test-model',
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
				stopReason: 'error', errorMessage: 'Request timed out', timestamp: 2,
				metadata: { outcomeOnly: true },
			},
			{
				role: 'assistant', content: [{ type: 'text', text: 'Partial answer' }], provider: 'openai', model: 'test-model',
				usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
				stopReason: 'error', errorMessage: 'Network reset', timestamp: 3,
			},
		] as any);

		expect(history).toHaveLength(2);
		expect(history[1]?.role).toBe('assistant');
	});
});

describe('session message hydration', () => {
	it('hydrates persisted file attachments with display badges', async () => {
		// Dynamic import keeps the hoisted OpenTUI mock in place before the module loads.
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'Review this file' },
						{
							type: 'file',
							mime: 'text/typescript',
							filename: 'example.ts',
							url: 'file:///tmp/example.ts',
							metadata: { sizeBytes: 42 },
						},
					],
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages[0].attachments).toHaveLength(1);
		expect(converted.messages[0].attachments?.[0].badge.color).toBeTruthy();
		expect(converted.messages[0].attachments?.[0].filename).toBe('example.ts');
	});

	it('restores hidden LSP diagnostics as compact system notes', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'user',
					content: [{ type: 'text', text: 'LSP diagnostics for src/broken.ts (1 error)\n1:7 error: bad type' }],
					metadata: { hidden: true, hiddenSystem: true, meta: 'LSP diagnostics' },
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages).toHaveLength(1);
		expect(converted.messages[0]).toMatchObject({
			role: 'user',
			hiddenSystem: true,
			meta: 'LSP diagnostics',
		});
	});

	it('recognizes legacy LSP notes that were saved as plain user messages', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'user',
					content: 'LSP diagnostics for src/broken.ts (1 error)\n1:7 error: bad type',
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages[0]).toMatchObject({
			hiddenSystem: true,
			meta: 'LSP diagnostics',
		});
	});

	it('drops hidden background notes from the transcript', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'user',
					content: 'injected background result',
					metadata: { hidden: true },
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages).toHaveLength(0);
	});

	it('hydrates delivered steering messages as normal user messages', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'user',
					content: 'Queued text',
					metadata: { steeringStatus: 'sent' },
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages[0]).toMatchObject({
			role: 'user',
			content: 'Queued text',
			model: 'test-model',
		});
		expect(converted.messages[0]).not.toHaveProperty('steeringStatus');
	});

	it('hydrates subagent tool result arguments from assistant tool calls', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [
				{
					role: 'assistant',
					content: [
						{
							type: 'toolCall',
							id: 'call-read',
							name: 'read',
							arguments: { path: 'crates/spectra-rs/src/circuit_breaker.rs' },
						},
					],
					stopReason: 'toolUse',
					timestamp: Date.now(),
				},
				{
					role: 'toolResult',
					toolCallId: 'call-read',
					toolName: 'read',
					content: [{ type: 'text', text: 'file contents' }],
					isError: false,
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages[1]).toMatchObject({
			role: 'tool',
			meta: 'read({"path":"crates/spectra-rs/src/circuit_breaker.rs"})',
			content: 'file contents',
		});
	});

	it('uses persisted agent metadata instead of the session default for historical turns', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			agent: 'build',
			messages: [
				{
					role: 'assistant',
					content: [{ type: 'text', text: 'debug result' }],
					stopReason: 'stop',
					metadata: { agent: 'debug' },
					timestamp: Date.now(),
				},
				{
					role: 'toolResult',
					toolCallId: 'call',
					toolName: 'read',
					content: [{ type: 'text', text: 'output' }],
					isError: false,
					metadata: { agent: 'debug' },
					timestamp: Date.now(),
				},
			],
		});

		expect(converted.messages[0]?.agent).toBe('debug');
		expect(converted.messages[1]?.agent).toBe('debug');
	});

	it('renders persisted provider failures instead of a blank assistant turn', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [{
				role: 'assistant',
				content: [],
				provider: 'openai',
				model: 'test-model',
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
				stopReason: 'error',
				errorMessage: 'Request timed out',
				metadata: { error: { kind: 'timeout', retryable: true, responseBody: 'retained for diagnostics' } },
				timestamp: Date.now(),
			}],
		});

		expect(converted.messages[0]).toMatchObject({
			role: 'assistant',
			content: '',
			turnStatus: 'error',
			turnReason: 'Request timed out',
		});
	});

	it('preserves partial content and the failure reason when reopening a failed turn', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [{
				role: 'assistant',
				content: [{ type: 'text', text: 'Partial answer before the connection dropped' }],
				provider: 'openai',
				model: 'test-model',
				usage: { input: 20, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 27 },
				stopReason: 'error',
				errorMessage: 'Network connection reset',
				metadata: { turnStatus: 'error', turnReason: 'Network connection reset' },
				timestamp: Date.now(),
			}],
		});

		expect(converted.messages[0]).toMatchObject({
			role: 'assistant',
			content: 'Partial answer before the connection dropped',
			turnStatus: 'error',
			turnReason: 'Network connection reset',
		});
		expect(converted.messages[0]?.blocks).toEqual([
			{ type: 'text', content: 'Partial answer before the connection dropped' },
		]);
	});

	it('preserves partial content and the interruption reason when reopening an interrupted turn', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [{
				role: 'assistant',
				content: [{ type: 'text', text: 'Partial interrupted answer' }],
				provider: 'openai',
				model: 'test-model',
				usage: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 16 },
				stopReason: 'aborted',
				errorMessage: 'Interrupted by user',
				metadata: { turnStatus: 'interrupted', turnReason: 'Interrupted by user' },
				timestamp: Date.now(),
			}],
		});

		expect(converted.messages[0]).toMatchObject({
			role: 'assistant',
			content: 'Partial interrupted answer',
			turnStatus: 'interrupted',
			turnReason: 'Interrupted by user',
		});
	});

	it('round-trips a partial failure outcome through SQLite reopen', async () => {
		const { SessionStore } = await import('../services/session-store.js');
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const dir = mkdtempSync(join(tmpdir(), 'spectra-outcome-'));
		let reopened: InstanceType<typeof SessionStore> | undefined;
		try {
			const store = new SessionStore(dir);
			const session = store.create({ title: 'Failed turn', model: 'test-model', provider: 'openai' });
			store.addMessage(session.id, { role: 'user', content: 'Explain this', timestamp: 1 });
			store.addMessage(session.id, {
				role: 'assistant',
				content: [{ type: 'text', text: 'Partial answer' }],
				provider: 'openai',
				model: 'test-model',
				usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25 },
				stopReason: 'error',
				errorMessage: 'Rate limit exceeded',
				timestamp: 2,
				metadata: {
					turnStatus: 'error',
					turnReason: 'Rate limit exceeded',
					turnTokens: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0 },
				},
			});
			store.close();

			reopened = new SessionStore(dir);
			const loaded = reopened.get(session.id);
			const converted = sdkMessagesToChatMessages(loaded!);

			expect(converted.messages[1]).toMatchObject({
				role: 'assistant',
				content: 'Partial answer',
				turnStatus: 'error',
				turnReason: 'Rate limit exceeded',
			});
		} finally {
			reopened?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('migrates legacy synthetic error blocks into the structured outcome', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [{
				role: 'assistant',
				content: [{ type: 'text', text: '[error] Request timed out' }],
				provider: 'openai',
				model: 'test-model',
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
				stopReason: 'error',
				timestamp: Date.now(),
			}],
		});

		expect(converted.messages[0]).toMatchObject({
			role: 'assistant',
			content: '',
			turnStatus: 'error',
			turnReason: 'Request timed out',
		});
		expect(converted.messages[0]?.blocks).toEqual([]);
	});

	it('preserves structured Ask details for transcript rendering', async () => {
		const { sdkMessagesToChatMessages } = await import('../tui/utils/session-messages.js');
		const details = {
			results: [{
				id: 'storage',
				question: 'Which storage backend?',
				options: ['SQLite', 'PostgreSQL'],
				multi: false,
				selectedOptions: ['SQLite'],
			}],
		};
		const converted = sdkMessagesToChatMessages({
			model: 'test-model',
			messages: [{
				role: 'toolResult',
				toolCallId: 'ask-1',
				toolName: 'ask',
				content: [{ type: 'text', text: 'User answers:\nstorage: SQLite' }],
				details,
				isError: false,
				timestamp: Date.now(),
			}],
		});

		expect(converted.messages[0]?.toolDetails).toMatchObject(details);
	});

	it('sums every completed turn for session token totals', async () => {
		const { sumTurnTokens } = await import('../tui/utils/session-messages.js');
		const messages = [
			{ id: 'user', role: 'user', content: 'First turn' },
			{ id: 'first', role: 'assistant', content: 'One', turnTokens: { input: 100, output: 25, cacheRead: 900, cacheWrite: 40 } },
			{ id: 'second', role: 'assistant', content: 'Two', turnTokens: { input: 180, output: 40, cacheRead: 60 } },
			{ id: 'tool', role: 'tool', content: 'Result' },
		] satisfies ChatMessage[];

		expect(sumTurnTokens(messages)).toEqual({ input: 280, output: 65, cacheRead: 960, cacheWrite: 40 });
	});

	it('formats persisted image dimensions for the attachment row', async () => {
		const { formatAttachmentMetadata } = await import('../tui/utils/file-visuals.js');
		expect(formatAttachmentMetadata({ metadata: { width: 300, height: 400, sizeBytes: 1_536 } })).toBe('300×400 1.5KB');
	});
});
