import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getProviderEnvApiKey } from '@mohanscodex/spectra-ai';
import { listConnected } from './auth-store.js';
import { getGlobalConfigDir } from '../utils/paths.js';

export const CURRENT_ONBOARDING_VERSION = 1;

const ENV_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'deepseek', 'google', 'groq', 'xai', 'mistral'] as const;

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	openrouter: 'OpenRouter',
	deepseek: 'DeepSeek',
	google: 'Google Gemini',
	groq: 'Groq',
	xai: 'xAI',
	mistral: 'Mistral',
};

/** Environment provider name → registry id used for model construction. */
const ENV_PROVIDER_REGISTRY: Record<string, string> = {
	openai: 'openai-completions',
};

function globalConfigPath(): string {
	return join(getGlobalConfigDir(), 'spectra.json');
}

function readGlobalConfig(): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(globalConfigPath(), 'utf-8'));
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: {};
	} catch {
		return {};
	}
}

function writeGlobalConfig(config: Record<string, unknown>): void {
	const dir = getGlobalConfigDir();
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(globalConfigPath(), JSON.stringify(config, null, 2));
}

function asConfigRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Record<string, unknown>
		: {};
}

export function readOnboardingVersion(): number {
	const onboarding = asConfigRecord(readGlobalConfig().onboarding);
	return typeof onboarding.version === 'number' ? onboarding.version : 0;
}

export function markOnboardingComplete(version = CURRENT_ONBOARDING_VERSION): void {
	const config = readGlobalConfig();
	config.onboarding = {
		...asConfigRecord(config.onboarding),
		version,
		completedAt: new Date().toISOString(),
	};
	writeGlobalConfig(config);
}

export function detectEnvProvider(): { id: string; label: string } | undefined {
	for (const id of ENV_PROVIDERS) {
		if (getProviderEnvApiKey(id)) {
			return { id: ENV_PROVIDER_REGISTRY[id] ?? id, label: PROVIDER_LABELS[id] ?? id };
		}
	}
	return undefined;
}

/** A saved model, a stored credential, or a provider environment key is enough to skip setup. */
export function hasUsableSetup(): boolean {
	const config = readGlobalConfig();
	if (typeof config.model === 'string' && config.model.length > 0) return true;
	try {
		if (listConnected().length > 0) return true;
	} catch {
		// Treat an unreadable credential store as unconfigured.
	}
	return detectEnvProvider() !== undefined;
}

export interface OnboardingGateInput {
	force?: boolean;
	disabled?: boolean;
	nonInteractive?: boolean;
	skipEnv?: string | undefined;
	version?: number;
	usableSetup?: boolean;
}

/** Pure decision function used by both launch and tests. */
export function shouldRunOnboarding(input: OnboardingGateInput = {}): boolean {
	if (input.force) return true;
	if (input.disabled) return false;
	if (input.nonInteractive ?? !(process.stdin.isTTY && process.stdout.isTTY)) return false;
	const skip = input.skipEnv ?? process.env.SPECTRA_SKIP_ONBOARDING;
	if (skip !== undefined && skip !== '' && skip !== '0' && skip.toLowerCase() !== 'false') return false;
	const version = input.version ?? readOnboardingVersion();
	if (version >= CURRENT_ONBOARDING_VERSION) return false;
	if (input.usableSetup ?? hasUsableSetup()) {
		if (version === 0) {
			markOnboardingComplete(CURRENT_ONBOARDING_VERSION);
			return false;
		}
		return true;
	}
	return true;
}

export function setApprovalModeConfig(mode: 'always-ask' | 'write' | 'yolo'): void {
	const config = readGlobalConfig();
	config.tools = { ...asConfigRecord(config.tools), approvalMode: mode };
	writeGlobalConfig(config);
}

export function setGlyphModeConfig(mode: 'unicode' | 'nerd'): void {
	const config = readGlobalConfig();
	config.ui = { ...asConfigRecord(config.ui), glyphs: mode };
	writeGlobalConfig(config);
}
