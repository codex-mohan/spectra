export interface TurnUsage {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export function requestUsage(usage: TurnUsage & { inputUncached?: number }, provider = '') {
	const { output, cacheRead = 0, cacheWrite = 0 } = usage;
	// OpenAI adapters supply inputUncached. Anthropic input already excludes cache reads.
	const input = usage.inputUncached ?? (/openai|copilot|opencode-go/i.test(provider)
		? Math.max(0, usage.input - cacheRead) : usage.input);
	return { input, output, cacheRead, cacheWrite };
}

export function cacheHitLabel(usage?: TurnUsage) {
	if (!usage) return '';
	const { input, cacheRead = 0, cacheWrite = 0 } = usage;
	const total = input + cacheRead + cacheWrite;
	return total ? `cache ${Math.round(100 * cacheRead / total)}%` : '';
}

export function cacheLabel(usage: TurnUsage) {
	return [usage.cacheRead && '⟳' + usage.cacheRead, usage.cacheWrite && '↥' + usage.cacheWrite].filter(Boolean).join(' ');
}

export function formatUsage(usage: TurnUsage) {
	return ('↑' + usage.input + ' ↓' + usage.output + ' ' + cacheLabel(usage)).trim();
}
