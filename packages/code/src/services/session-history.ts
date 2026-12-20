import type { Message } from '@mohanscodex/spectra-ai';

/**
 * Outcome-only assistant records exist so reopened sessions can show why a run
 * ended before any content arrived. They are not valid model history.
 */
export function filterHistoryForAgent(messages: readonly Message[]): Message[] {
	return messages.filter((message) => {
		if (message.role !== 'assistant') return true;
		if (message.metadata?.outcomeOnly === true) return false;
		return !(message.content.length === 0 && (message.stopReason === 'error' || message.stopReason === 'aborted'));
	});
}
