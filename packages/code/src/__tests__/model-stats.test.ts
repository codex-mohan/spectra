import { it, expect } from 'vitest';
import { modelStats, price, shortLimit } from '../tui/utils/model-stats.js';

it('keeps both picker views to two rows and distinguishes unknown from free', () => {
	const model = { id: 'test', name: 'Test', supportsTools: false, supportedInputs: ['image/png'] };
	const stats = modelStats(model, [], false);
	expect(stats).toHaveLength(2);
	expect(stats[1]).toContain('Tools × · reasoning — · vision ✓');
	expect(price(undefined)).toBe('—');
	expect(price(0)).toBe('$0');
	expect(shortLimit(128000)).toBe('128k');
	const local = modelStats(model, [{ provider: 'fixture', model: 'test', recordedAt: 1,
		inputTokens: 10, outputTokens: 80, generationMs: 2000, firstTokenMs: 125, costUsd: 0.01 }], true);
	expect(local).toHaveLength(2);
	expect(local[0]).toContain('40 t/s · first token 125 ms');
});
