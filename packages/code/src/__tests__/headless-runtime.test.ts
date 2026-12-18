import { describe, expect, it, vi } from 'vitest';
const fakeRun = vi.hoisted(() => vi.fn());
vi.mock('@mohanscodex/spectra-agent', () => ({ Agent: class { run(...args: unknown[]) { return fakeRun(...args); } } }));
import { runHeadless, runHeadlessCli } from '../runtime/headless.js';

async function* events(count: number) {
	for (let i = 0; i < count; i++) {
		yield { type: 'turn_start' };
		yield { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: `turn${i}` } };
	}
}

describe('headless runtime', () => {
	it('runs beyond ten turns and accumulates text from the injected provider', async () => {
		const seen: AbortSignal[] = [];
		const result = await runHeadless({ input: 'work', maxTurns: 12 }, {
			execute: async function* (_options, signal) { seen.push(signal); yield* events(12); },
		});
		expect(result).toMatchObject({ status: 'completed', text: 'turn0turn1turn2turn3turn4turn5turn6turn7turn8turn9turn10turn11', turns: 12 });
		expect(seen).toHaveLength(1);
		expect(seen[0].aborted).toBe(false);
	});

	it('returns a denied terminal result when a tool reports denial', async () => {
		const result = await runHeadless({ input: 'write file' }, {
			execute: async function* () { yield { type: 'turn_start' }; yield { type: 'tool_execution_end', isError: true, result: { denied: true, content: [{ type: 'text', text: 'Approval required' }] } }; },
		});
		expect(result).toMatchObject({ status: 'denied', turns: 1, error: 'Approval required' });
	});

	it('keeps ordinary tool failures recoverable for the agent', async () => {
		const result = await runHeadless({ input: 'recover' }, {
			execute: async function* () {
				yield { type: 'turn_start' };
				yield { type: 'tool_execution_end', isError: true, result: { content: [{ type: 'text', text: 'File not found' }] } };
				yield { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'recovered' } };
			},
		});
		expect(result).toMatchObject({ status: 'completed', text: 'recovered' });
	});

	it('rejects missing input and invalid CLI limits without invoking a provider', async () => {
		const empty = await runHeadless({ input: '  ' }, { execute: () => { throw new Error('must not execute'); } });
		expect(empty.status).toBe('error');
		let err = '';
		const code = await runHeadlessCli({ input: 'task', maxTurns: 0 }, { stderr: { write: s => { err += s; } } });
		expect(code).toBe(2);
		expect(err).toContain('Invalid arguments');
	});

	it('times out an unresponsive provider and reports provider failures', async () => {
		const timed = await runHeadless({ input: 'slow', maxTimeMs: 5 }, {
			execute: async function* (_options, signal) { await new Promise(resolve => setTimeout(resolve, 15)); yield { type: 'text_delta', delta: 'late' }; expect(signal.aborted).toBe(true); },
		});
		expect(timed.status).toBe('interrupted');
		const failed = await runHeadless({ input: 'bad' }, { execute: async function* () { throw new Error('fixture failure'); } });
		expect(failed).toMatchObject({ status: 'error', error: 'fixture failure' });
	});

	it('runs the real CLI path with piped input and emits one versioned JSONL terminal', async () => {
		fakeRun.mockImplementation(async function* (input: string) { yield { type: 'turn_start' }; yield { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: input } }; });
		let out = '', err = '';
		const code = await runHeadlessCli({ input: '', format: 'jsonl' }, {
			stdin: (async function* () { yield 'from stdin'; })(),
			stdout: { write: value => { out += value; } }, stderr: { write: value => { err += value; } },
		}, { execute: async function* (options) { yield { type: 'turn_start' }; yield { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: options.input } }; } });
		expect(code).toBe(0);
		expect(err).toBe('');
		const lines = out.trim().split('\n');
		expect(lines).toHaveLength(3);
		expect(lines.slice(0, 2).map(line => JSON.parse(line).type)).toEqual(['event', 'event']);
		expect(JSON.parse(lines[2])).toMatchObject({ version: 1, type: 'terminal', status: 'completed', text: 'from stdin', turns: 1 });
	});

	it('forwards external cancellation and resumes the requested session', async () => {
		const abort = new AbortController();
		const interrupted = runHeadless({ input: 'stop' }, { signal: abort.signal, execute: async function* (_options, signal) {
			await new Promise(resolve => setTimeout(resolve, 10));
			expect(signal.aborted).toBe(true);
			yield { type: 'text_delta', delta: 'partial' };
		} });
		abort.abort();
		expect((await interrupted).status).toBe('interrupted');

		let received = '';
		const code = await runHeadlessCli({ input: 'continue', sessionId: 'session-123' }, {
			stdout: { write: () => {} }, stderr: { write: () => {} },
		}, { execute: async function* options(_options) { received = _options.sessionId ?? ''; yield { type: 'text_delta', delta: 'done' }; } });
		expect(code).toBe(0);
		expect(received).toBe('session-123');
	});
});
