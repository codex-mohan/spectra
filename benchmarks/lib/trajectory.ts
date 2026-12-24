import { redactJsonLine, redactText } from './redact.js';
import type { TokenUsage } from './types.js';

export interface SpectraTerminalRecord {
	type: 'terminal';
	status?: string;
	error?: unknown;
	text?: string;
	turns?: number;
	sessionId?: string;
}

export interface ParsedSpectraOutput {
	sanitizedText: string;
	records: Array<Record<string, unknown>>;
	terminal: SpectraTerminalRecord | null;
	metrics: TokenUsage;
	turns: number;
	calls: number;
	eventCount: number;
	parseErrors: number;
}

function finiteNumber(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function optionalFiniteNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function emptyMetrics(): TokenUsage {
	return {
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		costUsd: null,
	};
}

export function extractSpectraMetrics(records: readonly unknown[]): {
	metrics: TokenUsage;
	turns: number;
	calls: number;
	eventCount: number;
	terminal: SpectraTerminalRecord | null;
} {
	const metrics = emptyMetrics();
	let turns = 0;
	let calls = 0;
	let eventCount = 0;
	let terminal: SpectraTerminalRecord | null = null;
	let sawCost = false;
	let costTotal = 0;

	for (const raw of records) {
		if (!raw || typeof raw !== 'object') continue;
		const record = raw as Record<string, unknown>;
		if (record.type === 'terminal') {
			terminal = record as unknown as SpectraTerminalRecord;
			continue;
		}
		if (record.type !== 'event' || !record.event || typeof record.event !== 'object') continue;
		eventCount++;
		const event = record.event as Record<string, unknown>;
		if (event.type === 'turn_start') turns++;
		if (event.type === 'tool_execution_start') calls++;
		if (event.type !== 'message_end' || !event.message || typeof event.message !== 'object') continue;
		const message = event.message as Record<string, unknown>;
		if (message.role !== 'assistant' || !message.usage || typeof message.usage !== 'object') continue;
		const usage = message.usage as Record<string, unknown>;
		metrics.inputTokens += finiteNumber(usage.input);
		metrics.cacheReadTokens += finiteNumber(usage.cacheRead);
		metrics.cacheWriteTokens += finiteNumber(usage.cacheWrite);
		metrics.outputTokens += finiteNumber(usage.output);
		const total = optionalFiniteNumber(usage.totalTokens);
		metrics.totalTokens += total ?? (
			finiteNumber(usage.input) + finiteNumber(usage.cacheRead) +
			finiteNumber(usage.cacheWrite) + finiteNumber(usage.output)
		);
		if (usage.cost && typeof usage.cost === 'object') {
			const cost = optionalFiniteNumber((usage.cost as Record<string, unknown>).total);
			if (cost !== null) {
				sawCost = true;
				costTotal += cost;
			}
		}
	}

	if (turns === 0 && terminal && Number.isFinite(terminal.turns)) {
		turns = terminal.turns ?? 0;
	}
	if (sawCost) metrics.costUsd = costTotal;
	return { metrics, turns, calls, eventCount, terminal };
}

export function parseSpectraJsonl(
	input: string,
	knownSecrets: readonly string[] = [],
): ParsedSpectraOutput {
	const rawLines = input.split(/\r?\n/);
	const trailingNewline = /\r?\n$/.test(input);
	if (trailingNewline && rawLines.at(-1) === '') rawLines.pop();

	const sanitizedLines: string[] = [];
	const records: Array<Record<string, unknown>> = [];
	let parseErrors = 0;

	for (const line of rawLines) {
		const sanitized = redactJsonLine(line, knownSecrets);
		sanitizedLines.push(sanitized);
		const trimmed = sanitized.trim();
		if (!trimmed.startsWith('{')) {
			parseErrors++;
			continue;
		}
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === 'object') {
				records.push(parsed as Record<string, unknown>);
			} else {
				parseErrors++;
			}
		} catch {
			parseErrors++;
		}
	}

	const extracted = extractSpectraMetrics(records);
	return {
		sanitizedText: `${sanitizedLines.join('\n')}${trailingNewline ? '\n' : ''}`,
		records,
		...extracted,
		parseErrors,
	};
}

export function plainTextFallback(input: string, knownSecrets: readonly string[] = []): {
	sanitizedText: string;
	text: string;
	metrics: TokenUsage;
} {
	const sanitized = redactText(input, knownSecrets);
	return {
		sanitizedText: sanitized,
		text: sanitized.slice(0, 4_000),
		metrics: emptyMetrics(),
	};
}

export function buildTrajectoryDocument(input: {
	provider: string;
	model: string;
	reasoningEffort: string;
	parsed: ParsedSpectraOutput;
	agent: Record<string, unknown>;
	verifier?: Record<string, unknown>;
}): Record<string, unknown> {
	return {
		schemaVersion: 1,
		format: 'spectra-benchmark-trajectory-v1',
		agent: {
			name: 'spectra',
			provider: input.provider,
			model: input.model,
			reasoningEffort: input.reasoningEffort,
		},
		metrics: input.parsed.metrics,
		turns: input.parsed.turns,
		calls: input.parsed.calls,
		eventCount: input.parsed.eventCount,
		terminal: input.parsed.terminal,
		outcome: input.agent,
		verifier: input.verifier ?? null,
		events: input.parsed.records,
	};
}
