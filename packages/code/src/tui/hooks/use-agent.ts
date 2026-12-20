import { assembleCodingAgentConfig, resolveCodingModel } from '../../runtime/assembly.js';
import { prepareRecall } from '../../services/memory-context.js';
import { useRef, useCallback } from 'react';
import type { SecurityManager, SecurityConfigSource } from '../../security/index.js';
import type { CustomProviderConfig } from '../../services/config.js';
import { loadConfig, saveConfig } from '../../services/config.js';
import { getAuthKey, lookupContextWindow } from '../utils/model-config.js';
import { read as readCredential } from '../../services/auth-store.js';
import { showToast } from '../components/toast.js';
import { getAgentDefinition, loadAgentCatalog } from '../../agents/index.js';
import type { AgentRegistryConfig } from '../../agents/registry.js';
import { createSecurityManager } from '../../security/index.js';
import type { PermissionRequest, PermissionConfig, SecurityConfig } from '../../security/types.js';
import type { SessionManager } from '../../services/session-manager.js';
import type { SessionStore } from '../../services/session-store.js';
import { initProviders } from '@mohanscodex/spectra-ai';
import type { AssistantMessage, Context, Message, ContextMessage } from '@mohanscodex/spectra-ai';
import { Agent } from '@mohanscodex/spectra-agent';
import { createCodingSession } from '../../runtime/session.js';
import { filterHistoryForAgent } from '../../services/session-history.js';
import type { AgentTool, BeforeModelCallContext } from '@mohanscodex/spectra-agent';
import { assembleWorkspaceTools } from '../../tools/index.js';
import { browserManager } from '../../browser/manager.js';
import { pluginHost } from '../../plugins/host.js';
import type { AskHandler } from '../../tools/ask.js';
import { loadContext } from '../../services/context.js';
import {
	completeContextSnapshot,
	createPreparedContextSnapshot,
	restoreLatestContextSnapshot,
} from '../../services/context-usage.js';
import type {
	ContextAttribution,
	ContextUsageSnapshot,
	PreparedContextSnapshot,
} from '../../services/context-usage.js';
import { createTransformContextFn } from '../../services/compaction.js';
import { runtimeRegistry } from '../../runtime/registry.js';
import type { CompactionModelInfo } from '../../services/compaction.js';



interface UseAgentDeps {
	securityRef: React.MutableRefObject<SecurityManager | null>;
	securityConfig: { permission?: PermissionConfig; security?: SecurityConfig; approvalMode?: 'always-ask' | 'write' | 'yolo'; approval?: Record<string, 'allow' | 'deny' | 'prompt'>; source?: () => SecurityConfigSource };
	enqueuePermission: (req: PermissionRequest, manager?: SecurityManager) => void;
	sessionStore: React.MutableRefObject<SessionStore>;
	sessionId: React.MutableRefObject<string | null>;
	requestAsk: AskHandler;
}
export function useAgent(deps: UseAgentDeps) {
	const { securityRef, securityConfig, enqueuePermission, sessionStore, sessionId, requestAsk } = deps;

	// One Agent instance per session; idle configuration changes do not discard runtime state.
	const agentsMapRef = useRef(new Map<string, Agent>());
	const compactionModelsRef = useRef(new Map<string, CompactionModelInfo>());
	const agentConfigFingerprintsRef = useRef(new Map<string, string>());
	const sessionInputsRef = useRef(new Map<string, {
		sessionId: string;
		model: string;
		provider: string;
		agent: string;
		customProviders: Record<string, CustomProviderConfig>;
		effort: string | undefined;
	}>());
	const contextAttributionRef = useRef(new Map<string, ContextAttribution>());
	const preparedContextRef = useRef(new Map<string, PreparedContextSnapshot>());
	const contextUsageRef = useRef(new Map<string, ContextUsageSnapshot>());

	const managers = useRef(new Map<string, SecurityManager>());
	const initSecurityManager = useCallback(
		(cwd: string, sid: string) => {
			const existingManager = managers.current.get(sid);
			if (existingManager?.cwd === cwd) {
				securityRef.current = existingManager;
				return existingManager;
			}

			const manager = createSecurityManager({
				config: securityConfig.permission,
				security: cwd === process.cwd() ? securityConfig.security : loadConfig(cwd).security,
				approvalMode: securityConfig.approvalMode,
				approval: securityConfig.approval,
				source: cwd === process.cwd() ? securityConfig.source : () => {
				const live = loadConfig(cwd);
				return { permission: live.permission, permissions: live.permissions, approvalMode: live.tools?.approvalMode, approval: live.tools?.approval };
			},
				cwd,
				onWarning: (message) => showToast(message, 'warn'),
				onPersist: (rules) => {
					try {
						const existing = loadConfig();
						const permission: Record<string, unknown> = {
							...(existing.permission ?? {}),
						};
						for (const rule of rules) {
							if (rule.action !== 'allow') continue;
							let entry = permission[rule.permission];
							if (!entry || typeof entry === 'string') {
								permission[rule.permission] = { [rule.pattern]: 'allow' };
							} else if (typeof entry === 'object') {
								if (entry && typeof entry === 'object' && !Array.isArray(entry)) { (entry as Record<string, string>)[rule.pattern] = 'allow'; }
							}
						}
						existing.permission = permission as typeof existing.permission;
						saveConfig(existing);
					} catch {}
				},
			});
			manager.setListener((req) => {
				enqueuePermission(req, manager);
			});
			managers.current.set(sid, manager);
			securityRef.current = manager;
			return manager;
		},
		[securityRef, securityConfig, enqueuePermission],
	);

	// Resolve model config, tools, and system prompt for a given session configuration.
	// Used by both first-creation and Agent.configure() reconfiguration paths.
	const resolveAgentConfig = useCallback(
		async (
			sid: string,
			sModel: string,
			sProvider: string,
			sAgent: string,
			sCustomProviders: Record<string, CustomProviderConfig>,
			sThinkingEffort: string | undefined,
		) => {
			const customCfg = sCustomProviders[sProvider];
			const cred = readCredential(sProvider);
			const sessionEntry = sessionStore.current?.get(sid);
			const sessionCwd = sessionEntry?.directory || process.cwd();
			const sessionStartedAt = sessionEntry?.created ? new Date(sessionEntry.created) : undefined;
			const config = loadConfig(sessionCwd);
			const contextWindow = customCfg?.models?.[sModel]?.contextWindow ?? lookupContextWindow(sModel, sProvider);
			const catalog = await loadAgentCatalog(sessionCwd);
			const def = getAgentDefinition(sAgent, catalog);
			if (!def) throw new Error('Unknown agent: ' + sAgent);
			const manager = initSecurityManager(sessionCwd, sid);
			const effort = sThinkingEffort ?? (def.thinkingLevel === 'off' ? 'none' : def.thinkingLevel);
			const model = resolveCodingModel(sProvider, sModel, customCfg, sid, effort, cred);
			const agentConfig: AgentRegistryConfig = {
				catalog, cwd: sessionCwd, parentRoles: [def], thinkingEffort: effort, model,
				getApiKey: (p: string) => getAuthKey(p),
				safety: config.safety,
			};

			const pool = await assembleWorkspaceTools(manager, { ...agentConfig, cwd: sessionCwd }, sAgent, sessionStore.current, sid, requestAsk);
			const context = loadContext(sessionCwd, {
				model: sModel,
				provider: sProvider,
				sessionStartedAt,
				references: config.references,
			});

			const sharedRuntime = assembleCodingAgentConfig({ context, tools: pool, contextWindow, provider: sProvider, rolePrompt: def.prompt,
				model: agentConfig.model, cwd: sessionCwd, memory: config.memory, getApiKey: p => getAuthKey(p),
				safety: config.safety, thinkingEffort: effort, maxTurns: def.maxTurns });
			const { skillsHint, baseSystemPrompt } = sharedRuntime;
			const sessionKey = `${sid}:session`;
			const attribution: ContextAttribution = {
				baseSystemPrompt,
				systemContext: [
					context.sections.environment,
					context.sections.projectReferences,
					...context.sections.instructionFiles,
				].filter(Boolean),
				skillsHint,
				fingerprint: context.fingerprint,
			};
			contextAttributionRef.current.set(sessionKey, attribution);
			compactionModelsRef.current.set(sessionKey, sharedRuntime.compactionModel);
			return sharedRuntime;
		},
		[initSecurityManager, requestAsk, sessionStore],
	);

	function runtimeFingerprint(config: {
		model: { id: string; provider: string };
		systemPrompt: string;
		tools: AgentTool[];
		maxTurns?: number;
		streamOptions?: unknown;
		contextMessages?: readonly ContextMessage[];
		safety?: unknown;
	}): string {
		return JSON.stringify({
			revision: runtimeRegistry.revision,
			model: config.model,
			systemPrompt: config.systemPrompt,
			tools: config.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
			maxTurns: config.maxTurns,
			streamOptions: config.streamOptions,
			contextMessages: config.contextMessages,
			safety: config.safety,
		});
	}


	// Per-session agent: one Agent instance lives in the map keyed by sessionId.
	// Non-streaming calls apply Agent.configure() atomically; streaming returns the live agent as-is.
	// History is NEVER restored here — callers must use restoreSessionHistory explicitly,
	// avoiding duplication with the user message that use-chat-submit persists before this call.
	const getOrCreateAgent = useCallback(
		async (
			sessionId: string,
			selectedModel: string | null,
			provider: string | null,
			selectedAgent: string,
			customProviders: Record<string, CustomProviderConfig>,
			thinkingEffort: string | undefined,
			history?: Message[],
			signal?: AbortSignal,
		) => {
			if (!selectedModel || !provider) return null;

			const sessionKey = `${sessionId}:session`;
			sessionInputsRef.current.set(sessionKey, {
				sessionId,
				model: selectedModel,
				provider,
				agent: selectedAgent,
				customProviders,
				effort: thinkingEffort,
			});

			// --- Existing agent for this session ---
			// Discard the cancelled SDK history even if the provider finishes
			// before the next prompt. Only the persisted transcript is trusted.
			signal?.throwIfAborted();
			signal?.addEventListener('abort', () => {
				agentsMapRef.current.delete(sessionKey);
			}, { once: true });
			const existing = agentsMapRef.current.get(sessionKey);
			if (existing) {
				// While streaming, return as-is — steering handles queued messages
				// and configure() would throw.
				if (existing.isStreaming) return existing;

				// Non-streaming: rebuild runtime config and apply atomically.
				// History, abort controller, and event listeners are preserved.
				const runtimeConfig = await resolveAgentConfig(
					sessionId, selectedModel, provider, selectedAgent, customProviders, thinkingEffort,
				);
				signal?.throwIfAborted();
				const fingerprint = runtimeFingerprint(runtimeConfig);
				if (agentConfigFingerprintsRef.current.get(sessionKey) === fingerprint) return existing;
				try {
					existing.configure(runtimeConfig);
					agentConfigFingerprintsRef.current.set(sessionKey, fingerprint);
				} catch (error) {
					if (existing.isStreaming) return existing;
					throw error;
				}
				return existing;
			}

			// --- First creation for this session ---
			initProviders();

			const runtimeConfig = await resolveAgentConfig(
				sessionId, selectedModel, provider, selectedAgent, customProviders, thinkingEffort,
			);

			signal?.throwIfAborted();
			const transformContext = createTransformContextFn(
				() => compactionModelsRef.current.get(sessionKey) ?? null,
				(p: string) => getAuthKey(p),
				{},
				{
					onCompacted: (compacted) => {
						const session = sessionStore.current.get(sessionId);
						if (!session) return;
						session.messages = [...compacted];
						sessionStore.current.save(session);
					},
				},
			);

			const beforeModelCall = async (prepared: BeforeModelCallContext) => {
				const attribution = contextAttributionRef.current.get(sessionKey);
				const modelInfo = compactionModelsRef.current.get(sessionKey);
				if (!attribution || !modelInfo) return undefined;
				const preparedContext: Context = {
					systemPrompt: prepared.systemPrompt,
					tools: [...prepared.tools],
					...prepareRecall(prepared, sessionStore.current.get(sessionId)?.directory || process.cwd(), modelInfo.contextWindow),
				};
				const snapshot = createPreparedContextSnapshot({
					context: preparedContext,
					attribution,
					modelId: prepared.model.id,
					providerId: prepared.model.provider,
					contextWindow: modelInfo.contextWindow,
				});
				preparedContextRef.current.set(sessionKey, snapshot);
				return { messages: preparedContext.messages, contextMessages: preparedContext.contextMessages };
			};

			const agent = createCodingSession({
				...runtimeConfig,
				sessionId: sessionKey,
				getApiKey: (p: string) => getAuthKey(p),
				transformContext,
				beforeModelCall,
			});

			const modelHistory = history ? filterHistoryForAgent(history) : [];
			if (modelHistory.length > 0) agent.restoreHistory(modelHistory);
			agentsMapRef.current.set(sessionKey, agent);
			void pluginHost.runSessionStart(sessionId);
			agentConfigFingerprintsRef.current.set(sessionKey, runtimeFingerprint(runtimeConfig));

			return agent;
		},
		[initSecurityManager, sessionStore, resolveAgentConfig],
	);

	/** Re-apply the current runtime registry to every idle agent; streaming agents wait for the next turn. */
	const refreshAgents = useCallback(async () => {
		for (const [key, inputs] of sessionInputsRef.current) {
			const agent = agentsMapRef.current.get(key);
			if (!agent || agent.isStreaming) continue;
			try {
				await getOrCreateAgent(
					inputs.sessionId,
					inputs.model,
					inputs.provider,
					inputs.agent,
					inputs.customProviders,
					inputs.effort,
				);
			} catch {
				// A failed reconfigure keeps the previous agent config.
			}
		}
	}, [getOrCreateAgent]);

	// Restore a session's message history into its agent (called when loading a session)
	const restoreSessionHistory = useCallback(
		async (
			sessionId: string,
			selectedModel: string | null,
			provider: string | null,
			selectedAgent: string,
			customProviders: Record<string, CustomProviderConfig>,
			thinkingEffort: string | undefined,
			messages: Message[],
		) => {
			const agent = await getOrCreateAgent(sessionId, selectedModel, provider, selectedAgent, customProviders, thinkingEffort);
			const modelHistory = filterHistoryForAgent(messages);
			if (agent && !agent.isStreaming && modelHistory.length > 0) {
				agent.restoreHistory(modelHistory);
			}
				const restored = restoreLatestContextSnapshot(messages);
				if (restored) contextUsageRef.current.set(`${sessionId}:session`, restored);
			return agent;
		},
		[getOrCreateAgent],
	);

	const recordContextUsage = useCallback((sessionId: string, assistant: AssistantMessage) => {
		const key = `${sessionId}:session`;
		const prepared = preparedContextRef.current.get(key);
		if (!prepared) return undefined;
		const snapshot = completeContextSnapshot(prepared, assistant);
		contextUsageRef.current.set(key, snapshot);
		return snapshot;
	}, []);

	const getContextUsage = useCallback((sessionId: string | null) => {
		if (!sessionId) return undefined;
		return contextUsageRef.current.get(`${sessionId}:session`);
	}, []);

	const removeSessionAgent = useCallback((sessionId: string) => {
		void pluginHost.runSessionEnd(sessionId);
		void browserManager.closeSession(sessionId);
		const key = `${sessionId}:session`;
		const agent = agentsMapRef.current.get(key);
		if (agent) {
			agent.reset();
			agentsMapRef.current.delete(key);
			compactionModelsRef.current.delete(key);
			agentConfigFingerprintsRef.current.delete(key);
			managers.current.delete(key.replace(/:session$/, ''));
			contextAttributionRef.current.delete(key);
			preparedContextRef.current.delete(key);
			contextUsageRef.current.delete(key);
			sessionInputsRef.current.delete(key);
		}
	}, []);

	return {
		agentsMapRef,
		getOrCreateAgent,
		refreshAgents,
		restoreSessionHistory,
		removeSessionAgent,
		getPromptEstimate: (id: string) => {
			const snapshot = preparedContextRef.current.get(id + ':session');
			return snapshot ? snapshot.nonMessageTokens + snapshot.preparedMessagesTokens : 0;
		},
		recordContextUsage,
		getContextUsage,
		contextUsageRef,
	};
}

export function createSessionSecurityManager(
	securityConfig: { permission?: PermissionConfig; security?: SecurityConfig; approvalMode?: 'always-ask' | 'write' | 'yolo'; approval?: Record<string, 'allow' | 'deny' | 'prompt'>; source?: () => SecurityConfigSource },
	enqueuePermission: (req: PermissionRequest, manager?: SecurityManager) => void,
	cwd = process.cwd(),
): SecurityManager {
	const manager = createSecurityManager({
		config: securityConfig.permission,
		security: cwd === process.cwd() ? securityConfig.security : loadConfig(cwd).security,
		approvalMode: securityConfig.approvalMode,
		approval: securityConfig.approval,
		source: cwd === process.cwd() ? securityConfig.source : () => {
				const live = loadConfig(cwd);
				return { permission: live.permission, permissions: live.permissions, approvalMode: live.tools?.approvalMode, approval: live.tools?.approval };
			},
		cwd,
		onWarning: (message) => showToast(message, 'warn'),
		onPersist: (rules) => {
			try {
				const existing = loadConfig();
				const permission: Record<string, unknown> = {
					...(existing.permission ?? {}),
				};
				for (const rule of rules) {
					if (rule.action !== 'allow') continue;
					let entry = permission[rule.permission];
					if (!entry || typeof entry === 'string') {
						permission[rule.permission] = { [rule.pattern]: 'allow' };
					} else if (typeof entry === 'object') {
						if (entry && typeof entry === 'object' && !Array.isArray(entry)) { (entry as Record<string, string>)[rule.pattern] = 'allow'; }
					}
				}
				existing.permission = permission as typeof existing.permission;
				saveConfig(existing);
			} catch {}
		},
	});
	manager.setListener((req) => {
		enqueuePermission(req, manager);
	});
	return manager;
}

export function createSessionFactory(
	securityConfig: { permission?: PermissionConfig; security?: SecurityConfig; approvalMode?: 'always-ask' | 'write' | 'yolo'; approval?: Record<string, 'allow' | 'deny' | 'prompt'>; source?: () => SecurityConfigSource },
	enqueuePermission: (req: PermissionRequest, manager?: SecurityManager) => void,
	sessionStore?: SessionStore,
) {
	return async (
		model: string,
		provider: string,
		agentName: string,
		customProviders: Record<string, CustomProviderConfig>,
		thinkingEffort: string | undefined,
		securityManager: SecurityManager,
		sessionId?: string,
	) => {
		initProviders();
		const customCfg = customProviders[provider];


		const sessionEntry = sessionId ? sessionStore?.get(sessionId) : undefined;
		const sessionCwd = sessionEntry?.directory || process.cwd();
		const config = loadConfig(sessionCwd);
		const contextWindow = customCfg?.models?.[model]?.contextWindow ?? lookupContextWindow(model, provider);
		const catalog = await loadAgentCatalog(sessionCwd);
		const def = getAgentDefinition(agentName, catalog);
		if (!def) throw new Error('Unknown agent: ' + agentName);
		if (securityManager.cwd !== sessionCwd) securityManager = createSessionSecurityManager(securityConfig, enqueuePermission, sessionCwd);
		const effort = thinkingEffort ?? (def.thinkingLevel === 'off' ? 'none' : def.thinkingLevel);
		const resolved = resolveCodingModel(provider, model, customCfg, sessionId, effort, readCredential(provider));
		const agentConfig = {
			catalog, cwd: sessionCwd, parentRoles: [def], thinkingEffort: effort, model: resolved,
			getApiKey: getAuthKey, safety: config.safety,
		};
		const pool = await assembleWorkspaceTools(securityManager, agentConfig, agentName, sessionStore, sessionId);
		const context = loadContext(sessionCwd, {
			model,
			provider,
			sessionStartedAt: sessionEntry?.created ? new Date(sessionEntry.created) : undefined,
			references: config.references,
		});

		const modelConfig = agentConfig.model;
		const sharedRuntime = assembleCodingAgentConfig({ context, tools: pool, contextWindow, provider, rolePrompt: def.prompt,
			model: modelConfig, cwd: sessionCwd, memory: config.memory, getApiKey: p => getAuthKey(p),
			safety: config.safety, thinkingEffort: effort, maxTurns: def.maxTurns });
		const transformContext = createTransformContextFn(
			() => sharedRuntime.compactionModel,
			(p: string) => getAuthKey(p),
			{},
			{
				onCompacted: (compacted) => {
					if (!sessionStore || !sessionId) return;
					const session = sessionStore.get(sessionId);
					if (!session) return;
					session.messages = [...compacted];
					sessionStore.save(session);
				},
			},
		);


		const agent = createCodingSession({ ...sharedRuntime, transformContext }, { sessionId });

		return { agent, config: agentConfig, securityManager };
	};
}
