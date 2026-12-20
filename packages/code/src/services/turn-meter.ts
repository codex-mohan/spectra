import type { AgentEvent } from '@mohanscodex/spectra-agent';
import { requestUsage } from '../tui/utils/turn-usage.js';
import type { JobRecord } from './job-registry.js';

// Runtime only. Never write a SQLite record per delta.
export const jobMeters = new WeakMap<JobRecord, TurnMeter>();
const STREAM_GAP_MS = 1500;

export class TurnMeter {
	readonly total = requestUsage({ input: 0, output: 0 });
	private partial = requestUsage({ input: 0, output: 0 });
	private chars = 0;
	private started = performance.now();
	private ended?: number;
	private lastTick = this.started;
	private visible = { input: 0, output: 0 };
	private generating = false;
	private sample?: { time: number; output: number };
	private streamedTokens = 0;
	private streamingMs = 0;

	get averageSpeed() {
		return this.streamingMs >= 500 ? this.streamedTokens * 1000 / this.streamingMs : 0;
	}

	// Only intervals bounded by output deltas contribute to generation speed.
	private sampleOutput(output: number, time = performance.now()) {
		const previous = this.sample;
		if (previous && time - previous.time < STREAM_GAP_MS && output >= previous.output) {
			this.streamingMs += time - previous.time;
			this.streamedTokens += output - previous.output;
		}
		this.sample = { time, output };
	}
	private tools = new Map<string, string>();
	private phase = 'Connecting';

	get elapsedMs() {
		return (this.ended ?? performance.now()) - this.started;
	}

	get active() {
		return this.ended === undefined;
	}

	get runningTools() {
		return this.active ? this.tools.size : 0;
	}

	get activity(): string {
		if (this.runningTools > 1) return 'Running tools';
		return this.tools.values().next().value ?? this.phase;
	}

	get usingTool() {
		return this.active && (this.runningTools > 0 || this.phase === 'Preparing tool');
	}

	observe(event: AgentEvent, promptEstimate = 0) {
		if (event.type === 'message_start' && event.message.role === 'assistant') {
			this.generating = true;
			this.sample = undefined;
			this.chars = 0;
			this.partial = requestUsage({ input: promptEstimate, output: 0 });
			this.phase = 'Thinking';
		} else if (event.type === 'message_update') {
			const delta = event.assistantMessageEvent;
			if ('delta' in delta && typeof delta.delta === 'string') this.chars += delta.delta.length;
			const usage = requestUsage(event.message.usage, event.message.provider);
			if (usage.input || usage.cacheRead || usage.cacheWrite) this.partial = usage;
			this.partial.output = usage.output || Math.ceil(this.chars / 4);
			if ('delta' in delta && typeof delta.delta === 'string' && delta.delta && !this.runningTools) {
				this.sampleOutput(this.partial.output);
			}
			this.phase = delta.type.startsWith('thinking') ? 'Thinking'
				: delta.type.startsWith('toolcall') ? 'Preparing tool' : 'Composing';
		} else if (event.type === 'message_end' && event.message.role === 'assistant') {
			const usage = requestUsage(event.message.usage, event.message.provider);
			for (const key of Object.keys(usage) as (keyof typeof usage)[]) this.total[key] += usage[key];
			this.resetPartial();
		} else if (event.type === 'tool_execution_start') {
			this.sample = undefined;
			const labels: Record<string, string> = { read: 'Reading', grep: 'Searching', glob: 'Searching',
				task: 'Delegating', shell: 'Executing command', bash: 'Executing command', edit: 'Editing', write: 'Writing' };
			this.tools.set(event.toolCallId, labels[event.toolName] ?? 'Running tool');
			this.phase = 'Thinking';
		} else if (event.type === 'tool_execution_end') {
			this.tools.delete(event.toolCallId);
			this.phase = 'Thinking';
		}
	}

	private resetPartial() {
		this.sample = undefined;
		this.generating = false;
		this.partial = requestUsage({ input: 0, output: 0 });
		this.visible = { ...this.total };
	}

	finish() {
		this.ended ??= performance.now();
		this.tools.clear();
		this.resetPartial();
	}

	snapshot(now = performance.now()) {
		const elapsedMs = (this.ended ?? now) - this.started;
		const weight = 1 - Math.exp(-Math.max(0, now - this.lastTick) / 90);
		this.lastTick = now;
		for (const key of ['input', 'output'] as const) {
			const gap = this.total[key] + this.partial[key] - this.visible[key];
			this.visible[key] += gap <= 0 ? gap : Math.ceil(gap * weight);
		}
		return { ...this.visible, elapsedMs, estimated: this.generating,
			cacheRead: this.total.cacheRead + this.partial.cacheRead,
			cacheWrite: this.total.cacheWrite + this.partial.cacheWrite,
			speed: this.sample && now - this.sample.time < STREAM_GAP_MS ? Math.round(this.averageSpeed) : 0 };
	}
}
