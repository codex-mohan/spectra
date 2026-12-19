import stringWidth from 'string-width';

export function pasteLabel(text: string, index: number) {
	const lines = text.split('\n').length;
	if (lines <= 10 && text.length <= 1000) return null;
	return '[Paste #' + index + ' · ' + (lines > 10 ? lines + ' lines' : text.length + ' chars') + ']';
}

export interface PasteRange { start: number; end: number; content: string }

// Offsets refer to terminal cells. Reading ranges through the editor keeps Unicode intact.
export function expandPastes(text: string, ranges: PasteRange[], range: (start: number, end: number) => string) {
	let cursor = 0;
	let result = '';
	for (const mark of ranges.sort((a, b) => a.start - b.start)) {
		result += range(cursor, mark.start) + mark.content;
		cursor = mark.end;
	}
	return result + text.slice(range(0, cursor).length);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function clipLine(line: string, width: number, tail = false) {
	const limit = Math.max(2, width);
	// Bound segmentation work even for a single megabyte-long line.
	const sample = (tail ? line.slice(-limit * 4) : line.slice(0, limit * 4)).replace(/\t/g, '    ');
	if (line.length <= limit * 4 && stringWidth(sample) <= limit) return sample;
	const parts = Array.from(graphemes.segment(sample), part => part.segment);
	let remaining = limit - 1;
	let result = '';
	for (const part of tail ? parts.reverse() : parts) {
		remaining -= stringWidth(part);
		if (remaining < 0) break;
		result = tail ? part + result : result + part;
	}
	return tail ? '…' + result : result + '…';
}

export function commandPreview(command: string, width: number) {
	const lines = command.split(/\r?\n/, 3);
	if (lines.length === 1) return clipLine(command, width * 2);
	const visible = lines.slice(0, 2).map(line => clipLine(line, width));
	if (lines.length > 2) visible[1] = clipLine(visible[1] + '…', width);
	return visible.join('\n');
}

export function outputPreview(text: string, width: number, count: number, tail: boolean) {
	const lines = text.split(/\r?\n/);
	const hidden = Math.max(0, lines.length - count);
	const visible = tail ? lines.slice(-count) : lines.slice(0, count);
	const clipped = visible.map(line => clipLine(line, width, tail));
	return { hidden, overflow: hidden > 0 || clipped.some((line, i) => line !== visible[i]), text: clipped.join('\n') };
}
