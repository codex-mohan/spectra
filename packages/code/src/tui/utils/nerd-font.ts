export type GlyphMode = 'unicode' | 'nerd';

let configuredMode: GlyphMode | undefined;

/** Apply the persisted onboarding choice. `undefined` keeps the legacy default. */
export function setGlyphMode(mode: GlyphMode | undefined): void {
	configuredMode = mode;
}

export function getGlyphMode(): GlyphMode {
	const forced = process.env.SPECTRA_NERD_FONT;
	if (forced != null) return forced !== '0' && forced.toLowerCase() !== 'false' ? 'nerd' : 'unicode';
	if (process.env.NO_NERD_FONT === '1') return 'unicode';
	return configuredMode ?? 'nerd';
}

/**
 * Prefer Nerd Font glyphs. Explicit environment overrides win over the
 * persisted onboarding choice; without either, legacy behavior is preserved.
 */
export function hasNerdFont(): boolean {
	return getGlyphMode() === 'nerd';
}
