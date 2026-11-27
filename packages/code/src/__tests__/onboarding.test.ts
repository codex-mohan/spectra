import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	CURRENT_ONBOARDING_VERSION,
	detectEnvProvider,
	markOnboardingComplete,
	readOnboardingVersion,
	setApprovalModeConfig,
	setGlyphModeConfig,
	shouldRunOnboarding,
} from '../services/onboarding.js';

const previousHome = process.env.SPECTRA_HOME;
const previousKeys = new Map(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].map((key) => [key, process.env[key]]));
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'spectra-onboarding-'));
	process.env.SPECTRA_HOME = home;
	delete process.env.ANTHROPIC_API_KEY;
	delete process.env.OPENAI_API_KEY;
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.SPECTRA_HOME;
	else process.env.SPECTRA_HOME = previousHome;
	for (const [key, value] of previousKeys) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('onboarding gate', () => {
	it('runs on a fresh interactive install', () => {
		expect(shouldRunOnboarding({ nonInteractive: false, version: 0, usableSetup: false })).toBe(true);
	});

	it('never runs when disabled, non-interactive, or at the current version', () => {
		expect(shouldRunOnboarding({ disabled: true, nonInteractive: false, version: 0, usableSetup: false })).toBe(false);
		expect(shouldRunOnboarding({ nonInteractive: true, version: 0, usableSetup: false })).toBe(false);
		expect(shouldRunOnboarding({ nonInteractive: false, version: CURRENT_ONBOARDING_VERSION, usableSetup: false })).toBe(false);
	});

	it('force ignores the version gate', () => {
		expect(shouldRunOnboarding({ force: true, nonInteractive: true, version: CURRENT_ONBOARDING_VERSION, usableSetup: true })).toBe(true);
	});

	it('stamps and skips migration for a usable legacy setup', () => {
		expect(shouldRunOnboarding({ nonInteractive: false, version: 0, usableSetup: true })).toBe(false);
		expect(readOnboardingVersion()).toBe(CURRENT_ONBOARDING_VERSION);
	});
});

describe('onboarding persistence', () => {
	it('writes version, approval mode, and glyph mode without dropping other keys', () => {
		markOnboardingComplete(1);
		setApprovalModeConfig('yolo');
		setGlyphModeConfig('unicode');

		const config = JSON.parse(readFileSync(join(home, 'spectra.json'), 'utf-8')) as Record<string, unknown>;
		expect(config.onboarding).toMatchObject({ version: 1 });
		expect(config.tools).toMatchObject({ approvalMode: 'yolo' });
		expect(config.ui).toMatchObject({ glyphs: 'unicode' });
	});

	it('detects a provider from the environment', () => {
		process.env.ANTHROPIC_API_KEY = 'test-key';
		expect(detectEnvProvider()).toEqual({ id: 'anthropic', label: 'Anthropic' });
	});

	it('reports no environment provider when no key is set', () => {
		expect(detectEnvProvider()).toBeUndefined();
	});
});
