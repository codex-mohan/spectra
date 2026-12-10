import { useState, useMemo, useRef, useEffect, useCallback, type ReactNode } from 'react';
import { c } from '../theme.js';
import { write, readAll, type ApiCredential } from '../../services/auth-store.js';
import { isCredentialConnected } from '../../services/provider-connection.js';
import { listProviders } from '@mohanscodex/spectra-ai';
import { loadConfig } from '../../services/config.js';
import { PROVIDER_META, resolveMetaKey, getApiKeyDesc } from '../utils/provider-meta.js';
import { loginKimiCode, loginCodex, type AuthInfo } from '../../services/provider-auth.js';
import type { ProviderAuthCallbacks } from '../../services/provider-auth.js';
import { loginGitHubCopilot } from '../../services/github-copilot-auth.js';
import { loginXai } from '../../services/xai-auth.js';
import { loginDigitalOcean } from '../../services/digitalocean-auth.js';
import { loginSnowflakeCortex } from '../../services/snowflake-cortex-auth.js';
import { openBrowser } from '../../utils/platform.js';
import { resolveModelsForProvider } from '../../services/model-service.js';
import {
	previousProviderStep,
	providerFlowTitle,
	type ProviderConnectStep,
} from './provider-connect-state.js';

interface KeyEvent {
	name: string;
	ctrl?: boolean;
	meta?: boolean;
}

type KeyHandler = (key: KeyEvent) => void;

interface ScrollChild {
	id?: string;
	y: number;
}

interface ScrollBoxHandle {
	y?: number;
	height?: number;
	scrollChildIntoView?: (id: string) => void;
	scrollBy?: (offset: number) => void;
	getChildren?: () => ScrollChild[];
}

// ── Shared select list ──

function SelectDialog(props: {
	items: { id: string; name: string; desc: string; cat?: string }[];
	placeholder: string;
	onSelect: (id: string, name: string) => void;
	onCancel: () => void;
	termWidth: number;
	termHeight: number;
	registerHandler: (fn: KeyHandler | null) => void;
}) {
	const { items, placeholder, onSelect, onCancel, termWidth, termHeight, registerHandler } = props;
	const [filter, setFilter] = useState('');
	const [sel, setSel] = useState(0);
	const scrollRef = useRef<ScrollBoxHandle | null>(null);

	const filtered = useMemo(() => {
		const q = filter.toLowerCase();
		if (!q) return items;
		return items.filter((i) => i.name.toLowerCase().includes(q) || i.id.includes(q) || i.desc.includes(q));
	}, [filter, items]);

	// Size to the result set, then clamp to the terminal. A two-item model list
	// should not open as a twenty-row empty panel.
	const mw = Math.min(66, termWidth - 4);
	const ml = Math.max(0, Math.floor((termWidth - mw) / 2));
	const mh = Math.min(termHeight - 4, Math.max(13, filtered.length + 8));
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));
	const listH = Math.max(3, mh - 8);

	useEffect(() => {
		if (!scrollRef.current || !filtered[sel]) return;
		const el = scrollRef.current;
		if (typeof el.scrollChildIntoView === 'function') {
			el.scrollChildIntoView(filtered[sel].id);
		} else {
			const child = el.getChildren?.()?.find?.((ch) => ch.id === filtered[sel].id);
			if (child) {
				const y = child.y - (el.y || 0);
				if (y >= (el.height || listH)) el.scrollBy?.(y - (el.height || listH) + 1);
				if (y < 0) el.scrollBy?.(y);
			}
		}
	}, [sel, filtered, listH]);

	useEffect(() => {
		registerHandler((key) => {
			if (key.name === 'escape') {
				if (filter) {
					setFilter('');
					setSel(0);
					return;
				}
				onCancel();
				return;
			}
			if (key.name === 'return' || key.name === 'enter') {
				if (filtered.length > 0) {
					onSelect(filtered[sel].id, filtered[sel].name);
					return;
				}
				return;
			}
			if (key.name === 'up') {
				setSel((p) => (p > 0 ? p - 1 : filtered.length - 1));
				return;
			}
			if (key.name === 'down') {
				setSel((p) => (p < filtered.length - 1 ? p + 1 : 0));
				return;
			}
		});
		return () => registerHandler(null);
	}, [filter, filtered, sel, onSelect, onCancel, registerHandler]);

	// Build rows — items are pre-sorted by category so each header appears once.
	const rows: ReactNode[] = [];
	let prevCat = '';
	for (let i = 0; i < filtered.length; i++) {
		const it = filtered[i];
		const cat = it.cat || '';
		if (cat && cat !== prevCat) {
			if (prevCat) rows.push(<box key={`gap-${cat}`} height={1} backgroundColor={c.bgCard} />);
			prevCat = cat;
			rows.push(
				<box key={`cat-${cat}`} height={1} paddingLeft={2} backgroundColor={c.bgCard}>
					<text fg={c.warn} attributes={1}>
						{cat}
					</text>
				</box>,
			);
		}
		rows.push(
			<box
				key={it.id}
				id={it.id}
				height={1}
				paddingX={1}
				backgroundColor={i === sel ? c.bgSelect : c.bgCard}
				flexDirection="row"
				justifyContent="space-between"
				alignItems="center"
			>
				<text fg={i === sel ? c.accent : c.text} overflow="hidden" wrapMode="none" flexGrow={1} paddingLeft={1}>
					{it.name}
				</text>
				<text fg={c.dim} flexShrink={0}>
					{it.desc}
				</text>
			</box>,
		);
	}

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={Math.floor((termWidth - mw) / 2)}
				top={mt}
				width={mw}
				height={mh}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				flexDirection="column"
				overflow="hidden"
			>
				<box
					paddingX={2}
					paddingTop={1}
					flexDirection="row"
					justifyContent="space-between"
					alignItems="center"
					height={2}
					flexShrink={0}
				>
					<box flexDirection="row" gap={1} flexGrow={1} height={1}>
						<text fg={c.accent}>{'>'}</text>
						<box flexGrow={1} height={1}>
							<input
								key="provider-search"
								placeholder={placeholder}
								value={filter}
								focused={true}
								textColor={c.text}
								placeholderColor={c.dim}
								cursorColor={c.accent}
								cursorStyle={{ style: 'line', blinking: true }}
								selectionBg={c.bgSelect}
								selectionFg={c.text}
								keyBindings={[{ name: 'a', ctrl: true, action: 'select-all' }]}
								onInput={(next: string) => {
									setFilter(next);
									setSel(0);
								}}
							/>
						</box>
					</box>
					<box flexDirection="row" height={1}>
						<text fg={c.dim}>esc</text>
					</box>
				</box>
				<box height={1} paddingX={2} flexShrink={0}>
					<text fg={c.border}>{'─'.repeat(Math.max(0, mw - 6))}</text>
				</box>
				<scrollbox
					ref={(r: ScrollBoxHandle | null) => {
						scrollRef.current = r;
					}}
					paddingX={1}
					maxHeight={listH}
					scrollY={true}
					scrollbarOptions={{ visible: false }}
				>
					<box flexDirection="column">
						{rows.length === 0 ? (
							<box height={1} paddingX={1} backgroundColor={c.bgCard}>
								<text fg={c.dim}>No matches</text>
							</box>
						) : (
							rows
						)}
					</box>
				</scrollbox>
				<box height={2} paddingX={2} paddingTop={1} flexDirection="row" justifyContent="center" flexShrink={0}>
					<text fg={c.dim}>
						{'\u2191\u2193'} navigate · {'\u23CE'} select · esc close
					</text>
				</box>
				<box height={1} flexShrink={0} />
			</box>
		</box>
	);
}

const OPTIONAL_AUTH_PROVIDER_IDS: Record<string, string> = {
	ollama: 'ollama-local',
	'lm-studio': 'lm-studio-local',
	'llama-cpp': 'llama-cpp-local',
	vllm: 'vllm-local',
	sglang: 'sglang-local',
};

type OAuthLoginType = 'kimi' | 'codex' | 'github-copilot' | 'xai' | 'digitalocean' | 'snowflake';

const OAUTH_PROVIDER_IDS: Record<string, OAuthLoginType> = {
	'kimi-code': 'kimi',
	'kimi-coding-plan': 'kimi',
	'openai-codex': 'codex',
	'github-copilot': 'github-copilot',
	xai: 'xai',
	digitalocean: 'digitalocean',
	'snowflake-cortex': 'snowflake',
};

// ── API key input ──

function ApiKeyDialog(props: {
	providerName: string;
	providerId: string;
	onSubmit: (key: string) => void;
	onCancel: () => void;
	termWidth: number;
	termHeight: number;
	registerHandler: (fn: KeyHandler | null) => void;
	allowEmpty?: boolean;
	defaultKey?: string;
	header?: string;
}) {
	const { providerName, providerId, onSubmit, onCancel, termWidth, termHeight, registerHandler, allowEmpty, defaultKey, header } = props;
	const mw = Math.min(66, termWidth - 4);
	const ml = Math.max(0, Math.floor((termWidth - mw) / 2));
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(false);
	const [err, setErr] = useState('');
	const keyDoneRef = useRef(false);
	const statusRows = (done ? 1 : 0) + (busy && !done ? 1 : 0) + (err ? 1 : 0);
	const mh = Math.min(termHeight - 4, 11 + statusRows * 2);
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));

	useEffect(() => {
		registerHandler((key) => {
			if (key.name === 'escape' && !keyDoneRef.current) {
				onCancel();
				return;
			}
		});
		return () => registerHandler(null);
	}, [onCancel, registerHandler]);

	const handleSubmit = (value: string) => {
		const val = String(value).trim();
		const savedKey = val || (allowEmpty ? defaultKey || `${providerId}-local` : '');
		if (!savedKey || keyDoneRef.current) return;
		keyDoneRef.current = true;
		setBusy(true);
		try {
			write(providerId, { type: 'api', key: savedKey } as ApiCredential);
			setDone(true);
			setTimeout(() => onSubmit(savedKey), 400);
		} catch (e) {
			setErr(String(e));
			setBusy(false);
			keyDoneRef.current = false;
		}
	};

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={ml}
				top={mt}
				width={mw}
				height={mh}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				padding={2}
				flexDirection="column"
				gap={1}
				overflow="hidden"
			>
				<text fg={c.accent} attributes={1}>
					{header ? `${header} · ` : ''}{providerName} API Key
				</text>
				<text fg={c.dim}>{allowEmpty ? `${getApiKeyDesc(providerId, providerName)} — leave empty for local no-auth mode` : getApiKeyDesc(providerId, providerName)}</text>
				<box flexDirection="row" alignItems="center" gap={1}>
					<text fg={c.accent}>›</text>
					<box flexGrow={1}>
						<input
							key="apikey-input"
							placeholder={defaultKey || 'sk-...'}
							onSubmit={(v) => handleSubmit(String(v))}
							focused={true}
							textColor={c.text}
							focusedBackgroundColor={c.bgSelect}
							placeholderColor={c.dim}
							cursorColor={c.accent}
							cursorStyle={{ style: 'line', blinking: true }}
							selectionBg={c.bgSelect}
							selectionFg={c.text}
						/>
					</box>
				</box>
				{done && <text fg={c.success}>✓ Saved</text>}
				{busy && !done && <text fg={c.dim}>Saving...</text>}
				{err && <text fg={c.error}>{err}</text>}
			</box>
		</box>
	);
}

function OAuthLoginDialog(props: {
	providerName: string;
	providerId: string;
	loginType: OAuthLoginType;
	account?: string;
	onSuccess: () => void;
	onCancel: () => void;
	termWidth: number;
	termHeight: number;
	registerHandler: (fn: KeyHandler | null) => void;
	header?: string;
}) {
	const { providerName, providerId, loginType, account, onSuccess, onCancel, termWidth, termHeight, registerHandler, header } = props;
	const mw = Math.min(74, termWidth - 4);
	const mh = Math.min(termHeight - 4, 18);
	const ml = Math.floor((termWidth - mw) / 2);
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));
	const [authInfo, setAuthInfo] = useState<AuthInfo | null>(null);
	const [status, setStatus] = useState('Starting login...');
	const [err, setErr] = useState('');
	const startedRef = useRef(false);
	const [browserError, setBrowserError] = useState('');
	const abortControllerRef = useRef<AbortController | null>(null);
	const cancelRequestedRef = useRef(false);

	const launchBrowser = useCallback(() => {
		if (!authInfo) return;
		setBrowserError('');
		void openBrowser(authInfo.url).catch((error: unknown) => {
			setBrowserError(`Could not open browser: ${error instanceof Error ? error.message : String(error)}`);
		});
	}, [authInfo]);

	const cancelLogin = useCallback(() => {
		if (!abortControllerRef.current) {
			onCancel();
			return;
		}
		cancelRequestedRef.current = true;
		setStatus('Cancelling login...');
		abortControllerRef.current.abort();
	}, [onCancel]);

	useEffect(() => {
		registerHandler((key) => {
			if (key.name === 'escape') cancelLogin();
			if (key.name === 'o') launchBrowser();
		});
		// The app re-renders while auth is in flight and hands over a fresh
		// `registerHandler` identity each time. Cancelling the login here killed
		// it mid-flight and the rejection was swallowed, leaving the dialog
		// stuck on "Starting login..." — re-registering must not cancel.
		return () => registerHandler(null);
	}, [cancelLogin, launchBrowser, registerHandler]);

	useEffect(() => () => abortControllerRef.current?.abort(), []);

	useEffect(() => {
		if (startedRef.current) return;
		const abortController = new AbortController();
		abortControllerRef.current = abortController;
		startedRef.current = true;
		const callbacks: ProviderAuthCallbacks = {
			onAuth: setAuthInfo,
			onProgress: setStatus,
			signal: abortController.signal,
		};
		const loginFn = loginType === 'github-copilot'
			? () => loginGitHubCopilot(callbacks)
			: loginType === 'xai'
			? () => loginXai(callbacks)
			: loginType === 'digitalocean'
			? () => loginDigitalOcean(callbacks)
			: loginType === 'snowflake'
			? () => loginSnowflakeCortex(callbacks, account!)
			: loginType === 'codex'
			? () => loginCodex(callbacks)
			: () => loginKimiCode(callbacks);
		loginFn().then((credential) => {
			write(providerId, credential);
			setStatus('Saved');
			setTimeout(onSuccess, 400);
		}).catch((error: unknown) => {
			// Only a user cancel may stay silent — it closes the dialog through
			// cancelRequestedRef. Everything else must be visible instead of
			// leaving the dialog parked on "Starting login...".
			if (!cancelRequestedRef.current) setErr(error instanceof Error ? error.message : String(error));
		}).finally(() => {
			if (abortControllerRef.current === abortController) abortControllerRef.current = null;
			if (cancelRequestedRef.current) onCancel();
		});
	}, [onSuccess, providerId, loginType, account]);

	useEffect(() => {
		if (authInfo) launchBrowser();
	}, [authInfo, launchBrowser]);

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={ml}
				top={mt}
				width={mw}
				height={mh}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				padding={2}
				flexDirection="column"
				gap={1}
				overflow="hidden"
			>
				<text fg={c.accent} attributes={1}>{header ? `${header} · ` : ''}{providerName} OAuth</text>
				{authInfo ? (
					<>
						<text fg={c.text}>{authInfo.instructions ?? 'Open this authorization URL:'}</text>
						<box height={3}>
							<scrollbox scrollY={true} scrollbarOptions={{ visible: false }}>
								<text fg={c.accent} wrapMode="word"><a href={authInfo.url}>{authInfo.url}</a></text>
							</scrollbox>
						</box>
					</>
				) : (
					<text fg={c.dim}>Requesting authorization URL...</text>
				)}
				<text fg={err || browserError ? c.error : c.dim}>{err || browserError || status}</text>
				<text fg={c.dim}>o open browser · click URL where supported · esc cancel login</text>
			</box>
		</box>
	);
}
// ── Snowflake account input ──

function SnowflakeAccountDialog(props: {
	providerName: string;
	onSubmit: (account: string) => void;
	onCancel: () => void;
	termWidth: number;
	termHeight: number;
	registerHandler: (fn: KeyHandler | null) => void;
	header?: string;
}) {
	const { providerName, onSubmit, onCancel, termWidth, termHeight, registerHandler, header } = props;
	const mw = Math.min(66, termWidth - 4);
	const ml = Math.max(0, Math.floor((termWidth - mw) / 2));
	const mh = Math.min(termHeight - 4, 13);
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));

	useEffect(() => {
		registerHandler((key) => {
			if (key.name === 'escape') onCancel();
		});
		return () => registerHandler(null);
	}, [onCancel, registerHandler]);

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={ml}
				top={mt}
				width={mw}
				height={mh}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				padding={2}
				flexDirection="column"
				gap={1}
				overflow="hidden"
			>
				<text fg={c.accent} attributes={1}>
					{header ? `${header} · ` : ''}{providerName} — Snowflake Account
				</text>
				<text fg={c.dim}>Enter your Snowflake account identifier (e.g. xy12345.us-east-1)</text>
				<box flexDirection="row" alignItems="center" gap={1}>
					<text fg={c.accent}>›</text>
					<box flexGrow={1}>
						<input
							key="snowflake-account-input"
							placeholder="xy12345.us-east-1"
							onSubmit={(v) => {
								const val = String(v).trim();
								if (val) onSubmit(val);
							}}
							focused={true}
							textColor={c.text}
							focusedBackgroundColor={c.bgSelect}
							placeholderColor={c.dim}
							cursorColor={c.accent}
							cursorStyle={{ style: 'line', blinking: true }}
							selectionBg={c.bgSelect}
							selectionFg={c.text}
						/>
					</box>
				</box>
				<text fg={c.dim}>enter confirm · esc cancel</text>
			</box>
		</box>
	);
}

// ── Manual model ID input ──

function ModelInputDialog(props: {
	providerName: string;
	onSubmit: (modelId: string) => void;
	onCancel: () => void;
	termWidth: number;
	termHeight: number;
	registerHandler: (fn: KeyHandler | null) => void;
	header?: string;
}) {
	const { providerName, onSubmit, onCancel, termWidth, termHeight, registerHandler, header } = props;
	const mw = Math.min(66, termWidth - 4);
	const ml = Math.max(0, Math.floor((termWidth - mw) / 2));
	const mh = Math.min(termHeight - 4, 13);
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));

	useEffect(() => {
		registerHandler((key) => {
			if (key.name === 'escape') {
				onCancel();
			}
		});
		return () => registerHandler(null);
	}, [onCancel, registerHandler]);

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={ml}
				top={mt}
				width={mw}
				height={mh}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				padding={2}
				flexDirection="column"
				gap={1}
				overflow="hidden"
			>
				<text fg={c.accent} attributes={1}>
					{header ? `${header} · ` : ''}{providerName} — Enter Model ID
				</text>
				<text fg={c.dim}>Type the exact model ID and press Enter</text>
				<box flexDirection="row" alignItems="center" gap={1}>
					<text fg={c.accent}>›</text>
					<box flexGrow={1}>
						<input
							key="model-id-input"
							placeholder="e.g. claude-sonnet-4-5"
							onSubmit={(v) => {
								const val = String(v).trim();
								if (val) onSubmit(val);
							}}
							focused={true}
							textColor={c.text}
							focusedBackgroundColor={c.bgSelect}
							placeholderColor={c.dim}
							cursorColor={c.accent}
							cursorStyle={{ style: 'line', blinking: true }}
							selectionBg={c.bgSelect}
							selectionFg={c.text}
						/>
					</box>
				</box>
				<text fg={c.dim}>enter confirm · esc cancel</text>
			</box>
		</box>
	);
}

// ── Root ──

export interface ProviderConnectFlowProps {
	termWidth: number;
	termHeight: number;
	onModelSelected: (modelId: string, providerId: string) => void;
	onClose: () => void;
	keyHandlerRef: { current: KeyHandler | null };
	/** Escape at the provider list returns to the onboarding welcome step. */
	onBack?: () => void;
	/** Show Setup n/5 titles while onboarding owns the flow. */
	onboarding?: boolean;
}

export function ProviderConnectFlow(props: ProviderConnectFlowProps) {
	const { termWidth, termHeight, onModelSelected, onClose, keyHandlerRef, onBack, onboarding } = props;
	const [step, setStep] = useState<ProviderConnectStep>({ phase: 'provider-list' });
	const [models, setModels] = useState<{ id: string; name: string }[] | null>(null);

	const registerHandler = useCallback(
		(fn: KeyHandler | null) => {
			keyHandlerRef.current = fn;
		},
		[keyHandlerRef],
	);

	const goBack = useCallback(() => {
		const previous = previousProviderStep(step);
		if (previous) setStep(previous);
		else if (onBack) onBack();
		else onClose();
	}, [step, onBack, onClose]);

	if (step.phase === 'provider-list') {
		const cfg = loadConfig();
		const customProviders = cfg.providers || {};
		const allCreds = readAll();

		const isConnected = (id: string) => isCredentialConnected(allCreds[id]);

		// Build the builtin list from the registry, resolving each registry ID to
		// a canonical metadata key. Deduplicate so that `openai-completions` and
		// `openai-responses` both fold into a single "OpenAI" row.
		const seenMetaKeys = new Set<string>();
		const builtinItems = listProviders()
			.reduce<{ id: string; name: string; desc: string; cat: string }[]>((acc, registryId) => {
				const metaKey = resolveMetaKey(registryId);
				const meta = PROVIDER_META[metaKey];
				if (!meta || seenMetaKeys.has(metaKey)) return acc;
				seenMetaKeys.add(metaKey);
				// Use the canonical metaKey as the provider ID for API-key storage and
				// model lookup; openai-completions and openai-responses both map to "openai".
				acc.push({
					id: metaKey,
					name: meta.name,
					desc: isConnected(metaKey) ? 'connected · select to update' : meta.desc,
					cat: meta.popular ? 'Popular' : 'Providers',
				});
				return acc;
			}, [])
			// Sort so all Popular entries come first — prevents multiple section headers.
			.sort((a, b) => {
				if (a.cat === b.cat) return 0;
				return a.cat === 'Popular' ? -1 : 1;
			});

		const customItems = Object.entries(customProviders).map(([id, pcfg]) => ({
			id,
			name: pcfg.name || id,
			desc: isCredentialConnected(allCreds[id], pcfg) ? 'connected · select to update' : (pcfg.baseUrl ?? ''),
			cat: 'Custom',
		}));

		const items = [...builtinItems, ...customItems];
		return (
			<SelectDialog
				items={items}
				placeholder={onboarding ? `${providerFlowTitle(step)} · Search providers...` : 'Search providers...'}
				termWidth={termWidth}
				termHeight={termHeight}
				onSelect={(id, name) => {
					const oauthKind = OAUTH_PROVIDER_IDS[id];
					if (oauthKind === 'snowflake') {
						setStep({ phase: 'snowflake-account', id, name });
					} else if (oauthKind) {
						setStep({ phase: 'oauth-login', id, name });
					} else {
						setStep({ phase: 'api-key', id, name });
					}
				}}
				onCancel={goBack}
				registerHandler={registerHandler}
			/>
		);
	}

	if (step.phase === 'snowflake-account') {
		return (
			<SnowflakeAccountDialog
				header={onboarding ? providerFlowTitle(step) : undefined}
				providerName={step.name}
				termWidth={termWidth}
				termHeight={termHeight}
				onSubmit={(account) => setStep({ phase: 'oauth-login', id: step.id, name: step.name, account })}
				onCancel={goBack}
				registerHandler={registerHandler}
			/>
		);
	}

	if (step.phase === 'oauth-login') {
		return (
			<OAuthLoginDialog
				header={onboarding ? providerFlowTitle(step) : undefined}
				providerName={step.name}
				providerId={step.id}
				loginType={OAUTH_PROVIDER_IDS[step.id]!}
				account={step.account}
				termWidth={termWidth}
				termHeight={termHeight}
				onSuccess={() => {
					resolveModelsForProvider(step.id).then((m) => {
						setModels(m);
						setStep({ phase: 'model-select', id: step.id, name: step.name });
					}).catch(() => {
						setStep({ phase: 'model-select', id: step.id, name: step.name });
					});
				}}
				onCancel={goBack}
				registerHandler={registerHandler}
			/>
		);
	}

	if (step.phase === 'api-key') {
		const cfg = loadConfig();
		const customCfg = cfg.providers?.[step.id];
		if (customCfg?.apiKey) {
			resolveModelsForProvider(step.id).then((m) => {
				if (m.length > 0) {
					setModels(m);
					setStep({ phase: 'model-select', id: step.id, name: step.name });
				} else if (customCfg.models) {
					const customModels = Object.entries(customCfg.models).map(([id, meta]) => ({
						id,
						name: meta.name || id,
					}));
					setModels(customModels);
					setStep({ phase: 'model-select', id: step.id, name: step.name });
				} else {
					setStep({ phase: 'model-select', id: step.id, name: step.name });
				}
			}).catch(() => {
				setStep({ phase: 'model-select', id: step.id, name: step.name });
			});
			return null;
		}
		if (models === null) {
			resolveModelsForProvider(step.id).then((m) => setModels(m)).catch(() => {});
		}
		const optionalDefaultKey = OPTIONAL_AUTH_PROVIDER_IDS[step.id];
		return (
			<ApiKeyDialog
				header={onboarding ? providerFlowTitle(step) : undefined}
				providerName={step.name}
				providerId={step.id}
				termWidth={termWidth}
				termHeight={termHeight}
				onSubmit={() => setStep({ phase: 'model-select', id: step.id, name: step.name })}
				onCancel={goBack}
				registerHandler={registerHandler}
				allowEmpty={optionalDefaultKey !== undefined}
				defaultKey={optionalDefaultKey}
			/>
		);
	}

	if (step.phase === 'model-select') {
		const cfg = loadConfig();
		const customCfg = cfg.providers?.[step.id];
		const metaKey = resolveMetaKey(step.id);
		const providerMeta = PROVIDER_META[metaKey];
		const isOauthProvider = OAUTH_PROVIDER_IDS[step.id] !== undefined;

		let items: { id: string; name: string; desc: string; cat: string }[];
		if (models && models.length > 0) {
			// Models fetched live from the registry (API or local DB).
			items = models.map((m) => ({ id: m.id, name: m.name, desc: '', cat: 'Models' }));
		} else if (customCfg?.models) {
			// Models defined in the user's custom provider config.
			items = Object.entries(customCfg.models).map(([id, meta]) => ({
				id,
				name: meta.name || id,
				desc: '',
				cat: 'Models',
			}));
		} else if (providerMeta?.defaultModels && providerMeta.defaultModels.length > 0) {
			// Curated fallback list from provider-meta (e.g. opencode-zen).
			items = providerMeta.defaultModels.map((m) => ({ id: m.id, name: m.name, desc: '', cat: 'Models' }));
		} else if (isOauthProvider) {
			return (
				<SelectDialog
					items={[]}
					placeholder={`${step.name} models are unavailable`}
					termWidth={termWidth}
					termHeight={termHeight}
					onSelect={() => {}}
					onCancel={goBack}
					registerHandler={registerHandler}
				/>
			);
		} else {
			return (
				<ModelInputDialog
					header={onboarding ? providerFlowTitle(step) : undefined}
					providerName={step.name}
					termWidth={termWidth}
					termHeight={termHeight}
					onSubmit={(modelId) => {
						onModelSelected(modelId, step.id);
						onClose();
					}}
					onCancel={goBack}
					registerHandler={registerHandler}
				/>
			);
		}

		const manualEntry = isOauthProvider ? [] : [{ id: '__manual__', name: 'Enter model ID manually…', desc: '', cat: '' }];

		return (
			<SelectDialog
				items={[...items, ...manualEntry]}
				placeholder={onboarding ? `${providerFlowTitle(step)} · Search models...` : 'Search models...'}
				termWidth={termWidth}
				termHeight={termHeight}
				onSelect={(id) => {
					if (id === '__manual__') {
						setStep({ phase: 'model-input', id: step.id, name: step.name });
					} else {
						onModelSelected(id, step.id);
						onClose();
					}
				}}
				onCancel={goBack}
				registerHandler={registerHandler}
			/>
		);
	}

	if (step.phase === 'model-input') {
		return (
			<ModelInputDialog
				header={onboarding ? providerFlowTitle(step) : undefined}
				providerName={step.name}
				termWidth={termWidth}
				termHeight={termHeight}
				onSubmit={(modelId) => {
					onModelSelected(modelId, step.id);
					onClose();
				}}
				onCancel={() => setStep({ phase: 'model-select', id: step.id, name: step.name })}
				registerHandler={registerHandler}
			/>
		);
	}

	return null;
}
