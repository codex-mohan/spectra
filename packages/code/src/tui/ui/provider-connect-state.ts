/**
 * Provider connect flow states.
 *
 * Kept separate from the React tree so back/escape semantics and the wizard's
 * step numbering are testable without mounting OpenTUI.
 */

export type ProviderConnectStep =
	| { phase: 'provider-list' }
	| { phase: 'api-key'; id: string; name: string }
	| { phase: 'snowflake-account'; id: string; name: string }
	| { phase: 'oauth-login'; id: string; name: string; account?: string }
	| { phase: 'model-select'; id: string; name: string }
	| { phase: 'model-input'; id: string; name: string };

/** Where Escape goes. `undefined` means the flow should leave onboarding. */
export function previousProviderStep(step: ProviderConnectStep): ProviderConnectStep | undefined {
	switch (step.phase) {
		case 'provider-list':
			return undefined;
		case 'model-select':
			return { phase: 'provider-list' };
		case 'model-input':
			return { phase: 'model-select', id: step.id, name: step.name };
		case 'api-key':
		case 'snowflake-account':
		case 'oauth-login':
			return { phase: 'provider-list' };
	}
}

/** The onboarding step number owned by this phase of the flow. */
export function providerFlowStep(step: ProviderConnectStep): 2 | 3 {
	return step.phase === 'model-select' || step.phase === 'model-input' ? 3 : 2;
}

export function providerFlowTitle(step: ProviderConnectStep): string {
	return step.phase === 'model-select' || step.phase === 'model-input'
		? 'Setup 3/5 · Model'
		: 'Setup 2/5 · Provider';
}
