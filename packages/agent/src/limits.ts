import { calculateUsageCost, getPricingStatus, normalizeProviderError } from '@mohanscodex/spectra-ai';
import type { Model, Usage } from '@mohanscodex/spectra-ai';

/** Limits are cumulative for a run and all work explicitly sharing its budget. Cost is USD. */
export interface RunLimits {
	maxTurns?: number;
	maxAttempts?: number;
	maxToolCalls?: number;
	maxTokens?: number;
	maxCost?: number;
	timeoutMs?: number;
}

export interface RunBudgetSnapshot {
	turns: number;
	attempts: number;
	toolCalls: number;
	tokens: number;
	cost: number;
	unpricedTokens: number;
	elapsedMs: number;
}

export class BudgetExceededError extends Error {
	constructor(
		readonly limit: keyof RunLimits,
		readonly maximum: number,
		readonly used: number,
		reason = 'limit reached',
	) {
		super('Run budget exceeded: ' + limit + ' (' + maximum + '), ' + reason);
		this.name = 'BudgetExceededError';
	}
}

function amount(value: number, key: string, fractional = false): number {
	if (!Number.isFinite(value) || value < 0 || (!fractional && !Number.isSafeInteger(value))) {
		throw new RangeError('Invalid nonnegative ' + key);
	}
	return value;
}

const counters = { turns: 'maxTurns', attempts: 'maxAttempts', toolCalls: 'maxToolCalls' } as const;

/**
 * A synchronous ledger shared by related agents within one process. Reserve operations
 * before dispatch, then record each provider response once, including failed attempts.
 * Usage is postpaid. A single in-flight request can overshoot a token or cost cap.
 */
export class RunBudget {
	readonly limits: Readonly<RunLimits>;
	private readonly started = Date.now();
	private readonly totals = { turns: 0, attempts: 0, toolCalls: 0, tokens: 0, cost: 0, unpricedTokens: 0 };

	constructor(limits: RunLimits = {}, private readonly parent?: RunBudget) {
		for (const [key, value] of Object.entries(limits)) {
			if (value !== undefined) amount(value, key, key === 'maxCost');
		}
		this.limits = Object.freeze({ ...limits });
	}

	child(limits: RunLimits = {}): RunBudget {
		return new RunBudget(limits, this);
	}

	snapshot(): RunBudgetSnapshot {
		return { ...this.totals, elapsedMs: Math.max(0, Date.now() - this.started) };
	}

	/** Includes the parent's deadline. The caller must propagate cancellation to in-flight work. */
	remainingMs(): number | undefined {
		const inherited = this.parent?.remainingMs();
		if (this.limits.timeoutMs === undefined) return inherited;
		return Math.min(inherited ?? Infinity, Math.max(0, this.limits.timeoutMs - this.snapshot().elapsedMs));
	}

	/** Check shared time and usage limits. Each operation also checks its own counter. */
	check(): void {
		this.parent?.check();
		this.checkUsage(false);
	}

	private checkUsage(completed: boolean): void {
		const { maxCost, maxTokens, timeoutMs } = this.limits;
		const { tokens, cost, unpricedTokens, elapsedMs } = this.snapshot();
		if (timeoutMs !== undefined && elapsedMs >= timeoutMs) {
			throw new BudgetExceededError('timeoutMs', timeoutMs, elapsedMs);
		}
		if (maxTokens !== undefined && (completed ? tokens > maxTokens : tokens >= maxTokens)) {
			throw new BudgetExceededError('maxTokens', maxTokens, tokens);
		}
		if (maxCost !== undefined) {
			if (unpricedTokens > 0) throw new BudgetExceededError('maxCost', maxCost, cost, 'unknown price');
			if (completed ? cost > maxCost : cost >= maxCost) throw new BudgetExceededError('maxCost', maxCost, cost);
		}
	}

	private reserve(counter: keyof typeof counters, count = 1, model?: Model): void {
		this.checkUsage(false);
		const limit = counters[counter];
		const cap = this.limits[limit];
		if (cap !== undefined && this.totals[counter] + count > cap) {
			throw new BudgetExceededError(limit, cap, this.totals[counter]);
		}
		if (model && this.limits.maxCost !== undefined && getPricingStatus(model) === 'unknown') {
			throw new BudgetExceededError('maxCost', this.limits.maxCost, this.totals.cost, 'unknown price');
		}
		// Check every ancestor before incrementing any counter.
		this.parent?.reserve(counter, count, model);
		this.totals[counter] += count;
	}

	turn(): void { this.reserve('turns'); }
	attempt(model?: Model): void { this.reserve('attempts', 1, model); }

	/** Reserve one call, or one atomic batch before parallel dispatch. */
	toolCalls(count = 1): void {
		if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('Invalid tool-call count');
		this.reserve('toolCalls', count);
	}

	toolCall(): void { this.toolCalls(); }

	record(usage: Usage, model?: Model): void {
		const tokens = amount(usage.totalTokens, 'totalTokens') || amount(
			(usage.inputUncached ?? usage.input) + usage.output + usage.cacheRead + usage.cacheWrite, 'tokens',
		);
		// Built-in providers may return a zero cost for missing prices. A known free rate is distinct.
		const reported = usage.cost?.total;
		if (reported !== undefined) amount(reported, 'cost', true);
		const cost = reported || (model && getPricingStatus(model) !== 'unknown'
			? amount(calculateUsageCost(model, usage).total, 'cost', true) : undefined);
		// Charge every ancestor even when the child or a sibling has already exceeded a cap.
		for (let ledger: RunBudget | undefined = this; ledger; ledger = ledger.parent) {
			ledger.totals.tokens += tokens;
			if (cost === undefined) ledger.totals.unpricedTokens += tokens;
			else ledger.totals.cost += cost;
		}
		for (let ledger: RunBudget | undefined = this; ledger; ledger = ledger.parent) ledger.checkUsage(true);
	}
}

export interface ModelRequirements {
	tools?: boolean;
	reasoning?: boolean;
	minContextWindow?: number;
	input?: readonly ('text' | 'image' | 'file')[];
	reasoningEffort?: string;
	/** Explicit selection is strict. It never silently routes to a different provider. */
	preferred?: Pick<Model, 'provider' | 'id'>;
}

function supports(model: Model, requirements: ModelRequirements): boolean {
	const { preferred, tools, reasoning, minContextWindow, input, reasoningEffort } = requirements;
	if (preferred && (model.provider !== preferred.provider || model.id !== preferred.id)) return false;
	if (tools && model.tools !== true) return false;
	if (reasoning && model.reasoning !== true) return false;
	if (minContextWindow !== undefined && (model.contextWindow ?? 0) < amount(minContextWindow, 'minContextWindow')) return false;
	if (input?.some(kind => !(model.input ?? ['text']).includes(kind))) return false;
	if (reasoningEffort && !model.reasoningEfforts?.includes(reasoningEffort)) return false;
	return true;
}

/** Select in caller-specified order, requiring explicit evidence for optional capabilities. */
export function selectModel(models: readonly Model[], requirements: ModelRequirements = {}): Model {
	const model = models.find(candidate => supports(candidate, requirements));
	if (!model) throw new Error('No compatible model for the requested capabilities');
	return model;
}

export interface RequestRetryState {
	/** Number of attempts already made, including this failed request. */
	attempt: number;
	maxAttempts: number;
	committed?: boolean;
	signal?: AbortSignal;
}

export function canRetryRequest(error: unknown, state: RequestRetryState): boolean {
	if (state.committed || state.signal?.aborted || error instanceof BudgetExceededError) return false;
	if (!Number.isSafeInteger(state.attempt) || state.attempt < 1 ||
		!Number.isSafeInteger(state.maxAttempts) || state.attempt >= state.maxAttempts) return false;
	if (typeof error === 'object' && error !== null) {
		if ('name' in error && error.name === 'AbortError') return false;
		if ('retryable' in error && error.retryable === false) return false;
		// ProviderErrorDetails can retain the classification after diagnostics have been sanitized.
		if ('kind' in error) {
			if (error.kind === 'aborted' || error.kind === 'auth' || error.kind === 'configuration' || error.kind === 'context_overflow') return false;
			if ((error.kind === 'network' || error.kind === 'timeout') && 'retryable' in error && error.retryable === true) return true;
		}
	}
	return normalizeProviderError(error).retryable;
}

/**
 * Attempt one uncommitted model request per compatible route, in priority order.
 * Mark visible output or side effects committed immediately. Never wrap a whole agent run.
 * The request owns transport credentials, streaming and usage reporting for each model.
 */
export async function withModelFallback<T>(
	models: readonly Model[],
	request: (model: Model, markCommitted: () => void) => Promise<T>,
	options: { requirements?: ModelRequirements; budget?: RunBudget; signal?: AbortSignal } = {},
): Promise<T> {
	const routes = models.filter(model => supports(model, options.requirements ?? {}));
	let committed = false;
	for (const [index, model] of routes.entries()) {
		options.signal?.throwIfAborted();
		options.budget?.attempt(model);
		try {
			return await request(model, () => { committed = true; });
		} catch (error) {
			if (!canRetryRequest(error, { attempt: index + 1, maxAttempts: routes.length, committed, signal: options.signal })) throw error;
		}
	}
	throw new Error('No compatible model for the requested capabilities');
}
