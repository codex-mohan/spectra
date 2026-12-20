import { c } from '../tokens.js';
import type { StatusGlyphName } from './icons.js';

const cues: Record<string, { icon: StatusGlyphName; color: string; words?: string[] }> = {
	Connecting: { icon: 'connecting', color: c.info, words: ['Connecting', 'Awaiting response'] },
	Thinking: { icon: 'thinking', color: c.accent, words: ['Thinking', 'Considering', 'Reasoning', 'Pondering'] },
	Composing: { icon: 'composing', color: c.blue, words: ['Composing', 'Drafting', 'Refining'] },
	Streaming: { icon: 'composing', color: c.blue },
	Reading: { icon: 'reading', color: c.readTool, words: ['Reading files'] },
	Searching: { icon: 'searching', color: c.info },
	Delegating: { icon: 'agents', color: c.purple, words: ['Delegating', 'Running agents'] },
};
const tool = { icon: 'wrench', color: c.execTool } as const;

export function activityCue(activity: string, elapsed: number) {
	const { icon, color, words } = cues[activity] ?? tool;
	const step = Math.floor(Math.max(0, elapsed) / 8000);
	const index = activity === 'Connecting' ? Math.min(step, 1) : step;
	const word = words?.[index % words.length] ?? activity;
	return { icon, color, label: word + '…' };
}

// Precompute a small palette so animation never parses colors on a frame.
const pulses = new Map(Object.values(cues).concat(tool).map(({ color }) => [
	color, Array.from({ length: 24 }, (_, i) => {
		const amount = (1 - Math.cos(i * Math.PI / 12)) * 0.38;
		return color.replace(/[\da-f]{2}/gi, hex => {
			const value = parseInt(hex, 16);
			return Math.round(value + (255 - value) * amount).toString(16).padStart(2, '0');
		});
	}),
]));

export function activityFrame(label: string, color: string, now: number) {
	const frame = Math.floor(now / 100) % 24;
	const start = Math.min(label.length, frame);
	return {
		iconColor: pulses.get(color)?.[frame] ?? color,
		before: label.slice(0, start),
		highlight: label.slice(start, start + 3),
		after: label.slice(start + 3),
	};
}
