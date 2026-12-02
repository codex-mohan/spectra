import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async () => {
	const actual = await vi.importActual<typeof import('react')>('react');
	return {
		...actual,
		useEffect: (effect: () => unknown) => {
			effect();
		},
		useState: (value: unknown) => [typeof value === 'function' ? (value as () => unknown)() : value, () => {}],
	};
});

import {
	OnboardingApprovalsDialog,
	OnboardingDoneDialog,
	OnboardingSymbolsDialog,
	OnboardingWelcomeDialog,
} from '../tui/ui/onboarding-dialog.js';
import { previousProviderStep, providerFlowStep, providerFlowTitle } from '../tui/ui/provider-connect-state.js';

type KeyHandler = (key: unknown) => void;

type ElementLike = { type?: unknown; props?: Record<string, unknown> };

function collectText(node: unknown, found: string[] = [], depth = 0): string[] {
	if (typeof node === 'string' || typeof node === 'number') {
		found.push(String(node));
		return found;
	}
	if (!node || typeof node !== 'object' || depth > 40) return found;
	if (Array.isArray(node)) {
		for (const child of node) collectText(child, found, depth + 1);
		return found;
	}
	const element = node as ElementLike;
	if (typeof element.type === 'function') {
		const rendered = element.type((element.props ?? {}) as never);
		return collectText(rendered, found, depth + 1);
	}
	const props = element.props ?? {};
	for (const key of ['title', 'footer', 'rightHint']) collectText(props[key], found, depth + 1);
	for (const child of Array.isArray(props.children) ? props.children : [props.children]) {
		collectText(child, found, depth + 1);
	}
	return found;
}

function mountCapture(render: (registerHandler: (fn: KeyHandler | null) => void) => unknown) {
	let handler: KeyHandler | undefined;
	const tree = render((fn) => {
		if (fn) handler = fn;
	});
	return { tree, press: (key: KeyHandler extends (k: infer K) => void ? K : never) => handler?.(key) };
}

describe('onboarding dialogs', () => {
	it('welcome prefers an environment provider, then connect, and escape skips', () => {
		const useEnv = vi.fn();
		const connect = vi.fn();
		const skip = vi.fn();
		const { tree, press } = mountCapture((registerHandler) =>
			OnboardingWelcomeDialog({
				envProvider: { id: 'openai', label: 'OpenAI' },
				onConnect: connect,
				onUseEnv: useEnv,
				onKeepCurrent: vi.fn(),
				onSkip: skip,
				registerHandler,
				termWidth: 100,
				termHeight: 40,
			}),
		);
		const text = collectText(tree).join(' ').replace(/\s+/g, ' ');
		expect(text).toContain('Setup 1/5 · Welcome');
		expect(text).toContain('Use OpenAI from the environment');
		press({ name: 'return' });
		expect(useEnv).toHaveBeenCalledWith('openai');
		expect(connect).not.toHaveBeenCalled();
		press({ name: 'escape' });
		expect(skip).toHaveBeenCalled();
	});

	it('welcome connects when no environment or saved model is available', () => {
		const connect = vi.fn();
		const { tree, press } = mountCapture((registerHandler) =>
			OnboardingWelcomeDialog({
				onConnect: connect,
				onUseEnv: vi.fn(),
				onKeepCurrent: vi.fn(),
				onSkip: vi.fn(),
				registerHandler,
				termWidth: 100,
				termHeight: 40,
			}),
		);
		expect(collectText(tree).join(' ')).toContain('Connect a provider…');
		press({ name: 'return' });
		expect(connect).toHaveBeenCalled();
	});

	it('approvals saves the focused mode and escape goes back', () => {
		const save = vi.fn();
		const back = vi.fn();
		const { tree, press } = mountCapture((registerHandler) =>
			OnboardingApprovalsDialog({
				current: 'write',
				onSave: save,
				onBack: back,
				registerHandler,
				termWidth: 100,
				termHeight: 40,
			}),
		);
		expect(collectText(tree).join(' ')).toContain('Setup 4/5 · Approvals');
		press({ name: 'return' });
		expect(save).toHaveBeenCalledWith('write');
		press({ name: 'escape' });
		expect(back).toHaveBeenCalled();
	});

	it('symbols saves Nerd Font when it is the current choice and escape goes back', () => {
		const save = vi.fn();
		const back = vi.fn();
		const { tree, press } = mountCapture((registerHandler) =>
			OnboardingSymbolsDialog({
				current: 'nerd',
				onSave: save,
				onBack: back,
				registerHandler,
				termWidth: 100,
				termHeight: 40,
			}),
		);
		expect(collectText(tree).join(' ')).toContain('Setup 5/5 · Terminal symbols');
		press({ name: 'return' });
		expect(save).toHaveBeenCalledWith('nerd');
		press({ name: 'escape' });
		expect(back).toHaveBeenCalled();
	});

	it('done finishes on enter or escape', () => {
		const finish = vi.fn();
		const first = mountCapture((registerHandler) =>
			OnboardingDoneDialog({
				provider: 'OpenAI',
				model: 'gpt-5',
				approvals: 'write',
				glyphs: 'unicode',
				onFinish: finish,
				registerHandler,
				termWidth: 100,
				termHeight: 40,
			}),
		);
		first.press({ name: 'return' });
		expect(finish).toHaveBeenCalledTimes(1);
		first.press({ name: 'escape' });
		expect(finish).toHaveBeenCalledTimes(2);
	});
});

describe('provider connect flow state', () => {
	it('escape walks back one step and exits only from the provider list', () => {
		expect(previousProviderStep({ phase: 'provider-list' })).toBeUndefined();
		expect(previousProviderStep({ phase: 'api-key', id: 'openai', name: 'OpenAI' })).toEqual({ phase: 'provider-list' });
		expect(previousProviderStep({ phase: 'oauth-login', id: 'xai', name: 'xAI' })).toEqual({ phase: 'provider-list' });
		expect(previousProviderStep({ phase: 'model-select', id: 'openai', name: 'OpenAI' })).toEqual({ phase: 'provider-list' });
		expect(previousProviderStep({ phase: 'model-input', id: 'openai', name: 'OpenAI' })).toEqual({
			phase: 'model-select',
			id: 'openai',
			name: 'OpenAI',
		});
	});

	it('numbers provider and model steps inside the wizard', () => {
		expect(providerFlowStep({ phase: 'provider-list' })).toBe(2);
		expect(providerFlowStep({ phase: 'api-key', id: 'openai', name: 'OpenAI' })).toBe(2);
		expect(providerFlowStep({ phase: 'model-select', id: 'openai', name: 'OpenAI' })).toBe(3);
		expect(providerFlowTitle({ phase: 'model-select', id: 'openai', name: 'OpenAI' })).toContain('Setup 3/5');
		expect(providerFlowTitle({ phase: 'provider-list' })).toContain('Setup 2/5');
	});
});
