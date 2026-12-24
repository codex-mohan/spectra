import type { AgentOutcome, BudgetPin, FailureClass, RawHarborVerdict, VerifierOutcome } from './types.js';
import { validateFailureClass } from './manifest.js';

export interface ClassificationInput {
	agent: AgentOutcome;
	verifier: VerifierOutcome;
	raw: RawHarborVerdict;
	budgets: BudgetPin;
}

const INFRASTRUCTURE_PATTERNS = [
	/unauthori[sz]ed/i,
	/invalid api key/i,
	/authentication/i,
	/rate.?limit/i,
	/too many requests/i,
	/econnrefused/i,
	/econnreset/i,
	/enotfound/i,
	/getaddrinfo/i,
	/network/i,
	/tls/i,
	/ssl/i,
	/proxy/i,
	/connection (?:failed|reset|refused|closed)/i,
	/timed out/i,
	/timeout/i,
	/pricing (?:status|unavailable|unknown)/i,
	/cannot enforce --max-cost/i,
];

function combinedExceptionText(raw: RawHarborVerdict): string {
	return `${raw.exceptionType ?? ''} ${raw.exceptionMessage ?? ''}`.trim();
}

function isVerifierException(text: string): boolean {
	return /verifier/i.test(text);
}

function isCancellation(text: string): boolean {
	return /cancel/i.test(text) || /sigint/i.test(text) || /keyboardinterrupt/i.test(text);
}

function isTimeout(text: string): boolean {
	return /timeout|timed out|deadline exceeded/i.test(text);
}

export function classifyFailure(input: ClassificationInput): FailureClass {
	const { agent, verifier, raw, budgets } = input;

	if (agent.failureHint) {
		return validateFailureClass(agent.failureHint);
	}

	const exceptionText = combinedExceptionText(raw);
	if (exceptionText) {
		if (isVerifierException(exceptionText) && isTimeout(exceptionText)) return 'verifier_failure';
		if (isCancellation(exceptionText)) return 'cancelled';
		if (isVerifierException(exceptionText)) return 'verifier_failure';
		if (isTimeout(exceptionText)) return 'timeout';
		return 'infrastructure_error';
	}

	if (agent.status === 'budget_exhausted') return 'budget_exhausted';
	if (agent.status === 'denied') return 'policy_denied';

	if (agent.status === 'interrupted') {
		return agent.elapsedMs >= Math.max(1, budgets.maxTimeMs * 0.9) ? 'timeout' : 'cancelled';
	}

	if (agent.status === 'error' || (agent.exitCode !== null && agent.exitCode !== 0 && verifier.passed !== true)) {
		const errorText = `${agent.error ?? ''} ${verifier.error ?? ''}`.trim();
		if (isCancellation(errorText)) return 'cancelled';
		if (isTimeout(errorText)) return 'timeout';
		if (INFRASTRUCTURE_PATTERNS.some((pattern) => pattern.test(errorText))) return 'infrastructure_error';
		if (agent.status === 'error') return 'agent_error';
	}

	if (verifier.error || !verifier.ran || !raw.verifierResultPresent || verifier.passed === null) {
		return 'verifier_failure';
	}

	if (verifier.passed) return 'none';
	if (agent.status === 'completed' || agent.exitCode === 0) return 'task_failure';
	return 'agent_error';
}
