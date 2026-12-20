import { useMemo } from 'react';
import type { TurnMeter } from '../../services/turn-meter.js';
import { useActivityClock } from '../hooks/use-activity-clock.js';
import { activityCue, activityFrame } from '../utils/activity-cues.js';
import { glyphFor } from '../utils/icons.js';
import { c } from '../tokens.js';
import { layoutFooter, resolveFooterStatus, truncateFooterLabel } from '../footer-status.js';

type ActivityFooterProps = Omit<Parameters<typeof resolveFooterStatus>[0], 'runningTools' | 'activity'> & {
	width: number;
	meter?: TurnMeter;
	metrics: { context?: string; percent?: number; cost?: string | null; jobs?: string; hit?: string };
};

export function ActivityFooter(props: ActivityFooterProps) {
	const { meter, metrics } = props;
	const status = resolveFooterStatus({ ...props, runningTools: meter?.runningTools ?? 0,
		activity: meter?.active ? meter.activity : undefined });
	const now = useActivityClock(status.busy);
	const since = useMemo(() => performance.now(), [meter, status.text]);
	const cue = activityCue(status.text, now - since);
	const { context, percent, cost, jobs, hit } = metrics;
	const parts = [
		{ value: context, color: c.blue },
		{ value: percent == null ? '' : `(${percent}%)`, color: (percent ?? 0) >= 90 ? c.warn : c.subtext },
		{ value: cost, color: c.success },
		{ value: jobs, color: c.accent },
		{ value: hit, color: c.purple },
	].filter(part => part.value);
	const prefixWidth = 2;
	// Reserve 18 cells for the longest cue and its ellipsis across all busy phases.
	const reserved = status.busy ? 'Awaiting response…' : status.text;
	const budget = props.width - reserved.length - prefixWidth - 2;
	let metricsText = parts.map(part => part.value).join(' ');
	while (parts.length && metricsText.length > budget) {
		parts.pop();
		metricsText = parts.map(part => part.value).join(' ');
	}
	const layout = layoutFooter(props.width, metricsText, props.isLoading || status.busy, reserved, status.message, prefixWidth);
	const label = truncateFooterLabel(status.busy ? cue.label : status.text, layout.activityWidth - prefixWidth);
	const frame = activityFrame(label, cue.color, now);
	return (
		<box width={layout.total} height={1} flexShrink={0} flexDirection="row" overflow="hidden">
			<box width={layout.activityWidth} height={1} flexShrink={0} overflow="hidden">
				<text fg={c[status.tone]} width={layout.activityWidth} height={1} overflow="hidden" wrapMode="none">
					{layout.activityWidth >= prefixWidth && (status.busy ? <>
						<span fg={frame.iconColor}>{glyphFor(cue.icon)} </span>
						<span fg={cue.color}>{frame.before}</span>
						<span fg={c.text}>{frame.highlight}</span>
						<span fg={cue.color}>{frame.after}</span>
					</> : `• ${label}`)}
				</text>
			</box>
			{layout.metricsText && <text fg={c.subtext} width={layout.metricsText.length + 2} height={1} flexShrink={0} wrapMode="none" overflow="hidden">{
				parts.map(({ value, color }, i) => <span key={i} fg={color}>{i ? ' ' : '  '}{value}</span>)
			}</text>}
			{layout.statusWidth > 0 && <text fg={c[status.tone]} width={layout.statusWidth + 2} height={1} flexShrink={0} wrapMode="none" overflow="hidden">{`  ${truncateFooterLabel(status.message, layout.statusWidth)}`}</text>}
			<box flexGrow={1} minWidth={0} />
			{layout.hintsText && <text fg={c.subtext} width={layout.hintsText.length + 2} height={1} flexShrink={0} wrapMode="none" overflow="hidden">{`  ${layout.hintsText}`}</text>}
		</box>
	);
}
