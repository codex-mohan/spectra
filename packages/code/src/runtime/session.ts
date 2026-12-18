import { Agent, type AgentConfig } from '@mohanscodex/spectra-agent';
import type { Message } from '@mohanscodex/spectra-ai';

/** Shared session-to-agent boundary used by TUI, ACP and headless hosts. */
export function createCodingSession(config: AgentConfig, options: { sessionId?: string; history?: readonly Message[] } = {}): Agent {
	const agent = new Agent({ ...config, ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
	if (options.history?.length) agent.restoreHistory([...options.history]);
	return agent;
}
