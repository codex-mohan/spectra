import { expect, it } from 'vitest';
import { requestUsage, formatUsage } from '../tui/utils/turn-usage.js';
import { sdkMessagesToChatMessages } from '../tui/utils/session-messages.js';

it('replays inclusive legacy totals without adding cached prefixes twice', () => {
	const { messages } = sdkMessagesToChatMessages({ messages: [
		{ role: 'assistant', content: [], usage: { input: 8679, output: 614 } },
		{ role: 'toolResult', content: [] },
		{ role: 'assistant', content: [], provider: 'opencode-go',
			usage: { input: 9591, inputUncached: 375, cacheRead: 9216, output: 222 },
			metadata: { turnTotals: { input: 18270, output: 836, cacheRead: 9216 } } },
	] });
	expect(formatUsage(messages[2].turnTotals!)).toBe('↑9054 ↓836 ⟳9216');
});

it('keeps exclusive input and cache writes separate', () => {
	expect(formatUsage(requestUsage({ input: 23, cacheRead: 120, cacheWrite: 90, output: 5 }, 'anthropic')))
		.toBe('↑23 ↓5 ⟳120 ↥90');
});

import { TurnMeter } from '../services/turn-meter.js';
import type { AgentEvent } from '@mohanscodex/spectra-agent';

it('smooths partial usage, then replaces it with the exact call once', () => {
	const meter = new TurnMeter();
	const message = { role: 'assistant', provider: 'opencode-go', usage: { input: 0, output: 0 } };
	meter.observe({ type: 'message_start', message } as AgentEvent, 1200);
	meter.observe({ type: 'message_update', message, assistantMessageEvent: { type: 'toolcall_delta', delta: 'x'.repeat(400) } } as AgentEvent);
	const now = performance.now();
	const first = meter.snapshot(now + 50);
	expect(first.output).toBeGreaterThan(0);
	expect(meter.snapshot(now + 100).output).toBeGreaterThan(first.output);
	message.usage = { input: 9591, output: 222 };
	const end = { type: 'message_end', message: { ...message, usage: { ...message.usage, cacheRead: 9216 } } } as AgentEvent;
	meter.observe(end);
	meter.finish();
	expect(meter.snapshot()).toMatchObject({ estimated: false, input: 375, output: 222, cacheRead: 9216 });
});
