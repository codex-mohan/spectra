import { afterEach, describe, expect, it } from 'vitest';
import { hasNerdFont, setGlyphMode } from '../tui/utils/nerd-font.js';

const previousNerd = process.env.SPECTRA_NERD_FONT;
const previousNoNerd = process.env.NO_NERD_FONT;

afterEach(() => {
	setGlyphMode(undefined);
	if (previousNerd === undefined) delete process.env.SPECTRA_NERD_FONT;
	else process.env.SPECTRA_NERD_FONT = previousNerd;
	if (previousNoNerd === undefined) delete process.env.NO_NERD_FONT;
	else process.env.NO_NERD_FONT = previousNoNerd;
});

describe('glyph mode', () => {
	it('preserves the legacy Nerd Font default', () => {
		delete process.env.SPECTRA_NERD_FONT;
		delete process.env.NO_NERD_FONT;
		expect(hasNerdFont()).toBe(true);
	});

	it('honors the persisted onboarding choice', () => {
		delete process.env.SPECTRA_NERD_FONT;
		delete process.env.NO_NERD_FONT;
		setGlyphMode('unicode');
		expect(hasNerdFont()).toBe(false);
		setGlyphMode('nerd');
		expect(hasNerdFont()).toBe(true);
	});

	it('lets environment overrides beat the persisted choice', () => {
		setGlyphMode('nerd');
		process.env.NO_NERD_FONT = '1';
		expect(hasNerdFont()).toBe(false);
		process.env.SPECTRA_NERD_FONT = '1';
		expect(hasNerdFont()).toBe(true);
		process.env.SPECTRA_NERD_FONT = '0';
		expect(hasNerdFont()).toBe(false);
	});
});
