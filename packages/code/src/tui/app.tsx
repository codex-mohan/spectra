import { useRef, useCallback, useEffect, useMemo, useState } from 'react';
import { useKeyboard } from '@opentui/react';
import { useStableTerminalDimensions } from './hooks/use-stable-terminal-dimensions.js';
import type { CliRenderer } from '@opentui/core';
import { c, SPINNER } from './theme.js';
import { ChatArea } from './components/chat-area.js';
import { ActivityFooter } from './components/activity-footer.js';
import { PendingQueue } from './components/pending-queue.js';
import { CommandPalette } from './components/command-palette.js';
import { PromptBar, type PromptBarRef } from './prompt-bar.js';
import { FileAutocomplete } from './components/file-autocomplete.js';
import { HomeTitle } from './components/home-title.js';
import { Tips } from './tips.js';
import { titlecase } from './utils.js';
import type { ChatMessage } from './types.js';
import { SessionStore } from '../services/session-store.js';
import { APP_VERSION } from '../services/app-version.js';
import { SessionManager } from '../services/session-manager.js';
import { SnapshotManager } from '../services/snapshot-manager.js';
import { PromptHistoryService } from '../services/prompt-history.js';
import type { Message } from '@mohanscodex/spectra-ai';
import { ProviderConnectFlow } from './ui/provider-connect-flow.js';
import { SessionList } from './ui/session-list.js';
import { ModelSwitcher } from './ui/model-switcher.js';
import { ManageProvidersDialog } from './ui/manage-providers-dialog.js';
import { DoctorDialog } from './ui/doctor-dialog.js';
import { AboutDialog } from './ui/about-dialog.js';
import { AgentSwitcher } from './ui/agent-switcher.js';
import { ThinkingEffortDialog } from './ui/thinking-effort-dialog.js';
import { McpManageDialog } from './ui/mcp-manage-dialog.js';
import { DebugDialog } from './ui/debug-dialog.js';
import { UpdateDialog, UPDATE_COMMAND } from './ui/update-dialog.js';
import { SessionStatsDialog } from './ui/session-stats-dialog.js';
import { ContextUsageDialog } from './ui/context-usage-dialog.js';
import { UsageDialog } from './ui/usage-dialog.js';
import { MemoryDialog } from './ui/memory-dialog.js';
import { SettingsDialog } from './ui/settings-dialog.js';
import { PluginsDialog } from './ui/plugins-dialog.js';
import { SkillsDialog } from './ui/skills-dialog.js';
import { MessageControls } from './ui/message-controls.js';
import { AskMenu } from './ui/ask-dialog.js';
import { ToastContainer, showToast } from './components/toast.js';
import { SubagentNav } from './components/subagent-footer.js';
import clipboard from 'clipboardy';
import { loadPricingFromModelsDev, formatCost, getPricingStatus } from '@mohanscodex/spectra-ai';
import { buildCmdItems } from './commands.js';
import { slashHead, slashTokenAt } from './slash-commands.js';
import { findAtTrigger } from './utils/prompt-triggers.js';
import { loadAllSkills } from '../services/skill-catalog.js';
import { SlashAutocomplete } from './components/slash-autocomplete.js';
import { type ArgCompletion, type CommandDefinition, buildCommandRegistry, type ResolvedCommand } from './command-types.js';
import { ArgAutocomplete } from './components/arg-autocomplete.js';
import { checkForUpdate } from './utils/update-check.js';
import { VERSION } from './utils/version.js';
import { setTerminalTitle, formatSessionTitle } from './utils/terminal-title.js';
import { loadConfig, type CustomProviderConfig } from '../services/config.js';
import { listConnectedServers, shutdownAllServers } from '../integrations/mcp/index.js';
import { registerAllCustomProviders } from '../services/custom-providers.js';
import { PermissionDialog } from './ui/permission-dialog.js';
import { PLACEHOLDERS } from './app-constants.js';
import { getBuiltinCatalog, loadAgentCatalog, type AgentCatalog } from '../agents/index.js';
import { resolveAgentAccentColor } from './utils/agent-color.js';
import { OnboardingApprovalsDialog, OnboardingDoneDialog, OnboardingSymbolsDialog, OnboardingWelcomeDialog } from './ui/onboarding-dialog.js';
import { detectEnvProvider, markOnboardingComplete, setApprovalModeConfig, setGlyphModeConfig } from '../services/onboarding.js';
import { setGlyphMode } from './utils/nerd-font.js';

import { loadSavedConfig, saveModelConfig, fmtCtx, lookupContextWindow } from './utils/model-config.js';
import { sdkMessagesToChatMessages, sumTurnTokens } from './utils/session-messages.js';
import { usePermissionQueue } from './hooks/use-permission-queue.js';
import { useRevert } from './hooks/use-revert.js';
import { useAgent, createSessionFactory, createSessionSecurityManager } from './hooks/use-agent.js';
import { useChatSubmit } from './hooks/use-chat-submit.js';
import { useAppKeyboard } from './hooks/use-app-keyboard.js';
import { useGitStatus } from './hooks/use-git-status.js';
import { useLspStatus } from './hooks/use-lsp-status.js';
import { shouldCommitDraft } from './utils/draft-commit.js';
import { diagnosticsInbox, formatDiagnosticsEntry } from '../services/diagnostics-inbox.js';
import { runtimeRegistry } from '../runtime/registry.js';
import { useLazyRef } from './utils/lazy-ref.js';
import { GitStatusSegment } from './components/git-status.js';
import { glyphFor } from './utils/icons.js';
import { getToolStats } from '../tools/index.js';
import { useSessionState } from './hooks/use-session-state.js';
import { cycleEffort } from './variant-cycle.js';
import type { SecurityManager } from '../security/index.js';
import { jobRegistry } from '../services/job-registry.js';
import { browserManager } from '../browser/manager.js';
import { pluginHost, shutdownWorkspacePlugins } from '../plugins/host.js';
import { saveDraft, consumeDraft } from '../services/draft-store.js';
import { createExitGate, type ExitReason } from './input/exit.js';
import { loadTemplateDefinitions, templatesToCommands } from '../command/index.js';
import { createContextBreakdown, restoreLatestContextSnapshot } from '../services/context-usage.js';
import type { AskHandler, AskToolDetails, AskToolInput } from '../tools/ask.js';

function orderPaletteCommands(entries: readonly ResolvedCommand[]): ResolvedCommand[] {
	const templates = entries.filter((entry) => entry.definition.category === 'Templates');
	if (templates.length === 0) return [...entries];

	const remaining = entries.filter((entry) => entry.definition.category !== 'Templates');
	let insertAt = remaining.length;
	for (let index = remaining.length - 1; index >= 0; index--) {
		if (remaining[index]?.definition.category === 'Agent') {
			insertAt = index + 1;
			break;
		}
	}

	return [...remaining.slice(0, insertAt), ...templates, ...remaining.slice(insertAt)];
}

export function App({ renderer, autoOnboarding = false }: { renderer: CliRenderer; autoOnboarding?: boolean }) {
	const { width: termWidth, height: termHeight } = useStableTerminalDimensions();

	// --- State ---
	const [savedConfig, setSavedConfig] = useState(loadSavedConfig);
	const [customProviders, setCustomProviders] = useState<Record<string, CustomProviderConfig>>(() => {
		const cfg = loadConfig();
		const cp = cfg.providers || {};
		registerAllCustomProviders(cp);
		return cp;
	});
	const [route, setRoute] = useState<'home' | 'chat'>('home');
	const [spinnerFrame, setSpinnerFrame] = useState(0);
	const [showCmd, setShowCmd] = useState(false);
	const [cmdFilter, setCmdFilter] = useState('');
	const [cmdSelected, setCmdSelected] = useState(0);
	const [showThinking, setShowThinking] = useState(true);
	const [showToolCalls, setShowToolCalls] = useState(true);
	const [activeJobs, setActiveJobs] = useState(0);
	const [runtimeRevision, setRuntimeRevision] = useState(0);

	const [submitKey, setSubmitKey] = useState(0);
	const [dialogStep, setDialogStep] = useState<any>(null);
	const [onboardingActive, setOnboardingActive] = useState(false);
	const autoOnboardingRef = useRef(false);
	const [pluginRevision, setPluginRevision] = useState(0);
	const [askRequest, setAskRequest] = useState<AskToolInput | null>(null);
	const [updateVersion, setUpdateVersion] = useState<string | null>(null);
	const [placeholderIdx, setPlaceholderIdx] = useState(0);
	const [navKey, setNavKey] = useState(0);
	const [homeKey, setHomeKey] = useState(0);
	const [msgControls, setMsgControls] = useState<ChatMessage | null>(null);
	const [revertPoint, setRevertPoint] = useState<string | null>(null);
	const [draftText, setDraftText] = useState('');
	const [draftCursor, setDraftCursor] = useState(0);
	const [midSlashDismissed, setMidSlashDismissed] = useState(false);
	const [skillCommands, setSkillCommands] = useState<ResolvedCommand[]>([]);
	const completionGuardRef = useRef<{ text: string; at: number } | null>(null);
	const [slashSelected, setSlashSelected] = useState(0);
	const [slashArgSelected, setSlashArgSelected] = useState(0);
	const [promptPosition, setPromptPosition] = useState({ top: 0, left: 0, width: 0 });

	useEffect(() => {
		if (!autoOnboarding || autoOnboardingRef.current) return;
		autoOnboardingRef.current = true;
		setOnboardingActive(true);
		setDialogStep({ type: 'onboarding-welcome' });
	}, [autoOnboarding]);

	// Child session view-switching state (Phase 1)
	const [viewingChildSession, setViewingChildSession] = useState<string | null>(null);
	const parentSessionIdRef = useRef<string | null>(null);

	// Per-session state
	const sessionState = useSessionState();
	const messages = sessionState.activeState.messages;
	const pendingSteering = sessionState.activeState.pendingSteering;
	const pendingFollowUp = sessionState.activeState.pendingFollowUp;
	const isLoading = sessionState.activeState.isLoading;
	const status = sessionState.activeState.status;
	const tokenUsage = sessionState.activeState.tokenUsage;
	const meter = sessionState.activeState.meter;
	const live = meter?.snapshot();
	const elapsedMs = live?.elapsedMs ?? sessionState.activeState.elapsedMs;
	const lastTurn = useMemo(() => messages.slice().reverse().find(m => m.role === 'assistant')?.turnTotals, [messages]);
	const tokPerSec = sessionState.activeState.tokPerSec;
	const selectedAgent = sessionState.activeState.selectedAgent;
	const turnCount = messages.filter((m: any) => m.role === 'user').length;
	const sessionTokens = useMemo(() => sumTurnTokens(messages), [messages]);
	const toolCallCount = useMemo(
		() => messages.reduce((total, message) => total + (message.blocks?.filter((block) => block.type === 'toolCall').length ?? 0), 0),
		[messages],
	);
	const avgTurnMs = useMemo(() => {
		const durations = messages
			.map((message) => message.turnDurationMs)
			.filter((value): value is number => typeof value === 'number' && value > 0);
		if (durations.length === 0) return null;
		return durations.reduce((total, value) => total + value, 0) / durations.length;
	}, [messages]);
	const selectedModel = sessionState.activeState.selectedModel ?? savedConfig.model;
	const selectedProvider = sessionState.activeState.selectedProvider ?? savedConfig.provider;
	const thinkingEffort = sessionState.activeState.thinkingEffort;
	const contextBreakdown = useMemo(
		() => sessionState.activeState.contextUsage ? createContextBreakdown(sessionState.activeState.contextUsage) : undefined,
		[sessionState.activeState.contextUsage],
	);
	const selectedAgentRef = useRef(selectedAgent);
	selectedAgentRef.current = selectedAgent;
	const selectedModelRef = useRef(selectedModel);
	selectedModelRef.current = selectedModel;
	const selectedProviderRef = useRef(selectedProvider);
	selectedProviderRef.current = selectedProvider;
	const thinkingEffortRef = useRef(thinkingEffort);
	thinkingEffortRef.current = thinkingEffort;

	// Setters for active session (UI-driven changes)
	const setMessages = (fn: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
		const id = sessionState.activeSessionId || '';
		if (typeof fn === 'function') sessionState.setMessagesIn(id, fn);
		else sessionState.set(id, { messages: fn });
	};
	const updateMessage = (msgId: string, patch: Partial<ChatMessage>) => {
		sessionState.updateMessageIn(sessionState.activeSessionId || '', msgId, patch);
	};
	const setIsLoading = (v: boolean | ((prev: boolean) => boolean)) => {
		const id = sessionState.activeSessionId || '';
		const current = sessionState.getState(id);
		const resolved = typeof v === 'function' ? v(current.isLoading) : v;
		sessionState.setLoadingIn(id, resolved);
	};
	const setStatus = (s: string | ((prev: string) => string)) => {
		const id = sessionState.activeSessionId || '';
		const current = sessionState.getState(id);
		const resolved = typeof s === 'function' ? s(current.status) : s;
		sessionState.setStatusIn(id, resolved);
	};
	const setTokenUsage = (fn: { input: number; output: number } | ((prev: { input: number; output: number }) => { input: number; output: number })) => {
		const id = sessionState.activeSessionId || '';
		if (typeof fn === 'function') sessionState.setTokenUsageIn(id, fn);
		else sessionState.set(id, { tokenUsage: fn });
	};
	const setElapsedMs = (v: number | null | ((prev: number | null) => number | null)) => {
		const id = sessionState.activeSessionId || '';
		const current = sessionState.getState(id);
		const resolved = typeof v === 'function' ? v(current.elapsedMs) : v;
		sessionState.setElapsedMsIn(id, resolved);
	};
	const setTokPerSec = (v: number | null | ((prev: number | null) => number | null)) => {
		const id = sessionState.activeSessionId || '';
		const current = sessionState.getState(id);
		const resolved = typeof v === 'function' ? v(current.tokPerSec) : v;
		sessionState.setTokPerSecIn(id, resolved);
	};
	const setSelectedAgent = (v: string | ((prev: string) => string)) => {
		const current = sessionState.getState(sessionState.activeSessionId);
		const resolved = typeof v === 'function' ? v(current.selectedAgent) : v;
		selectedAgentRef.current = resolved;
		sessionState.setActive({ selectedAgent: resolved });
	};
	const setSelectedModel = (v: string | null | ((prev: string | null) => string | null)) => {
		const current = sessionState.getState(sessionState.activeSessionId);
		const resolved = typeof v === 'function' ? v(current.selectedModel) : v;
		selectedModelRef.current = resolved;
		sessionState.setActive({ selectedModel: resolved });
	};
	const setSelectedProvider = (v: string | null | ((prev: string | null) => string | null)) => {
		const current = sessionState.getState(sessionState.activeSessionId);
		const resolved = typeof v === 'function' ? v(current.selectedProvider) : v;
		selectedProviderRef.current = resolved;
		sessionState.setActive({ selectedProvider: resolved });
	};
	const setThinkingEffort = (v: string | undefined | ((prev: string | undefined) => string | undefined)) => {
		const current = sessionState.getState(sessionState.activeSessionId);
		const resolved = typeof v === 'function' ? v(current.thinkingEffort) : v;
		thinkingEffortRef.current = resolved;
		sessionState.setActive({ thinkingEffort: resolved });
	};

	const costDisplay = useMemo(() => {
		if (!selectedModel) return null;
		const cost = sessionState.activeState.costSoFar;
		if (cost > 0) return formatCost(cost);
		const selectedProvider = sessionState.activeState.selectedProvider;
		if (selectedProvider && getPricingStatus({ provider: selectedProvider, id: selectedModel }) === 'free') return 'Free';
		return null;
	}, [sessionState.activeState.costSoFar, sessionState.activeState.selectedProvider, selectedModel]);

	// --- Refs ---
	const promptTextareaRef = useRef<unknown>(null);
	const promptBarRef = useRef<PromptBarRef | null>(null);
	const sessionStore = useLazyRef(() => new SessionStore());
	const sessionId = useRef<string | null>(null);
	const dialogKeyHandler = useRef<((key: unknown) => void) | null>(null);
	const askPendingRef = useRef<{
		resolve: (details: AskToolDetails | undefined) => void;
		signal?: AbortSignal;
		onAbort: () => void;
	} | null>(null);
	const isStreamingRef = useRef(false);
	const currentTurnStartRef = useRef<number | null>(null);
	const currentTurnMsgIdRef = useRef<string | null>(null);
	const snapshotManager = useLazyRef(() => new SnapshotManager({ workdir: process.cwd() }));
	const promptHistoryService = useLazyRef(() => new PromptHistoryService());
	const updatePromptPosition = useCallback((pos: { top: number; left: number; width: number }) => {
		setPromptPosition((previous) => (
			previous.top === pos.top && previous.left === pos.left && previous.width === pos.width ? previous : pos
		));
	}, []);
	const draftCommittedRef = useRef(false);
	const handlePromptTextChange = useCallback((text: string, cursor: number) => {
		draftTextRef.current = text;
		const relevant = shouldCommitDraft(text);
		if (!relevant && !draftCommittedRef.current) return;
		draftCommittedRef.current = relevant;
		setDraftText(text);
		setDraftCursor(cursor);
		setMidSlashDismissed(false);
	}, []);
	const handleGetTextarea = useCallback((ref: unknown) => {
		promptTextareaRef.current = ref;
	}, []);
	const handleGetPromptBar = useCallback((ref: PromptBarRef) => {
		promptBarRef.current = ref;
	}, []);
	const draftTextRef = useRef('');
	const shuttingDownRef = useRef(false);
	const shutdownRef = useRef<(reason: ExitReason) => void>(() => {});
	const exitGateRef = useRef<ReturnType<typeof createExitGate> | null>(null);

	const restoreDraft = useCallback((id: string) => {
		const draft = consumeDraft(id);
		if (!draft) return;
		setDraftText(draft);
		setTimeout(() => promptBarRef.current?.restoreDraft(draft), 0);
	}, []);

	const securityRef = useRef<SecurityManager | null>(null);

	const { permissionRequest, enqueuePermission, resolvePermission } = usePermissionQueue(securityRef);
	const [securityConfig] = useState(() => {
		const cfg = loadConfig();
		return {
			permission: cfg.permission,
			security: cfg.security,
			approvalMode: cfg.tools?.approvalMode,
			approval: cfg.tools?.approval,
			// Read live so permission edits apply without restarting.
			source: () => {
				const live = loadConfig();
				return {
					permission: live.permission,
					permissions: live.permissions,
					approvalMode: live.tools?.approvalMode,
					approval: live.tools?.approval,
				};
			},
		};
	});
	const [agentCatalog, setAgentCatalog] = useState<AgentCatalog>(() => getBuiltinCatalog());

	const settleAsk = useCallback((details: AskToolDetails | undefined) => {
		const pending = askPendingRef.current;
		if (!pending) return;
		pending.signal?.removeEventListener('abort', pending.onAbort);
		askPendingRef.current = null;
		setAskRequest(null);
		pending.resolve(details);
	}, []);

	const requestAsk = useCallback<AskHandler>((input, context) => {
		if (context.signal?.aborted || askPendingRef.current) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			const onAbort = () => {
				const pending = askPendingRef.current;
				if (!pending || pending.resolve !== resolve) return;
				askPendingRef.current = null;
				setAskRequest(null);
				resolve(undefined);
			};
			askPendingRef.current = { resolve, signal: context.signal, onAbort };
			context.signal?.addEventListener('abort', onAbort, { once: true });
			setAskRequest(input);
		});
	}, []);

	const sessionManager = useRef<SessionManager>(
		new SessionManager(
			sessionStore.current,
			createSessionFactory(securityConfig, enqueuePermission, sessionStore.current),
			() => createSessionSecurityManager(securityConfig, enqueuePermission),
		),
	);

	// --- Template commands (loaded async from .spectra/commands) ---
	const [templateDefinitions, setTemplateDefinitions] = useState<readonly CommandDefinition[]>([]);
	const shownDiagnosticsRef = useRef(new Set<string>());
	const agentDiagShownRef = useRef(new Set<string>());

	useEffect(() => {
		let cancelled = false;
		loadAgentCatalog(process.cwd()).then((catalog) => {
			if (cancelled) return;
			setAgentCatalog(catalog);
			for (const d of catalog.diagnostics) {
				const key = `${d.sourcePath}:${d.message}`;
				if (agentDiagShownRef.current.has(key)) continue;
				agentDiagShownRef.current.add(key);
				showToast(d.message, 'warn');
			}
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [runtimeRevision]);

	// --- Derived ---
	const provider = selectedProvider;
	const hasModel = selectedModel !== null && selectedProvider !== null;
	const onboardingEnvProvider = useMemo(() => detectEnvProvider(), []);
	const onboardingApprovalMode = loadConfig().tools?.approvalMode ?? 'write';
	const onboardingGlyphs = loadConfig().ui?.glyphs ?? 'unicode';
	const agentAccentColor = resolveAgentAccentColor(agentCatalog.definitions[selectedAgent]?.color);
	const mcpCount = useMemo(() => listConnectedServers().length, [dialogStep]);
	const customProviderCount = Object.keys(customProviders).length;

	useEffect(() => () => {
		void browserManager.closeAll();
		void shutdownWorkspacePlugins();
	}, []);

	const { status: gitStatus } = useGitStatus(process.cwd(), isLoading);
	const lspCount = useLspStatus();


	useEffect(() => {
		const deliver = (job: import('../services/job-registry.js').JobRecord) => {
			if (!jobRegistry.claimDelivery(job.id)) return;
			sessionManager.current.injectBackgroundResult(
				job.parentSessionId,
				job.childSessionId ?? job.id,
				job.result ?? job.error ?? '',
				job.agent,
				job.description,
				job,
			);
		};
		const unsubscribe = jobRegistry.onSettled(deliver);
		for (const job of jobRegistry.undelivered()) deliver(job);
		const timer = setInterval(() => {
			const owner = sessionId.current;
			setActiveJobs(owner ? jobRegistry.forParent(owner).filter((job) => job.state === 'queued' || job.state === 'running' || job.state === 'paused').length : 0);
		}, 1500);
		return () => {
			unsubscribe();
			clearInterval(timer);
		};
	}, []);

	// --- Effects ---
	useEffect(() => {
		setTerminalTitle('Spectra');
		const id = setInterval(() => setPlaceholderIdx((p) => (p + 1) % PLACEHOLDERS.length), 4000);
		return () => clearInterval(id);
	}, []);

	useEffect(() => {
		loadPricingFromModelsDev().catch(() => {});
		checkForUpdate().then((version) => {
			if (version) setUpdateVersion(version);
		});
	}, []);

	// Load template definitions asynchronously — non-blocking, diagnostics shown once via toast.
	useEffect(() => {
		let stale = false;
		const shellExecution = loadConfig().commands?.shellExecution !== false;
		loadTemplateDefinitions(process.cwd(), { shellExecution })
			.then(({ templates, diagnostics }) => {
				if (stale) return;
				setTemplateDefinitions(templatesToCommands(templates, process.cwd(), { shellExecution }));
				for (const d of diagnostics) {
					const key = `${d.kind}:${d.sourcePath}:${d.message}`;
					if (!shownDiagnosticsRef.current.has(key)) {
						shownDiagnosticsRef.current.add(key);
						showToast(`Template ${d.kind} (${d.sourcePath}): ${d.message}`, 'warn');
					}
				}
			})
			.catch((error) => {
				if (!stale) showToast(`Template loading failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
			});
		return () => { stale = true; };
	}, [runtimeRevision]);

	useEffect(() => {
		if (!isLoading) return;
		const id = setInterval(() => setSpinnerFrame((f) => (f + 1) % SPINNER.length), 80);
		renderer.requestLive();
		return () => {
			clearInterval(id);
			renderer.dropLive();
		};
	}, [isLoading, renderer]);

	useEffect(() => {
		const handler = (selection: { getSelectedText: () => string }) => {
			const text = selection.getSelectedText();
			if (!text) return;
			setTimeout(() => {
				try {
					clipboard.writeSync(text);
					showToast('Copied to clipboard', 'success');
				} catch {}
			}, 2000);
		};
		renderer.on('selection', handler);
		return () => {
			renderer.off?.('selection', handler);
		};
	}, [renderer]);

	// ─── Child view keyboard handler is registered after switchToChildSession/exitChildView are defined ───

	// --- Hooks (order matters for ref lifecycle) ---


	const { agentsMapRef, getOrCreateAgent, refreshAgents, restoreSessionHistory, abortSession, removeSessionAgent, getPromptEstimate, recordContextUsage } = useAgent({
		securityRef,
		securityConfig,
		enqueuePermission,
		sessionStore,
		sessionId,
		requestAsk,
	});

	useEffect(() => runtimeRegistry.subscribe(() => {
		setRuntimeRevision((value) => value + 1);
		void refreshAgents();
	}), [refreshAgents]);

	const { revertedMessagesRef, revertDraftRef, runRevert, runRedo, discardRevert } = useRevert({
		sessionStore,
		sessionId,
		agentsMapRef,
		setMessages,
		setRevertPoint,
		snapshotManager,
		promptTextareaRef,
	});

	useEffect(() => diagnosticsInbox.subscribe((entry) => {
		const activeSession = sessionId.current;
		if (!activeSession) return;
		const text = formatDiagnosticsEntry(entry);
		sessionState.addMessageTo(activeSession, {
			id: `lsp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			role: 'user',
			content: text,
			hiddenSystem: true,
			meta: 'LSP diagnostics',
		});
		sessionStore.current.addMessage(activeSession, {
			role: 'user',
			content: [{ type: 'text', text }],
			metadata: { hidden: true, hiddenSystem: true, meta: 'LSP diagnostics' },
			timestamp: Date.now(),
		});
		if (isStreamingRef.current) agentsMapRef.current.get(activeSession)?.steer(text);
		else agentsMapRef.current.get(activeSession)?.appendMessage(text);
	}), [sessionState, agentsMapRef]);

	const handleCycleVariant = useCallback(() => {
		if (!provider) {
			showToast('No provider configured', 'warn');
			return;
		}
		const nextEffort = cycleEffort(provider, thinkingEffort);
		if (!nextEffort) {
			showToast('No variants available', 'info');
			return;
		}
		setThinkingEffort(nextEffort);
		showToast(nextEffort === 'none' ? 'Thinking: off' : `Thinking: ${nextEffort}`, 'info');
	}, [provider, thinkingEffort]);

	const startOnboarding = useCallback(() => {
		if (isLoading) {
			showToast('Finish the current turn before running setup', 'warn');
			return;
		}
		setOnboardingActive(true);
		setDialogStep({ type: 'onboarding-welcome' });
	}, [isLoading]);

	const finishOnboarding = useCallback(() => {
		markOnboardingComplete();
		setOnboardingActive(false);
		setDialogStep(null);
		setHomeKey((key) => key + 1);
		showToast('Setup complete', 'success');
	}, [setHomeKey]);

	const skipOnboarding = useCallback(() => {
		markOnboardingComplete();
		setOnboardingActive(false);
		setDialogStep(null);
		showToast('Setup skipped · run /onboarding anytime', 'info');
	}, []);

	const cmdItems = useMemo(
		() =>
			buildCmdItems({
				renderer,
				sessionStore: sessionStore.current,
				sessionIdRef: sessionId,
				hasModel,
				selectedModel,
				provider,
				mcpCount,
				customProviderCount,
				messagesLength: messages.length,
				showThinking,
				showToolCalls,
				setRoute,
				setMessages,
				setStatus,
				setElapsedMs,
				setTokPerSec,
				setTokenUsage,
				setShowThinking,
				setShowToolCalls,
				setHomeKey,
				setNavKey,
				setDialogStep,
				startOnboarding,
				onAgentSelected: (agent) => {
					setSelectedAgent(agent);
				},
				onCycleVariant: handleCycleVariant,
				currentEffort: thinkingEffort,
				selectedAgent,
				agentCatalog,
				onSecurityReset: () => {
					securityRef.current?.getReadTracker().reset();
					securityRef.current?.getDoomLoop().reset();
				},
			}),
		[
			renderer,
			hasModel,
			selectedModel,
			provider,
			mcpCount,
			customProviderCount,
			messages.length,
			showThinking,
			showToolCalls,
			handleCycleVariant,
			thinkingEffort,
			selectedAgent,
			agentCatalog,
			sessionStore,
			sessionId,
			setRoute,
			setMessages,
			setStatus,
			setElapsedMs,
			setTokPerSec,
			setTokenUsage,
			setShowThinking,
			setShowToolCalls,
			setHomeKey,
			setNavKey,
			setDialogStep,
			startOnboarding,
			securityRef,
			runtimeRevision,
		],
	);

	const commandRegistry = useMemo(() => buildCommandRegistry(cmdItems, [...templateDefinitions, ...pluginHost.commands()]), [cmdItems, templateDefinitions, pluginRevision]);
	const resolvedEntries = commandRegistry.entries;

	useEffect(() => {
		let cancelled = false;
		loadAllSkills()
			.then((skills) => {
				if (cancelled) return;
				const entries: ResolvedCommand[] = [];
				for (const skill of skills.values()) {
					const name = skill.name.trim();
					// Slash tokens are single words; skip names that cannot be typed as one.
					if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) continue;
					entries.push({
						definition: {
							id: `skill:${name}`,
							name,
							aliases: [],
							title: name,
							description: skill.description || skill.whenToUse || 'Skill',
							category: 'Skills',
							source: 'skill',
							execute: () => undefined,
						},
						invocation: name,
						collisionIndex: 0,
						matchedBy: 'name',
					});
				}
				setSkillCommands(entries);
			})
			.catch(() => {});
		return () => { cancelled = true; };
	}, [runtimeRevision]);

	const { handleSubmit, executeResolvedCommand, updateLastAssistantMeta } = useChatSubmit({
		sessionStore,
		sessionManager,
		sessionState,
		switchSession: sessionState.switchSession,
		sessionId,
		securityRef,
		snapshotManager,
		isStreamingRef,
		currentTurnStartRef,
		currentTurnMsgIdRef,
		revertPoint,
		getOrCreateAgent,
		getPromptEstimate,
		recordContextUsage,
		selectedModel,
		provider,
		selectedAgent,
		selectedAgentRef,
		selectedModelRef,
		selectedProviderRef,
		thinkingEffortRef,
		customProviders,
		thinkingEffort,
		commandRegistry,
		setMessages,
		setIsLoading,
		setStatus,
		setRoute,
		setElapsedMs,
		setTokPerSec,
		setDraftText,
		setSlashSelected,
		setSubmitKey,
		setRevertPoint,
		discardRevert,
		setDialogStep,
		promptHistoryService,
	});

	/**
	 * Enter completes an in-progress mid-text skill token instead of sending the
	 * prompt. Returning true consumes the submit before any message is created.
	 */
	const interceptMidSlashSubmit = useCallback((text: string) => {
		const guard = completionGuardRef.current;
		if (guard && guard.text.trim() === text.trim() && performance.now() - guard.at < 500) {
			completionGuardRef.current = null;
			return true;
		}
		const mid = slashTokenAt(text, text.length);
		if (!mid) return false;
		const q = mid.query.toLowerCase();
		const match = skillCommands.find((command) => command.definition.name.toLowerCase() === q)
			?? skillCommands.find((command) => command.definition.name.toLowerCase().includes(q));
		if (!match) return false;
		const name = match.definition.name;
		const nextText = `${text.slice(0, mid.start)}/${name} ${text.slice(mid.end)}`;
		setDraftText(nextText);
		setDraftCursor(nextText.length);
		promptBarRef.current?.setText(nextText, nextText.length);
		return true;
	}, [skillCommands]);

	// ─── Child session view-switching ───
	const switchToChildSession = useCallback((childId: string) => {
		const childData = sessionStore.current.get(childId);
		if (!childData) return;

		const { messages: childMsgs, tokenUsage: childTokens, costSoFar: childCost } = sdkMessagesToChatMessages({
			messages: childData.messages,
			model: childData.model,
			agent: childData.agent,
		});

		const restoredContext = restoreLatestContextSnapshot(childData.messages);
		sessionState.switchSession(childId);
		sessionState.set(childId, {
			messages: childMsgs,
			tokenUsage: childTokens,
			costSoFar: childCost,
			contextUsage: restoredContext,
			selectedModel: childData.model,
			selectedProvider: childData.provider || childData.model.split('/')[0],
			selectedAgent: childData.agent || 'build',
			thinkingEffort: childData.thinkingEffort || undefined,
			pendingSteering: [],
			pendingFollowUp: [],
		});
		sessionId.current = childId;
		setViewingChildSession(childId);

		restoreSessionHistory(
			childId,
			childData.model,
			childData.provider || childData.model.split('/')[0],
			childData.agent || 'build',
			customProviders,
			childData.thinkingEffort || undefined,
			childData.messages as unknown as Message[],
		).catch(() => {});

		securityRef.current?.getReadTracker().reset();
		securityRef.current?.getDoomLoop().reset();
		setTerminalTitle(formatSessionTitle(childData.title));
		restoreDraft(childId);
	}, [sessionState, sessionStore, sessionId, restoreSessionHistory, customProviders, securityRef, restoreDraft]);

	const exitChildView = useCallback(() => {
		const parentId = parentSessionIdRef.current;
		if (parentId) {
			sessionState.switchSession(parentId);
			sessionId.current = parentId;
			const parentData = sessionStore.current.get(parentId);
			if (parentData) setTerminalTitle(formatSessionTitle(parentData.title));
		}
		parentSessionIdRef.current = null;
		setViewingChildSession(null);
		securityRef.current?.getReadTracker().reset();
		securityRef.current?.getDoomLoop().reset();
	}, [sessionState, sessionStore, sessionId, securityRef]);

	const handleViewChildSession = useCallback((childSessionId: string) => {
		parentSessionIdRef.current = sessionId.current;
		switchToChildSession(childSessionId);
	}, [switchToChildSession, sessionId]);

	useEffect(() => {
		draftTextRef.current = draftText;
	}, [draftText]);

	const shutdown = useCallback((_reason: ExitReason) => {
		if (shuttingDownRef.current) return;
		shuttingDownRef.current = true;
		const id = sessionId.current;
		if (id) saveDraft(id, promptBarRef.current?.readDraft() ?? draftTextRef.current);

		const destroy = () => renderer.destroy();
		const timer = setTimeout(destroy, 2000);
		void (async () => {
			try {
				if (id && isStreamingRef.current) abortSession(id);
			} catch { /* shutdown never throws */ }
			try { await shutdownAllServers(); } catch { /* ignore */ }
			try { sessionStore.current.close(); } catch { /* ignore */ }
			try {
				if (id) {
					for (const job of jobRegistry.forParent(id)) {
						if (job.state === 'running' || job.state === 'queued') jobRegistry.pause(job.id);
					}
				}
			} catch { /* ignore */ }
		})().finally(() => {
			clearTimeout(timer);
			destroy();
		});
	}, [renderer, abortSession]);

	shutdownRef.current = shutdown;
	if (!exitGateRef.current) {
		exitGateRef.current = createExitGate({
			hasDraft: () => draftTextRef.current.trim().length > 0,
			clearDraft: () => {
				setDraftText('');
				promptBarRef.current?.setText('');
			},
			exit: (reason) => shutdownRef.current(reason),
		});
	}

	// ─── Child view keyboard navigation ───
	useKeyboard(
		(key) => {
			if (!viewingChildSession) return;
			if (askRequest || dialogStep || updateVersion || msgControls || permissionRequest || showCmd) return;
			if (key.name === 'escape') {
				if (isStreamingRef.current) return;
				exitChildView();
				return;
			}
			if (key.name === 'p') {
				const child = sessionStore.current.get(viewingChildSession);
				if (!child?.parentId) return;
				const parent = sessionStore.current.getParent(viewingChildSession);
				if (!parent) return;
				if (parent.parentId) {
					parentSessionIdRef.current = parent.parentId;
					switchToChildSession(parent.id);
				} else {
					parentSessionIdRef.current = null;
					sessionState.switchSession(parent.id);
					sessionId.current = parent.id;
					setViewingChildSession(null);
					setTerminalTitle(formatSessionTitle(parent.title));
				}
				return;
			}
			if (key.name === '[') {
				const child = sessionStore.current.get(viewingChildSession);
				const parent = child?.parentId ? sessionStore.current.getParent(viewingChildSession) : null;
				if (parent) {
					const siblings = sessionStore.current.getChildren(parent.id);
					const idx = siblings.findIndex((s) => s.id === viewingChildSession);
					if (idx > 0) switchToChildSession(siblings[idx - 1].id);
				}
				return;
			}
			if (key.name === ']') {
				const child = sessionStore.current.get(viewingChildSession);
				const parent = child?.parentId ? sessionStore.current.getParent(viewingChildSession) : null;
				if (parent) {
					const siblings = sessionStore.current.getChildren(parent.id);
					const idx = siblings.findIndex((s) => s.id === viewingChildSession);
					if (idx >= 0 && idx < siblings.length - 1) switchToChildSession(siblings[idx + 1].id);
				}
				return;
			}
		},
	);

	// --- cmdFiltered + slash ---
	const paletteEntries = useMemo(() => orderPaletteCommands(resolvedEntries), [resolvedEntries]);
	const cmdFiltered = useMemo(() => {
		const q = cmdFilter.toLowerCase();
		return !q
			? paletteEntries
			: paletteEntries.filter(
					(r) =>
						r.definition.title.toLowerCase().includes(q) ||
						r.definition.description.toLowerCase().includes(q) ||
						(r.definition.category && r.definition.category.toLowerCase().includes(q)),
				);
	}, [paletteEntries, cmdFilter]);

	const currentSlashHead = slashHead(draftText);
	const hasSlashArgumentInput = currentSlashHead !== undefined && draftText.length > currentSlashHead.end;

	const midSlashToken = currentSlashHead === undefined ? slashTokenAt(draftText, draftCursor) : undefined;
	const midSlashFiltered = useMemo(() => {
		if (!midSlashToken) return [] as ResolvedCommand[];
		const q = midSlashToken.query.toLowerCase();
		if (!q) return skillCommands;
		return skillCommands.filter((resolved) =>
			resolved.definition.name.toLowerCase().includes(q)
			|| resolved.definition.description.toLowerCase().includes(q),
		);
	}, [midSlashToken, skillCommands]);
	const midSlashActive = midSlashToken !== undefined && !midSlashDismissed && midSlashFiltered.length > 0;

	const slashFiltered = useMemo(() => {
		if (midSlashActive) return midSlashFiltered;
		const head = slashHead(draftText);
		if (!head) return [] as ResolvedCommand[];
		const q = head.name.toLowerCase();
		if (!q) return resolvedEntries;
		return resolvedEntries.filter((resolved) => {
			const definition = resolved.definition;
			if (resolved.invocation.toLowerCase().includes(q)) return true;
			return definition.aliases.some((alias) => alias.toLowerCase().includes(q));
		});
	}, [resolvedEntries, draftText, midSlashActive, midSlashFiltered]);

	const normalizeArgCompletion = useCallback((item: string | ArgCompletion): ArgCompletion => {
		return typeof item === 'string' ? { value: item } : item;
	}, []);

	const [slashArgItems, setSlashArgItems] = useState<ArgCompletion[]>([]);

	useEffect(() => {
		let cancelled = false;
		const head = slashHead(draftText);
		const hasArgumentInput = head !== undefined && draftText.length > head.end;
		if (!head || !hasArgumentInput) {
			setSlashArgItems([]);
			return;
		}
		const matched = commandRegistry.resolve(head.name);
		const completer = matched?.definition.argCompleter;
		if (!completer) {
			setSlashArgItems([]);
			return;
		}
		const result = completer(head.arguments);
		Promise.resolve(result).then((items) => {
			if (!cancelled) setSlashArgItems(items.map(normalizeArgCompletion));
		});
		return () => { cancelled = true; };
	}, [commandRegistry, draftText, normalizeArgCompletion]);

	const slashArgActive = hasSlashArgumentInput && slashArgItems.length > 0;

	const slashActive = (currentSlashHead !== undefined && !hasSlashArgumentInput) || midSlashActive;
	const fileAtActive = useMemo(() => findAtTrigger(draftText, draftCursor) !== null, [draftText, draftCursor]);
	useEffect(() => {
		setSlashSelected(0);
		setSlashArgSelected(0);
	}, [draftText]);
	useEffect(() => {
		if (cmdSelected >= cmdFiltered.length && cmdFiltered.length > 0) setCmdSelected(cmdFiltered.length - 1);
	}, [cmdSelected, cmdFiltered.length]);

	const execCmd = useCallback(
		(item: ResolvedCommand) => {
			void executeResolvedCommand(item, { source: 'palette', args: '' });
			setShowCmd(false);
		},
		[executeResolvedCommand, setShowCmd],
	);

	// --- Keyboard ---
	useAppKeyboard({
		isStreamingRef,
		onCtrlC: () => exitGateRef.current?.ctrlC(),
		onCtrlD: () => exitGateRef.current?.ctrlD(),
		currentTurnStartRef,
		currentTurnMsgIdRef,
		revertPoint,
		revertedMessagesRef,
		runRedo,
		dialogStep,
		askRequest,
		updateVersion,
		msgControls,
		permissionRequest,
		dialogKeyHandler,
		showCmd,
		cmdFilter,
		cmdSelected,
		cmdFiltered,
		draftText,
		slashActive,
		slashFiltered,
		slashSelected,
		slashArgItems,
		slashArgActive,
		slashArgSelected,
		fileAtActive,
		slashRange: midSlashActive ? midSlashToken : undefined,
		onDismissMidSlash: () => setMidSlashDismissed(true),
		onSkillCompleted: (text: string) => {
			completionGuardRef.current = { text, at: performance.now() };
		},
		promptHistoryService,
		selectedAgent,
		primaryAgents: agentCatalog.primary,
		thinkingEffort,
		provider,
		securityRef,
		promptBarRef,
		sessionId,
		abortSession,
		promptTextareaRef,
		setShowCmd,
		setCmdFilter,
		setCmdSelected,
		setDraftText,
		setSlashSelected,
		setSlashArgSelected,
		setNavKey,
		setSelectedAgent,
		setMessages,
		setStatus,
		setThinkingEffort,
		updateMessage,
		updateLastAssistantMeta,
		execCmd,
		handleCycleVariant,
	});

	// --- JSX ---

	return (
		<box flexDirection="column" height={termHeight} backgroundColor={c.bg}>
			{route === 'home' ? (
				<box key={`home-${homeKey}`} flexDirection="column" flexGrow={1}>
					<box flexGrow={1} />
					<box flexDirection="column" alignItems="center" flexShrink={0}>
						<HomeTitle />
						<box height={1} />
						<PromptBar termHeight={termHeight}
							isLoading={isLoading}
							inputKey={`h-${submitKey}-${navKey}`}
							placeholder={`Ask anything... "${PLACEHOLDERS[placeholderIdx]}"`}
							onSubmit={handleSubmit}
							onSubmitIntercept={interceptMidSlashSubmit}
							hasModel={hasModel}
							agent={selectedAgent}
							accentColor={agentAccentColor}
							model={selectedModel || ''}
							provider={provider || ''}
							thinkingEffort={thinkingEffort}
							initialValue={revertDraftRef.current || ''}
							width={Math.min(68, termWidth - 8)}
							focused={!dialogStep && !askRequest && !showCmd && !msgControls && !permissionRequest}
							onTextChange={handlePromptTextChange}
							onGetTextarea={handleGetTextarea}
							onPositionChange={updatePromptPosition}
							onGetPromptBar={handleGetPromptBar}
						/>
						{(status === 'Error' || status === 'Interrupted') && (
							<ActivityFooter width={Math.max(0, Math.min(32, termWidth - 8))}
								isLoading={isLoading} status={status} permissionPending={!!permissionRequest}
								questionPending={!!askRequest}
								runningTools={0} spinner={SPINNER[spinnerFrame]} metrics="" />
						)}
						<box height={1} />
						<box flexDirection="row" justifyContent="flex-end" width={Math.min(68, termWidth - 8)}>
							<box flexDirection="row" gap={2}>
								<box flexDirection="row">
									<text fg={c.text}>tab</text>
									<text fg={c.dim}> agent</text>
								</box>
								<box flexDirection="row">
									<text fg={c.text}>ctrl+t</text>
									<text fg={c.dim}> effort</text>
								</box>
								<box flexDirection="row">
									<text fg={c.text}>ctrl+p</text>
									<text fg={c.dim}> commands</text>
								</box>
							</box>
						</box>
						<box height={1} />
						<box flexDirection="row" gap={4} alignItems="center">
							{[
								{ icon: glyphFor('sessions'), color: c.subtext, label: `${sessionStore.current.list(process.cwd()).length} sessions` },
								{ icon: glyphFor('agents'), color: c.blue, label: `${agentCatalog.primary.length} agents` },
								{ icon: glyphFor('tools'), color: c.warn, label: `${getToolStats().builtin} tools` },
								...(lspCount > 0 ? [{ icon: glyphFor('lsp'), color: c.info, label: `${lspCount} LSP` }] : []),
								{ icon: glyphFor('mcp'), color: c.purple, label: `${mcpCount} MCP` },
							].map((s) => (
								<box key={s.label} flexDirection="row" gap={1} alignItems="center">
									<text fg={s.color}>{s.icon}</text>
									<text fg={c.dim}>{s.label}</text>
								</box>
							))}
						</box>
						<Tips />
					</box>
					<box flexGrow={1} />
					<box
						flexDirection="row"
						justifyContent="space-between"
						paddingLeft={2}
						paddingRight={2}
						height={1}
						marginBottom={1}
					>
						<GitStatusSegment
							cwd={process.cwd()}
							status={gitStatus}
							maxWidth={Math.max(0, termWidth - 4 - `Spectra Code v${APP_VERSION}`.length - 2)}
						/>
						<box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
							<text fg={c.dim}>Spectra Code</text>
							<text fg={c.dim}>v{APP_VERSION}</text>
						</box>
					</box>
				</box>
			) : (
				<box flexDirection="column" height={termHeight} paddingLeft={2} paddingRight={2}>
					{revertPoint && (
						<box flexDirection="column" alignItems="center" paddingY={1}>
							<box flexDirection="row">
								<text fg={c.warn}>Messages reverted. </text>
								<text fg={c.accent}>Ctrl+Y</text>
								<text fg={c.dim}> to redo (messages + files)</text>
							</box>
						</box>
					)}
					<box flexDirection="column" flexGrow={1} paddingBottom={1}>
						<ChatArea
							messages={messages}
							showThinking={showThinking}
							showToolCalls={showToolCalls}
							revertPoint={revertPoint}
							onMessageClick={setMsgControls}
							onTaskClick={handleViewChildSession}
						/>
					</box>
						<PendingQueue
							steering={pendingSteering}
							followUp={pendingFollowUp}
							width={termWidth - 6}
						/>
						<box flexShrink={0}>
							{viewingChildSession ? (
								<SubagentNav
									childSessionId={viewingChildSession}
									sessionStore={sessionStore.current}
								/>
							) : (
								
							<PromptBar termHeight={termHeight}
								isLoading={isLoading}
								inputKey={`c-${submitKey}-${navKey}`}
								placeholder={'Reply...'}
								onSubmit={handleSubmit}
								onSubmitIntercept={interceptMidSlashSubmit}
								hasModel={hasModel}
								agent={selectedAgent}
								accentColor={agentAccentColor}
								model={selectedModel || ''}
								provider={provider || ''}
								thinkingEffort={thinkingEffort}
								initialValue={revertDraftRef.current || ''}
								elapsedMs={elapsedMs}
								tokenUsage={live ?? lastTurn ?? { input: 0, output: 0 }}
								speed={isLoading ? live?.speed : undefined}
								estimated={live?.estimated}
								width={termWidth - 4}
								focused={!dialogStep && !askRequest && !showCmd && !msgControls && !permissionRequest}
								onTextChange={handlePromptTextChange}
								onGetTextarea={handleGetTextarea}
								onPositionChange={updatePromptPosition}
								onGetPromptBar={handleGetPromptBar}
							/>
							
						)}
						<box height={1} />
						<ActivityFooter
							width={Math.max(0, termWidth - 4)}
							isLoading={isLoading}
							status={status}
							pendingSteering={pendingSteering.length}
							permissionPending={!!permissionRequest}
							questionPending={!!askRequest}
							runningTools={messages.filter((message) => message.role === 'tool' && message.streaming && message.toolExecutionStarted).length}
							activity={meter?.activity}
							spinner={meter?.activity === 'Thinking' || meter?.activity === 'Composing'
								? ['✧', '✦', '✳', '✴', '✳', '✦'][spinnerFrame % 6] : SPINNER[spinnerFrame]}
							metrics={(() => {
								const used = contextBreakdown?.usedTokens ?? tokenUsage.input;
								if (used <= 0) return '';
								const window = contextBreakdown?.contextWindow || lookupContextWindow(selectedModel || '', provider);
								return [fmtCtx(used), window ? `(${Math.round(used / window * 100)}%)` : '', costDisplay, activeJobs > 0 ? `⚙${activeJobs}` : ''].filter(Boolean).join(' ');
							})()}
						/>
					</box>
				</box>
			)}
			{showCmd && (
				<CommandPalette
					filter={cmdFilter}
					selected={cmdSelected}
					items={cmdFiltered}
					termWidth={termWidth}
					termHeight={termHeight}
					onFilterChange={(value) => {
						setCmdFilter(value);
						setCmdSelected(0);
					}}
					onNavigate={(delta) => {
						setCmdSelected((previous) => {
							const count = cmdFiltered.length;
							if (count === 0) return 0;
							return (previous + delta + count) % count;
						});
					}}
				/>
			)}
			{!askRequest && slashActive && slashFiltered.length > 0 && (
				<SlashAutocomplete
					query={slashHead(draftText)?.name || ''}
					selected={slashSelected}
					items={slashFiltered}
					termWidth={termWidth}
					termHeight={termHeight}
					route={route}
					promptTop={promptPosition.top}
					promptLeft={promptPosition.left}
					promptWidth={promptPosition.width}
					onNavigate={(delta) => {
						setSlashSelected((previous) => {
							const count = slashFiltered.length;
							if (count === 0) return 0;
							return (previous + delta + count) % count;
						});
					}}
				/>
			)}
			{!askRequest && slashArgActive && (
				<ArgAutocomplete
					commandName={slashHead(draftText)?.name || ''}
					query={slashHead(draftText)?.arguments || ''}
					selected={slashArgSelected}
					items={slashArgItems}
					termWidth={termWidth}
					termHeight={termHeight}
					route={route}
					promptTop={promptPosition.top}
					promptLeft={promptPosition.left}
					promptWidth={promptPosition.width}
					onNavigate={(delta) => {
						setSlashArgSelected((previous) => {
							const count = slashArgItems.length;
							if (count === 0) return 0;
							return (previous + delta + count) % count;
						});
					}}
				/>
			)}
			{!askRequest && fileAtActive && (
				<FileAutocomplete
					draftText={draftText}
					cursor={draftCursor}
					promptTop={promptPosition.top}
					promptLeft={promptPosition.left}
					promptWidth={promptPosition.width}
					termWidth={termWidth}
					termHeight={termHeight}
					route={route}
					promptBarRef={promptBarRef}
				/>
			)}
			{dialogStep?.type === 'provider' && (
				<ProviderConnectFlow
					onboarding={onboardingActive}
					onBack={() => setDialogStep({ type: 'onboarding-welcome' })}
					termWidth={termWidth}
					termHeight={termHeight}
					keyHandlerRef={dialogKeyHandler}
					onModelSelected={(modelId, providerId) => {
						setSelectedModel(modelId);
						setSelectedProvider(providerId);
						setSavedConfig({ model: modelId, provider: providerId });
						saveModelConfig(modelId, providerId);
						showToast(`Model set`, 'success');
						if (onboardingActive) setDialogStep({ type: 'onboarding-approvals' });
						else setDialogStep(null);
					}}
					onClose={() => {
						if (onboardingActive) setDialogStep({ type: 'onboarding-welcome' });
						else setDialogStep(null);
					}}
				/>
			)}
			{dialogStep?.type === 'onboarding-welcome' && (
				<OnboardingWelcomeDialog
					envProvider={onboardingEnvProvider}
					savedModel={savedConfig.model || selectedModel}
					onConnect={() => setDialogStep({ type: 'provider' })}
					onUseEnv={(providerId) => {
						setSelectedProvider(providerId);
						setDialogStep({ type: 'switch-model' });
					}}
					onKeepCurrent={() => setDialogStep({ type: 'onboarding-approvals' })}
					onSkip={skipOnboarding}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
					termWidth={termWidth}
					termHeight={termHeight}
				/>
			)}
			{dialogStep?.type === 'onboarding-approvals' && (
				<OnboardingApprovalsDialog
					current={onboardingApprovalMode}
					onSave={(mode) => {
						setApprovalModeConfig(mode);
						setDialogStep({ type: 'onboarding-symbols' });
					}}
					onBack={() => setDialogStep({ type: 'onboarding-welcome' })}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
					termWidth={termWidth}
					termHeight={termHeight}
				/>
			)}
			{dialogStep?.type === 'onboarding-symbols' && (
				<OnboardingSymbolsDialog
					current={onboardingGlyphs}
					onSave={(mode) => {
						setGlyphModeConfig(mode);
						setGlyphMode(mode);
						setDialogStep({ type: 'onboarding-done' });
					}}
					onBack={() => setDialogStep({ type: 'onboarding-approvals' })}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
					termWidth={termWidth}
					termHeight={termHeight}
				/>
			)}
			{dialogStep?.type === 'onboarding-done' && (
				<OnboardingDoneDialog
					provider={selectedProvider || provider || ''}
					model={selectedModel || savedConfig.model || ''}
					approvals={onboardingApprovalMode}
					glyphs={onboardingGlyphs}
					onFinish={finishOnboarding}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
					termWidth={termWidth}
					termHeight={termHeight}
				/>
			)}
			{dialogStep?.type === 'session-list' && (
				<SessionList
					store={sessionStore.current}
					termWidth={termWidth}
					termHeight={termHeight}
					mode={dialogStep.mode || 'load'}
					onLoad={(data) => {
						const { messages: loadedMsgs, tokenUsage: tu, costSoFar } = sdkMessagesToChatMessages(data);
						const restoredContext = restoreLatestContextSnapshot(sessionStore.current.get(data.id)?.messages ?? []);
						// Switch to the session's per-session state
						sessionState.switchSession(data.id);
						sessionState.set(data.id, {
							messages: loadedMsgs,
							tokenUsage: tu,
							costSoFar,
							contextUsage: restoredContext,
							selectedModel: data.model,
							selectedProvider: data.provider || data.model.split('/')[0],
							selectedAgent: data.agent || 'build',
							thinkingEffort: data.thinkingEffort || undefined,
							pendingSteering: [],
							pendingFollowUp: [],
						});
						sessionId.current = data.id;
						setRoute('chat');
						setDialogStep(null);
						// Restore this session's agent history (per-session Map — doesn't affect other sessions)
						restoreSessionHistory(
							data.id,
							data.model,
							data.provider || data.model.split('/')[0],
							data.agent || 'build',
							customProviders,
							data.thinkingEffort || undefined,
							data.messages as unknown as Message[],
						).catch(() => {});
						securityRef.current?.getReadTracker().reset();
						securityRef.current?.getDoomLoop().reset();
						showToast(`Loaded: ${data.title.slice(0, 40)}`, 'info');
						setTerminalTitle(formatSessionTitle(data.title));
						restoreDraft(data.id);
					}}
					onDelete={(id) => {
						sessionStore.current.delete(id);
						removeSessionAgent(id);
					if (sessionId.current === id) {
						sessionId.current = null;
						sessionState.switchSession(null);
						setRoute('home');
						setHomeKey((k) => k + 1);
						setTerminalTitle('Spectra');
						setDialogStep(null);
					}
						showToast('Session deleted', 'success');
					}}
					onRename={(id, title) => {
						sessionStore.current.rename(id, title);
						showToast('Session renamed', 'success');
					}}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'switch-model' && (
				<ModelSwitcher
					modelId={selectedModel ?? undefined}
					providerId={provider || ''}
					termWidth={termWidth}
					termHeight={termHeight}
					onModelSelected={(modelId, providerId) => {
						setSelectedModel(modelId);
						setSelectedProvider(providerId);
						setSavedConfig({ model: modelId, provider: providerId });
						saveModelConfig(modelId, providerId);
						showToast(`Switched model`, 'info');
						if (onboardingActive) setDialogStep({ type: 'onboarding-approvals' });
						else setDialogStep(null);
					}}
					onClose={() => {
						if (onboardingActive) setDialogStep({ type: 'onboarding-welcome' });
						else setDialogStep(null);
					}}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'manage-providers' && (
				<ManageProvidersDialog
					termWidth={termWidth}
					termHeight={termHeight}
					providers={customProviders}
					onProvidersChange={(updated) => {
						setCustomProviders(updated);
						showToast('Providers updated', 'success');
					}}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'doctor' && dialogStep.result && (
				<DoctorDialog
					result={dialogStep.result}
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'about' && (
				<AboutDialog
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{updateVersion && (
				<UpdateDialog
					newVersion={updateVersion}
					currentVersion={VERSION}
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setUpdateVersion(null)}
					onInstall={() => {
						try {
							clipboard.writeSync(UPDATE_COMMAND);
							showToast('Command copied to clipboard', 'success');
						} catch {}
						setUpdateVersion(null);
					}}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'switch-agent' && (
				<AgentSwitcher
					currentAgent={selectedAgent}
					primaryAgents={agentCatalog.primary}
					definitions={agentCatalog.definitions}
					termWidth={termWidth}
					termHeight={termHeight}
					onAgentSelected={(agent) => {
						setSelectedAgent(agent);
						setDialogStep(null);
						showToast(`Switched to ${titlecase(agent)} agent`, 'info');
					}}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'thinking-effort' && (
				<ThinkingEffortDialog
					provider={provider}
					currentEffort={thinkingEffort}
					termWidth={termWidth}
					termHeight={termHeight}
					onEffortSelected={(effort) => {
						setThinkingEffort(effort);
						setDialogStep(null);
						showToast(effort === 'none' ? 'Thinking: off' : `Thinking: ${effort}`, 'info');
					}}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'toggle-mcp' && (
				<McpManageDialog
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'debug' && (
				<DebugDialog
					termWidth={termWidth}
					termHeight={termHeight}
					selectedModel={selectedModel}
					provider={provider}
					selectedAgent={selectedAgent}
					thinkingEffort={thinkingEffort}
					sessionStore={sessionStore.current}
					mcpCount={mcpCount}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'session-stats' && (
				<SessionStatsDialog
					termWidth={termWidth}
					termHeight={termHeight}
					selectedModel={selectedModel}
					provider={provider}
					selectedAgent={selectedAgent}
					thinkingEffort={thinkingEffort}
					mcpCount={mcpCount}
					customProviderCount={customProviderCount}
					turnCount={turnCount}
					messagesLength={messages.length}
					toolCallCount={toolCallCount}
					elapsedMs={elapsedMs}
					avgTurnMs={avgTurnMs}
					tokPerSec={tokPerSec}
					contextTokens={contextBreakdown?.usedTokens ?? tokenUsage.input}
					contextReserveTokens={contextBreakdown?.reserveTokens ?? null}
					sessionTokens={sessionTokens}
					costSoFar={sessionState.activeState.costSoFar}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'context-usage' && (
				<ContextUsageDialog
					breakdown={contextBreakdown}
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'usage' && (
				<UsageDialog
					termWidth={termWidth}
					termHeight={termHeight}
					activeProvider={provider}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'memory' && (
				<MemoryDialog
					cwd={sessionId.current ? sessionStore.current.get(sessionId.current)?.directory : undefined}
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'plugins' && (
				<PluginsDialog
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					onChanged={() => {
						setPluginRevision((value) => value + 1);
						runtimeRegistry.mark(['plugins']);
					}}
					registerHandler={(fn) => { dialogKeyHandler.current = fn; }}
				/>
			)}
			{dialogStep?.type === 'settings' && (
				<SettingsDialog
					defaultTab={dialogStep.defaultTab}
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn: any) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{dialogStep?.type === 'skills' && (
				<SkillsDialog
					defaultTab={dialogStep.defaultTab}
					termWidth={termWidth}
					termHeight={termHeight}
					onClose={() => setDialogStep(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{msgControls && sessionId.current && (
				<MessageControls
					message={msgControls}
					sessionId={sessionId.current}
					messages={messages}
					termWidth={termWidth}
					termHeight={termHeight}
					revertPoint={revertPoint}
					onRevert={(msgId) => {
						runRevert(messages, msgId);
						setMsgControls(null);
					}}
					onRedo={() => {
						runRedo();
						setMsgControls(null);
					}}
					onFork={(msgId) => {
						const forked = sessionStore.current.fork(sessionId.current!);
						if (forked) {
							const msgIdx = messages.findIndex((m) => m.id === msgId);
							if (msgIdx >= 0) {
								forked.messages = forked.messages.slice(0, msgIdx + 1);
								forked.title = `${forked.title.split(' (fork)')[0]} (fork)`;
								sessionStore.current.save(forked);
							}
							const data = sessionStore.current.get(forked.id);
							if (data) {
								const { messages: loadedMsgs } = sdkMessagesToChatMessages(data);
								const restoredContext = restoreLatestContextSnapshot(data.messages);
								sessionState.switchSession(data.id);
								sessionState.set(data.id, { messages: loadedMsgs, contextUsage: restoredContext, pendingSteering: [], pendingFollowUp: [] });
								sessionId.current = forked.id;
								showToast('Session forked', 'success');
							}
						}
						setMsgControls(null);
					}}
					onClose={() => setMsgControls(null)}
					registerHandler={(fn) => {
						dialogKeyHandler.current = fn;
					}}
				/>
			)}
			{permissionRequest && (
				<PermissionDialog
					key={permissionRequest.id}
					request={permissionRequest}
					termWidth={termWidth}
					termHeight={termHeight}
					onAllow={(id) => {
						resolvePermission(id, { action: 'once' });
					}}
					onAllowAlways={(id) => {
						resolvePermission(id, { action: 'always' });
					}}
					onDeny={(id) => {
						resolvePermission(id, { action: 'deny' });
					}}
					onClose={() => {
						resolvePermission(permissionRequest!.id, { action: 'deny' });
					}}
				/>
			)}
			{askRequest && (
				<AskMenu
					input={askRequest}
					termWidth={termWidth}
					termHeight={termHeight}
					route={route}
					promptTop={promptPosition.top}
					promptLeft={promptPosition.left}
					promptWidth={promptPosition.width}
					onSubmit={settleAsk}
					onCancel={() => settleAsk(undefined)}
					registerHandler={(handler) => {
						dialogKeyHandler.current = handler;
					}}
				/>
			)}
			<ToastContainer />
		</box>
	);
}
