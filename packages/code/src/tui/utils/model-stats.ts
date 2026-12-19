import type { ModelInfo } from '@mohanscodex/spectra-ai';
import type { UsageCostEntry } from '../../services/usage-store.js';

export function shortLimit(value?: number) {
	if (!value) return '—';
	if (value < 1000) return String(value);
	const unit = value >= 1e6 ? 1e6 : 1e3;
	return Number((value / unit).toFixed(2)) + (unit === 1e6 ? 'M' : 'k');
}

export function price(value?: number) {
	return value == null ? '—' : '$' + Number(value.toPrecision(4));
}

export function modelStats(model: ModelInfo, calls: UsageCostEntry[], details: boolean) {
	const rate = model.cost;
	if (details) {
		const timed = calls.filter(call => (call.generationMs ?? 0) > 0);
		const duration = timed.reduce((sum, call) => sum + call.generationMs!, 0);
		const output = timed.reduce((sum, call) => sum + call.outputTokens, 0);
		const first = calls.flatMap(call => call.firstTokenMs == null ? [] : [call.firstTokenMs]);
		return [
			'Local · ' + calls.length + ' calls · ' + price(calls.length ? calls.reduce((sum, call) => sum + call.costUsd, 0) : undefined)
				+ ' · ' + (duration ? Math.round(output * 1000 / duration) : '—') + ' t/s · first token '
				+ (first.length ? Math.round(first.reduce((a, b) => a + b, 0) / first.length) + ' ms' : '—'),
			'Cache read/write per 1M ' + price(rate?.cacheRead) + ' / ' + price(rate?.cacheWrite)
				+ ' · input ' + (model.supportedInputs?.join(', ') || '—'),
		];
	}
	const flag = (value?: boolean) => value == null ? '—' : value ? '✓' : '×';
	return [
		'Context ' + shortLimit(model.contextWindow) + ' · output ' + shortLimit(model.maxTokens)
			+ ' · in/out per 1M ' + price(rate?.input) + ' / ' + price(rate?.output),
		'Tools ' + flag(model.supportsTools) + ' · reasoning ' + flag(model.reasoning)
			+ ' · vision ' + flag(model.supportedInputs?.some(type => type.startsWith('image'))) + ' · ' + model.id,
	];
}
