import { createCliRenderer, addDefaultParsers } from '@opentui/core';
import { createRoot } from '@opentui/react';
import { parsers } from './parsers-config.js';
import { App } from './app.js';
import { initTuiStyles } from './theme.js';
import { pluginHost } from '../plugins/host.js';
import { loadConfig } from '../services/config.js';
import { shouldRunOnboarding } from '../services/onboarding.js';
import { setGlyphMode } from './utils/nerd-font.js';

export interface TuiOptions {
	sessionId?: string;
	/** Force the setup wizard regardless of stored version. */
	forceOnboarding?: boolean;
	/** Disable automatic first-run onboarding (`--no-onboarding`). */
	onboarding?: boolean;
}

export async function launchTui(_options: TuiOptions = {}): Promise<void> {
	console.error = (() => {
		const orig = console.error.bind(console);
		return (...args: unknown[]) => {
			orig('[spectra]', ...args);
		};
	})();

	process.on('unhandledRejection', (err) => {
		console.error('Unhandled rejection:', err);
	});

	process.on('uncaughtException', (err) => {
		console.error('Uncaught exception:', err);
	});

	// Register tree-sitter parsers for syntax highlighting
	addDefaultParsers(parsers);

	try {
		await pluginHost.initialize(process.cwd());
		const config = loadConfig();
		const autoOnboarding = shouldRunOnboarding({
			force: _options.forceOnboarding,
			disabled: _options.onboarding === false,
		});
		setGlyphMode(config.ui?.glyphs ?? (autoOnboarding ? 'unicode' : undefined));
		const renderer = await createCliRenderer({
			exitOnCtrlC: false,
			targetFps: 30,
			useMouse: true,
			screenMode: 'alternate-screen',
		});

		initTuiStyles(renderer);
		const root = createRoot(renderer);
		root.render(<App renderer={renderer} autoOnboarding={autoOnboarding} />);

		await new Promise<void>((resolve) => {
			renderer.on('destroy', () => {
				resolve();
			});
		});
	} catch (err) {
		console.error('TUI launch failed:', err);
		process.exit(1);
	}
}
