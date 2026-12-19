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
