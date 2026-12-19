import { it, expect } from 'vitest';
import { commandPreview, expandPastes, outputPreview, pasteLabel } from '../tui/utils/overflow.js';

it('only folds large text and expands real ranges once, preserving whitespace', () => {
	expect(pasteLabel('a'.repeat(1000), 1)).toBeNull();
	expect(pasteLabel('a'.repeat(1001), 2)).toContain('1001 chars');
	const text = '  foo\n'.repeat(11);
	const label = pasteLabel(text, 1)!;
	const draft = label + ' then ' + label;
	expect(expandPastes(draft, [{ start: 0, end: label.length, content: text }], (a, b) => draft.slice(a, b)))
		.toBe(text + ' then ' + label);
});

it('bounds shell commands and shows recent output including wide characters', () => {
	expect(commandPreview('echo ok', 10)).toBe('echo ok');
	expect(commandPreview('a\nb\nc', 10)).toBe('a\nb…');
	expect(commandPreview('x'.repeat(100000), 20)).toHaveLength(40);
	expect(outputPreview('one\ntwo\nthree\n四五六', 5, 2, true))
		.toEqual({ hidden: 2, overflow: true, text: 'three\n…五六' });
});
