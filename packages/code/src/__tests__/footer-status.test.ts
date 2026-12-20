import { TurnMeter } from '../services/turn-meter.js';
import type { AgentEvent } from '@mohanscodex/spectra-agent';
import { describe, expect, it } from 'vitest';
import { layoutFooter, resolveFooterStatus, truncateFooterLabel } from '../tui/footer-status.js';
import { activityCue, activityFrame } from '../tui/utils/activity-cues.js';

describe('animated footer', () => {
	it('rotates long-running cues without changing the activity icon', () => {
		expect(activityCue('Thinking', 7999)).toMatchObject({ icon: 'thinking', label: 'Thinking…' });
		expect(activityCue('Thinking', 8000)).toMatchObject({ icon: 'thinking', label: 'Considering…' });
		expect(activityCue('Composing', 16000).label).toBe('Refining…');
		expect(activityCue('Connecting', 32000).label).toBe('Awaiting response…');
		expect(activityCue('Delegating', 8000)).toMatchObject({ icon: 'agents', label: 'Running agents…' });
	});

	it('keeps tool actions accurate and the shimmer within the label', () => {
		for (const [activity, icon] of [['Executing command', 'wrench'], ['Reading', 'reading'], ['Searching', 'searching']]) {
			const cue = activityCue(activity, 0);
			expect(cue.icon).toBe(icon);
			expect(activityCue(activity, 8000)).toEqual(cue);
			expect(cue.label.length).toBeLessThanOrEqual(18);
			const colors = new Set();
			for (let time = 0; time < 2400; time += 100) {
				const frame = activityFrame(cue.label, cue.color, time);
				expect(frame.before + frame.highlight + frame.after).toBe(cue.label);
				colors.add(frame.iconColor);
			}
			expect(colors.size).toBeGreaterThan(1);
		}
	});
});

const idle = { isLoading: false, status: 'Ready', permissionPending: false, questionPending: false, runningTools: 0 };

describe('footer activity', () => {
	it('keeps Ready free of stale detail and clears steering detail once consumed', () => {
		expect(resolveFooterStatus(idle)).toMatchObject({ text: 'Ready', message: '' });
		expect(resolveFooterStatus({ ...idle, isLoading: true, pendingSteering: 1 })).toMatchObject({ text: 'Streaming', message: 'Steering queued for next step' });
		expect(resolveFooterStatus({ ...idle, isLoading: true, pendingSteering: 0 }).message).toBe('');
	});
	it.each(['Steering sent to model', 'shell failed: enormous error', 'Subagent @explore completed'])(
		'ignores stale notification: %s', (status) => {
			expect(resolveFooterStatus({ ...idle, status }).text).toBe('Ready');
			expect(resolveFooterStatus({ ...idle, status, isLoading: true }).text).toBe('Streaming');
		},
	);
	it('prioritizes permission and question waits over tools', () => {
		expect(resolveFooterStatus({ ...idle, isLoading: true, runningTools: 2, permissionPending: true })).toMatchObject({ text: 'Waiting', message: 'Permission required', tone: 'warn', busy: false });
		expect(resolveFooterStatus({ ...idle, questionPending: true }).message).toBe('Your answer is needed');
	});
	it('uses distinct styling for failures, interruptions, readiness and activity', () => {
		expect(resolveFooterStatus({ ...idle, status: 'Error' }).tone).toBe('error');
		expect(resolveFooterStatus({ ...idle, status: 'Interrupted' }).tone).toBe('warn');
		expect(resolveFooterStatus(idle).tone).toBe('success');
		expect(resolveFooterStatus({ ...idle, isLoading: true, runningTools: 1 })).toMatchObject({ text: 'Running tools', tone: 'accent', busy: true });
	});
});

describe('footer width budget', () => {
	it('truncates within the dedicated width with three dots', () => {
		expect(truncateFooterLabel('overflowing text here', 18)).toBe('overflowing tex...');
		expect(truncateFooterLabel('Ready', 5)).toBe('Ready');
		expect(truncateFooterLabel('Ready', 2)).toBe('..');
		expect(truncateFooterLabel('Ready', 0)).toBe('');
	});
	it('never exceeds the row budget across narrow terminals and resizes', () => {
		for (let width = 0; width <= 240; width++) {
			for (const loading of [true, false]) {
				const layout = layoutFooter(width, '12.3K (5%) $0.0112', loading, 'Running tools', 'Press Esc again to interrupt');
				const used = layout.activityWidth + (layout.statusWidth ? layout.statusWidth + 2 : 0) + (layout.metricsText ? layout.metricsText.length + 2 : 0) + (layout.hintsText ? layout.hintsText.length + 2 : 0);
				expect(used).toBeLessThanOrEqual(width);
				expect(layout.statusWidth).toBeLessThanOrEqual(32);
				expect(truncateFooterLabel('Press Esc again to interrupt', Math.max(0, layout.statusWidth - 2)).length).toBeLessThanOrEqual(Math.max(0, layout.statusWidth - 2));
			}
		}
	});
	it('keeps context before the bounded status and hides shortcuts on narrow rows', () => {
		expect(layoutFooter(32, '12.3K (5%) $0.0112', false, 'Ready', 'Permission required')).toEqual({ total: 32, activityWidth: 7, statusWidth: 3, metricsText: '12.3K (5%) $0.0112', hintsText: '' });
	});
});

it('keeps a live turn busy across tool preparation, parallel execution and the next request', () => {
	const meter = new TurnMeter();
	const footer = () => resolveFooterStatus({ ...idle, activity: meter.active ? meter.activity : undefined, runningTools: meter.runningTools });
	const message = { role: 'assistant', provider: 'openai', usage: { input: 20, output: 3 } };
	meter.observe({ type: 'message_start', message } as AgentEvent);
	expect(footer()).toMatchObject({ busy: true, text: 'Thinking' });
	meter.observe({ type: 'message_update', message, assistantMessageEvent: { type: 'toolcall_delta', delta: 'ls' } } as AgentEvent);
	expect(meter.usingTool).toBe(true);
	expect(footer().text).toBe('Preparing tool');
	meter.observe({ type: 'message_end', message } as AgentEvent);
	for (const toolCallId of ['a', 'b']) meter.observe({ type: 'tool_execution_start', toolCallId, toolName: 'bash', args: {} });
	expect(footer().text).toBe('Running tools');
	meter.observe({ type: 'tool_execution_end', toolCallId: 'a' } as AgentEvent);
	expect(footer().text).toBe('Executing command');
	meter.observe({ type: 'tool_execution_end', toolCallId: 'b' } as AgentEvent);
	expect(footer()).toMatchObject({ text: 'Thinking', busy: true });
	expect(meter.usingTool).toBe(false);
	meter.finish();
	expect(footer()).toMatchObject({ text: 'Ready', busy: false });
	expect(resolveFooterStatus({ ...idle, runningTools: 1 }).busy).toBe(true);
});
