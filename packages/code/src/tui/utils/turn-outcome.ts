export type TurnStatus = 'completed' | 'interrupted' | 'error';

export function isTurnStatus(value: unknown): value is TurnStatus {
	return value === 'completed' || value === 'interrupted' || value === 'error';
}

export function statusFromStopReason(stopReason: unknown): TurnStatus | undefined {
	if (stopReason === 'error') return 'error';
	if (stopReason === 'aborted') return 'interrupted';
	return undefined;
}

export function defaultTurnReason(status: TurnStatus): string | undefined {
	if (status === 'error') return 'Model request failed';
	if (status === 'interrupted') return 'Response interrupted';
	return undefined;
}

export function resolveTurnOutcome(input: {
	status?: unknown;
	reason?: unknown;
	errorMessage?: unknown;
	stopReason?: unknown;
}): { status?: TurnStatus; reason?: string } {
	const status = isTurnStatus(input.status) ? input.status : statusFromStopReason(input.stopReason);
	if (!status) return {};
	if (status === 'completed') return { status };
	const reason = [input.reason, input.errorMessage]
		.find((value): value is string => typeof value === 'string' && value.trim().length > 0)
		?.trim() ?? defaultTurnReason(status);
	return reason ? { status, reason } : { status };
}

export function turnOutcomeMetadata(status: TurnStatus, reason?: string): { turnStatus: TurnStatus; turnReason?: string } {
	const outcome = resolveTurnOutcome({ status, reason });
	const resolvedStatus = outcome.status ?? status;
	if (outcome.reason) return { turnStatus: resolvedStatus, turnReason: outcome.reason };
	return { turnStatus: resolvedStatus };
}
