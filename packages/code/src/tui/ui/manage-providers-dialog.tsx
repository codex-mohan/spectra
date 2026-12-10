import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { c } from '../theme.js';
import type { CustomProviderConfig } from '../../services/config.js';
import { getGlobalConfigDir } from '../../utils/paths.js';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { registerCustomProvider, normalizeOpenAIBaseUrl } from '../../services/custom-providers.js';
import { listProviders, unregisterProvider } from '@mohanscodex/spectra-ai';
import { getCenteredWindow } from '../utils/selection-window.js';
import { truncateMenuText } from '../utils/menu-text.js';
import {
	buildProviderConfig,
	emptyProviderForm,
	filterProviders,
	maskedApiKey,
	normalizeProviderId,
	providerFormFromConfig,
	resolveProvidersLayout,
	statusLabel,
	validateProviderForm,
	CHROME_ROWS,
	type ProviderFormErrors,
	type ProviderFormValues,
} from './manage-providers-state.js';

type DialogMode = 'list' | 'add' | 'edit' | 'delete';
type FocusId = 'id' | 'name' | 'baseUrl' | 'apiKey' | 'add-model' | 'enabled' | `model:${number}`;

interface DialogKey {
	name: string;
	ctrl?: boolean;
	meta?: boolean;
	shift?: boolean;
}

function asDialogKey(value: unknown): DialogKey | null {
	if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string') return null;
	return {
		name: value.name,
		ctrl: 'ctrl' in value && typeof value.ctrl === 'boolean' ? value.ctrl : undefined,
		shift: 'shift' in value && typeof value.shift === 'boolean' ? value.shift : undefined,
	};
}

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

const MODEL_FIELD = /^model:(\d+)$/;

function persistProviders(providers: Record<string, CustomProviderConfig>): void {
	const configDir = getGlobalConfigDir();
	const configPath = join(configDir, 'spectra.json');
	let cfg: Record<string, unknown> = {};
	if (existsSync(configPath)) {
		const raw = readFileSync(configPath, 'utf-8');
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected an object');
			cfg = parsed as Record<string, unknown>;
		} catch {
			throw new Error('spectra.json is not valid JSON — fix it before saving providers');
		}
	}
	cfg.providers = providers;
	if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
	writeFileSync(configPath, JSON.stringify(cfg, null, 2));
}

function focusOrder(mode: DialogMode, modelCount: number): FocusId[] {
	const order: FocusId[] = [];
	if (mode === 'add') order.push('id');
	order.push('name', 'baseUrl', 'apiKey');
	for (let index = 0; index < modelCount; index++) order.push(`model:${index}`);
	order.push('add-model', 'enabled');
	return order;
}

function FieldGutter({ active }: { active: boolean }) {
	return <box width={1} flexShrink={0} backgroundColor={active ? c.accent : undefined} />;
}

export function ManageProvidersDialog(props: {
	termWidth: number;
	termHeight: number;
	providers: Record<string, CustomProviderConfig>;
	onProvidersChange: (updated: Record<string, CustomProviderConfig>) => void;
	onClose: () => void;
	registerHandler: (fn: ((key: unknown) => void) | null) => void;
}) {
	const { termWidth, termHeight, providers, onProvidersChange, onClose, registerHandler } = props;
	const [mode, setMode] = useState<DialogMode>('list');
	const [listSel, setListSel] = useState(0);
	const [query, setQuery] = useState('');
	const [filtering, setFiltering] = useState(false);
	const [form, setForm] = useState<ProviderFormValues>(emptyProviderForm);
	const [initialForm, setInitialForm] = useState<ProviderFormValues>(emptyProviderForm);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [deleteId, setDeleteId] = useState<string | null>(null);
	const [activeField, setActiveField] = useState<FocusId>('id');
	const [touched, setTouched] = useState<Record<string, boolean>>({});
	const [showValidation, setShowValidation] = useState(false);
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	const [revealKey, setRevealKey] = useState(false);
	const [status, setStatus] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(null);
	const statusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const scrollRef = useRef<ScrollBoxHandle | null>(null);

	const layout = resolveProvidersLayout(termWidth, termHeight);
	const modalWidth = Math.max(
		20,
		Math.min(layout === 'split' && mode === 'list' ? 104 : mode === 'delete' ? 74 : 88, termWidth - 4),
	);
	const contentWidth = Math.max(12, modalWidth - 6);
	const ml = Math.max(0, Math.floor((termWidth - modalWidth) / 2));

	const entries = useMemo(() => filterProviders(Object.entries(providers), query), [providers, query]);
	const totalProviders = Object.keys(providers).length;
	const builtinIds = useMemo(() => listProviders().filter((id) => !(id in providers)), [providers]);

	const errors: ProviderFormErrors = useMemo(
		() =>
			validateProviderForm(form, {
				existingIds: Object.keys(providers),
				reservedIds: builtinIds,
				editingId: editingId ?? undefined,
			}),
		[form, providers, builtinIds, editingId],
	);
	const issueCount = (errors.id ? 1 : 0) + (errors.baseUrl ? 1 : 0) + Object.keys(errors.modelRows ?? {}).length;

	const isDirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(initialForm), [form, initialForm]);
	const selectedEntry = entries[Math.min(listSel, Math.max(0, entries.length - 1))];
	const deleting = deleteId ? providers[deleteId] : undefined;

	useEffect(() => {
		if (listSel >= entries.length && entries.length > 0) setListSel(entries.length - 1);
	}, [entries.length, listSel]);

	useEffect(() => () => {
		clearTimeout(statusTimer.current);
	}, []);

	useEffect(() => {
		if (mode !== 'add' && mode !== 'edit') return;
		const target = scrollRef.current;
		if (!target) return;
		const id = `provider-field-${activeField.replace(':', '-')}`;
		if (typeof target.scrollChildIntoView === 'function') target.scrollChildIntoView(id);
	}, [activeField, mode]);

	const showStatus = useCallback((tone: 'success' | 'error' | 'info', text: string) => {
		clearTimeout(statusTimer.current);
		setStatus({ tone, text });
		statusTimer.current = setTimeout(() => setStatus(null), tone === 'error' ? 5000 : 2200);
	}, []);

	const resetFormState = useCallback(() => {
		const empty = emptyProviderForm();
		setForm(empty);
		setInitialForm(empty);
		setEditingId(null);
		setTouched({});
		setShowValidation(false);
		setConfirmDiscard(false);
		setRevealKey(false);
	}, []);

	const closeForm = useCallback(() => {
		setMode('list');
		resetFormState();
	}, [resetFormState]);

	const startAdd = useCallback(() => {
		const empty = emptyProviderForm();
		setForm(empty);
		setInitialForm(empty);
		setEditingId(null);
		setActiveField('id');
		setTouched({});
		setShowValidation(false);
		setConfirmDiscard(false);
		setRevealKey(false);
		setStatus(null);
		setMode('add');
	}, []);

	const startEdit = useCallback(
		(id: string) => {
			const config = providers[id];
			if (!config) return;
			const next = providerFormFromConfig(id, config);
			setForm(next);
			setInitialForm(next);
			setEditingId(id);
			setActiveField('name');
			setTouched({});
			setShowValidation(false);
			setConfirmDiscard(false);
			setRevealKey(false);
			setStatus(null);
			setMode('edit');
		},
		[providers],
	);

	const startDelete = useCallback((id: string) => {
		setDeleteId(id);
		setStatus(null);
		setMode('delete');
	}, []);

	const save = useCallback(() => {
		const nextErrors = validateProviderForm(form, {
			existingIds: Object.keys(providers),
			reservedIds: builtinIds,
			editingId: editingId ?? undefined,
		});
		setShowValidation(true);
		if (nextErrors.id || nextErrors.baseUrl || nextErrors.models) {
			const firstError: FocusId = nextErrors.id
				? 'id'
				: nextErrors.baseUrl
					? 'baseUrl'
					: `model:${Number(Object.keys(nextErrors.modelRows ?? {})[0] ?? 0)}`;
			setActiveField(firstError);
			showStatus('error', 'Fix the highlighted fields');
			return;
		}
		const id = normalizeProviderId(form.id);
		const config = buildProviderConfig(form, editingId ? providers[editingId] : undefined);
		const updated = { ...providers, [id]: config };
		try {
			persistProviders(updated);
		} catch (error) {
			showStatus('error', error instanceof Error ? error.message : String(error));
			return;
		}
		if (config.enabled === false) unregisterProvider(id);
		else registerCustomProvider(id, config);
		onProvidersChange(updated);
		showStatus('success', `${editingId ? 'Updated' : 'Added'} ${config.name || id}`);
		closeForm();
	}, [form, providers, builtinIds, editingId, onProvidersChange, showStatus, closeForm]);

	const removeProvider = useCallback(() => {
		if (!deleteId) return;
		const updated = { ...providers };
		delete updated[deleteId];
		try {
			persistProviders(updated);
		} catch (error) {
			showStatus('error', error instanceof Error ? error.message : String(error));
			return;
		}
		unregisterProvider(deleteId);
		onProvidersChange(updated);
		showStatus('success', `Removed ${deleteId}`);
		setDeleteId(null);
		setMode('list');
	}, [deleteId, providers, onProvidersChange, showStatus]);

	const toggleProvider = useCallback(
		(id: string) => {
			const current = providers[id];
			if (!current) return;
			const next = { ...current, enabled: current.enabled === false };
			const updated = { ...providers, [id]: next };
			try {
				persistProviders(updated);
			} catch (error) {
				showStatus('error', error instanceof Error ? error.message : String(error));
				return;
			}
			if (next.enabled === false) unregisterProvider(id);
			else if (next.enabled) registerCustomProvider(id, next);
			onProvidersChange(updated);
			showStatus('info', `${next.enabled ? 'Enabled' : 'Disabled'} ${current.name || id}`);
		},
		[providers, onProvidersChange, showStatus],
	);

	const moveFocus = useCallback(
		(delta: number) => {
			const order = focusOrder(mode, form.models.length);
			const index = order.indexOf(activeField);
			const target = order[(index + delta + order.length) % order.length];
			setTouched((current) => ({ ...current, [activeField]: true }));
			setActiveField(target);
			setConfirmDiscard(false);
		},
		[mode, form.models.length, activeField],
	);

	const updateField = useCallback((field: 'id' | 'name' | 'baseUrl' | 'apiKey', value: string) => {
		setForm((current) => ({ ...current, [field]: value }));
	}, []);

	const updateModel = useCallback((index: number, value: string) => {
		setForm((current) => ({
			...current,
			models: current.models.map((model, modelIndex) => (modelIndex === index ? value : model)),
		}));
	}, []);

	const addModel = useCallback(() => {
		setForm((current) => {
			const models = [...current.models, ''];
			setActiveField(`model:${models.length - 1}`);
			return { ...current, models };
		});
	}, []);

	const removeModel = useCallback(
		(index: number) => {
			setForm((current) => {
				const models = current.models.filter((_, modelIndex) => modelIndex !== index);
				if (models.length === 0) setActiveField('add-model');
				else setActiveField(`model:${Math.min(index, models.length - 1)}`);
				return { ...current, models };
			});
			setTouched((current) => {
				const next: Record<string, boolean> = {};
				for (const [key, value] of Object.entries(current)) {
					const match = MODEL_FIELD.exec(key);
					if (!match) {
						next[key] = value;
						continue;
					}
					const touchedIndex = Number(match[1]);
					if (touchedIndex < index) next[key] = value;
					else if (touchedIndex > index) next[`model:${touchedIndex - 1}`] = value;
				}
				return next;
			});
		},
		[],
	);

	useEffect(() => {
		registerHandler((rawKey) => {
			const key = asDialogKey(rawKey);
			if (!key) return;
			if (mode === 'list') {
				if (filtering) {
					if (key.name === 'escape') {
						setFiltering(false);
						setQuery('');
						setListSel(0);
					} else if (key.name === 'return' || key.name === 'enter') {
						setFiltering(false);
					}
					return;
				}
				if (key.ctrl || key.meta) return;
				if (key.name === 'escape') {
					onClose();
					return;
				}
				if (key.name === 'up') {
					setListSel((previous) => (previous > 0 ? previous - 1 : Math.max(0, entries.length - 1)));
					return;
				}
				if (key.name === 'down') {
					setListSel((previous) => (previous < entries.length - 1 ? previous + 1 : 0));
					return;
				}
				if (key.name === 'home') {
					setListSel(0);
					return;
				}
				if (key.name === 'end') {
					setListSel(Math.max(0, entries.length - 1));
					return;
				}
				if (key.name === '/') {
					setFiltering(true);
					return;
				}
				if (key.name === 'a' || key.name === 'n') {
					startAdd();
					return;
				}
				if (key.name === 'return' || key.name === 'enter') {
					if (selectedEntry) startEdit(selectedEntry[0]);
					return;
				}
				if (key.name === 'e') {
					if (selectedEntry) startEdit(selectedEntry[0]);
					return;
				}
				if (key.name === 'd' || key.name === 'delete') {
					if (selectedEntry) startDelete(selectedEntry[0]);
					return;
				}
				if (key.name === 'space') {
					if (selectedEntry) toggleProvider(selectedEntry[0]);
					return;
				}
				return;
			}

			if (mode === 'delete') {
				if (key.name === 'escape' || key.name === 'n') {
					setDeleteId(null);
					setMode('list');
					return;
				}
				if (key.name === 'y' || key.name === 'return' || key.name === 'enter') removeProvider();
				return;
			}

			if (key.ctrl && key.name === 's') {
				save();
				return;
			}
			if (confirmDiscard) {
				if (key.name === 'y') closeForm();
				else if (key.name === 'n' || key.name === 'escape') setConfirmDiscard(false);
				return;
			}
			if (key.name === 'escape') {
				if (isDirty) setConfirmDiscard(true);
				else closeForm();
				return;
			}
			if (key.name === 'tab') {
				moveFocus(key.shift ? -1 : 1);
				return;
			}
			if (key.ctrl && key.name === 'r') {
				setRevealKey((current) => !current);
				return;
			}
			if (key.ctrl && key.name === 'x') {
				const match = MODEL_FIELD.exec(activeField);
				if (match) removeModel(Number(match[1]));
				return;
			}
			if (activeField === 'enabled') {
				if (key.name === 'space') {
					setForm((current) => ({ ...current, enabled: !current.enabled }));
					return;
				}
				if (key.name === 'return' || key.name === 'enter') save();
				return;
			}
			if (activeField === 'add-model' && (key.name === 'return' || key.name === 'enter')) {
				addModel();
			}
		});
		return () => registerHandler(null);
	}, [
		mode,
		filtering,
		entries,
		selectedEntry,
		activeField,
		confirmDiscard,
		isDirty,
		moveFocus,
		save,
		closeForm,
		startAdd,
		startEdit,
		startDelete,
		removeProvider,
		toggleProvider,
		addModel,
		removeModel,
		onClose,
		registerHandler,
	]);

	const fieldHelp = (field: FocusId): string => {
		const idError = touched.id || showValidation ? errors.id : undefined;
		const urlError = touched.baseUrl || showValidation ? errors.baseUrl : undefined;
		if (field === 'id') {
			const normalized = normalizeProviderId(form.id);
			if (idError) return idError;
			return normalized ? `Stored as providers.${normalized}` : 'Lowercase id used in config and provider lookups';
		}
		if (field === 'name') return 'Shown in the model picker; defaults to the provider id';
		if (field === 'baseUrl') {
			if (urlError) return urlError;
			const trimmed = form.baseUrl.trim();
			const normalized = trimmed ? normalizeOpenAIBaseUrl(trimmed) : '';
			return normalized && normalized !== trimmed ? `Requests go to ${normalized}` : 'OpenAI-compatible base URL';
		}
		if (field === 'apiKey') return 'Stored in spectra.json; leave empty to use auth.json credentials';
		if (field === 'add-model') return 'Enter adds a model row · Ctrl+X removes a row';
		if (field === 'enabled') return 'Space toggles · disabled providers are not registered';
		const match = MODEL_FIELD.exec(field);
		const modelIndex = match ? Number(match[1]) : -1;
		const modelError = errors.modelRows?.[modelIndex];
		if (modelError && (touched[field] || showValidation)) return modelError;
		return 'Model ID exposed by the endpoint';
	};

	const activeHelp = fieldHelp(activeField);

	const renderField = (
		field: 'id' | 'name' | 'baseUrl' | 'apiKey',
		label: string,
		placeholder: string,
		options: { secret?: boolean } = {},
	) => {
		const active = activeField === field;
		const value = form[field];
		const fieldError = field === 'id' ? errors.id : field === 'baseUrl' ? errors.baseUrl : undefined;
		const showError = Boolean(fieldError) && Boolean(touched[field] || showValidation);
		const stacked = contentWidth < 56;
		const masked = options.secret && !active && !revealKey;
		const input = (
			<box flexGrow={1} height={1} backgroundColor={active ? c.bgSelect : undefined}>
				{masked ? (
					<text fg={c.subtext}>{maskedApiKey(value)}</text>
				) : (
					<input
						key={`provider-input-${field}`}
						placeholder={placeholder}
						value={value}
						focused={active}
						textColor={c.text}
						focusedTextColor={c.text}
						backgroundColor={active ? c.bgSelect : undefined}
						focusedBackgroundColor={c.bgSelect}
						placeholderColor={c.dim}
						cursorColor={c.accent}
						cursorStyle={{ style: 'line', blinking: true }}
						selectionBg={c.bgSelect}
						selectionFg={c.text}
						keyBindings={[{ name: 'a', ctrl: true, action: 'select-all' }]}
						onInput={(next: string) => updateField(field, next)}
						onSubmit={() => moveFocus(1)}
					/>
				)}
			</box>
		);
		const marker = showError ? <text fg={c.error}>!</text> : <text fg={active ? c.accent : c.dim}>{active ? '›' : ' '}</text>;
		if (stacked) {
			return (
				<box
					key={field}
					id={`provider-field-${field}`}
					height={2}
					flexDirection="column"
					onMouseDown={() => setActiveField(field)}
				>
					<box flexDirection="row" gap={1} height={1}>
						<FieldGutter active={active} />
						<text fg={showError ? c.error : active ? c.accent : c.dim}>{label}</text>
						{marker}
					</box>
					<box flexDirection="row" height={1} paddingLeft={1}>
						{input}
					</box>
				</box>
			);
		}
		return (
			<box
				key={field}
				id={`provider-field-${field}`}
				height={1}
				flexDirection="row"
				alignItems="center"
				gap={1}
				onMouseDown={() => setActiveField(field)}
			>
				<FieldGutter active={active} />
				<text fg={showError ? c.error : active ? c.accent : c.dim} width={16} flexShrink={0}>
					{label}
				</text>
				{marker}
				{input}
			</box>
		);
	};

	const renderModelRow = (modelIndex: number) => {
		const field: FocusId = `model:${modelIndex}`;
		const active = activeField === field;
		const modelError = errors.modelRows?.[modelIndex];
		const showError = Boolean(modelError) && Boolean(touched[field] || showValidation);
		return (
			<box
				key={field}
				id={`provider-field-model-${modelIndex}`}
				height={1}
				flexDirection="row"
				alignItems="center"
				gap={1}
				onMouseDown={() => setActiveField(field)}
			>
				<FieldGutter active={active} />
				<text fg={showError ? c.error : active ? c.accent : c.dim} width={16} flexShrink={0}>
					{`Model ${modelIndex + 1}`}
				</text>
				<text fg={showError ? c.error : active ? c.accent : c.dim}>{showError ? '!' : active ? '›' : ' '}</text>
				<box flexGrow={1} height={1} backgroundColor={active ? c.bgSelect : undefined}>
					<input
						key={`provider-model-${modelIndex}`}
						placeholder="model-id"
						value={form.models[modelIndex] ?? ''}
						focused={active}
						textColor={c.text}
						focusedTextColor={c.text}
						backgroundColor={active ? c.bgSelect : undefined}
						focusedBackgroundColor={c.bgSelect}
						placeholderColor={c.dim}
						cursorColor={c.accent}
						cursorStyle={{ style: 'line', blinking: true }}
						selectionBg={c.bgSelect}
						selectionFg={c.text}
						keyBindings={[{ name: 'a', ctrl: true, action: 'select-all' }]}
						onInput={(next: string) => updateModel(modelIndex, next)}
						onSubmit={() => moveFocus(1)}
					/>
				</box>
				<box onMouseDown={() => removeModel(modelIndex)} paddingX={1}>
					<text fg={active ? c.error : c.dim}>×</text>
				</box>
				{active && <text fg={c.dim}>ctrl+x</text>}
			</box>
		);
	};

	const renderFormBody = () => {
		const stacked = contentWidth < 56;
		const rows =
			(stacked ? 2 : 1) * (mode === 'add' ? 4 : 3) +
			2 +
			1 +
			form.models.length +
			1 +
			1 +
			1 +
			1;
		const bodyHeight = Math.max(6, Math.min(rows, termHeight - CHROME_ROWS - 2));
		return (
			<box height={bodyHeight} flexShrink={0} overflow="hidden">
				<scrollbox
					ref={(value: ScrollBoxHandle | null) => {
						scrollRef.current = value;
					}}
					flexGrow={1}
					height={bodyHeight}
					paddingX={2}
					scrollY={true}
					scrollbarOptions={{ visible: false }}
				>
					<box flexDirection="column">
						{mode === 'add' && renderField('id', 'Provider ID', 'my-provider')}
						{renderField('name', 'Display name', 'My Provider')}
						{renderField('baseUrl', 'Base URL', 'https://api.example.com/v1')}
						{renderField('apiKey', 'API key', 'sk-... optional', { secret: true })}
						<box height={1} />
						<box height={1} flexDirection="row" gap={1} id="provider-field-models">
							<FieldGutter active={false} />
							<text fg={errors.models && showValidation ? c.error : c.subtext} attributes={1}>
								Models
							</text>
							<text fg={c.dim}>{form.models.filter((model) => model.trim()).length} declared · optional</text>
						</box>
						{form.models.map((_, modelIndex) => renderModelRow(modelIndex))}
						<box
							id="provider-field-add-model"
							height={1}
							flexDirection="row"
							gap={1}
							onMouseDown={() => {
								setActiveField('add-model');
								addModel();
							}}
						>
							<FieldGutter active={activeField === 'add-model'} />
							<text fg={activeField === 'add-model' ? c.accent : c.info}>+ Add model</text>
							<text fg={c.dim}>enter</text>
						</box>
						<box height={1} />
						<box
							id="provider-field-enabled"
							height={1}
							flexDirection="row"
							gap={1}
							onMouseDown={() => setForm((current) => ({ ...current, enabled: !current.enabled }))}
						>
							<FieldGutter active={activeField === 'enabled'} />
							<text fg={activeField === 'enabled' ? c.accent : c.dim} width={16} flexShrink={0}>
								Enabled
							</text>
							<text fg={form.enabled ? c.success : c.warn}>{form.enabled ? '● enabled' : '○ disabled'}</text>
							<text fg={c.dim}>space toggle</text>
						</box>
						<box height={1} />
						<box height={1} paddingLeft={1}>
							<text fg={errors.id || errors.baseUrl ? c.warn : c.dim} wrapMode="none" overflow="hidden">
								{activeHelp}
							</text>
						</box>
					</box>
				</scrollbox>
			</box>
		);
	};

	const selectedModels = Object.keys(selectedEntry?.[1].models ?? {});
	const detailRows = 6 + selectedModels.length;
	const listBodyRows =
		mode === 'delete'
			? 7
			: layout === 'split' && mode === 'list'
				? Math.max(4, Math.min(Math.max(entries.length, detailRows), termHeight - CHROME_ROWS - 2))
				: Math.max(4, Math.min(entries.length * 2, termHeight - CHROME_ROWS - 2));
	const formRowsEstimate =
		(contentWidth < 56 ? 2 : 1) * (mode === 'add' ? 4 : 3) + 2 + 1 + form.models.length + 1 + 1 + 1 + 1;
	const modalHeight = Math.min(
		termHeight - 2,
		CHROME_ROWS + (mode === 'add' || mode === 'edit' ? Math.max(6, formRowsEstimate) : Math.max(4, listBodyRows)),
	);
	const mt = Math.max(0, Math.floor((termHeight - modalHeight) / 3));

	const listWindow = getCenteredWindow(
		entries.length,
		listSel,
		layout === 'split' && mode === 'list' ? listBodyRows : Math.max(1, Math.floor(listBodyRows / 2)),
	);

	const renderStackRow = (id: string, config: CustomProviderConfig, index: number) => {
		const selected = index === listSel;
		const state = statusLabel(config);
		return (
			<box
				key={id}
				height={2}
				flexDirection="column"
				backgroundColor={selected ? c.bgSelect : undefined}
				onMouseDown={() => setListSel(index)}
			>
				<box height={1} flexDirection="row" gap={1} alignItems="center">
					<FieldGutter active={selected} />
					<text fg={selected ? c.accent : c.dim}>{selected ? '▸' : ' '}</text>
					<text fg={selected ? c.text : c.subtext} attributes={selected ? 1 : 0} flexGrow={1} overflow="hidden" wrapMode="none">
						{config.name || id}
					</text>
					<text fg={state.tone === 'warn' ? c.warn : c.dim}>{state.tone === 'warn' ? '○ disabled' : `${state.text}`}</text>
					<text fg={c.dim}> </text>
				</box>
				<box height={1} flexDirection="row" gap={1}>
					<box width={2} flexShrink={0} />
					<text fg={c.dim} flexShrink={0}>{id}</text>
					<text fg={c.dim} overflow="hidden" wrapMode="none" flexGrow={1}>
						{truncateMenuText(config.baseUrl, Math.max(8, contentWidth - id.length - 12))}
					</text>
				</box>
			</box>
		);
	};

	const renderSplitRow = (id: string, config: CustomProviderConfig, index: number) => {
		const selected = index === listSel;
		const state = statusLabel(config);
		return (
			<box
				key={id}
				height={1}
				flexDirection="row"
				alignItems="center"
				gap={1}
				backgroundColor={selected ? c.bgSelect : undefined}
				onMouseDown={() => setListSel(index)}
			>
				<FieldGutter active={selected} />
				<text fg={selected ? c.accent : c.dim}>{selected ? '▸' : ' '}</text>
				<text fg={selected ? c.text : c.subtext} flexGrow={1} overflow="hidden" wrapMode="none">
					{config.name || id}
				</text>
				<text fg={state.tone === 'warn' ? c.warn : c.dim}>{state.tone === 'warn' ? '○' : '●'}</text>
			</box>
		);
	};

	const renderDetail = () => {
		if (!selectedEntry) {
			return (
				<box flexDirection="column" paddingX={2} gap={1}>
					<text fg={c.dim}>Nothing selected</text>
				</box>
			);
		}
		const [id, config] = selectedEntry;
		const state = statusLabel(config);
		const models = Object.keys(config.models ?? {});
		const modelWindow = getCenteredWindow(models.length, 0, Math.max(1, listBodyRows - 8));
		return (
			<box flexDirection="column" paddingX={2} height={listBodyRows} overflow="hidden">
				<box height={1} flexDirection="row" gap={2}>
					<text fg={c.text} attributes={1} flexGrow={1} overflow="hidden" wrapMode="none">
						{config.name || id}
					</text>
					<text fg={state.tone === 'warn' ? c.warn : c.success}>{state.tone === 'warn' ? '○ disabled' : '● enabled'}</text>
				</box>
				<text fg={c.dim}>{id}</text>
				<text fg={c.subtext} overflow="hidden" wrapMode="none">{config.baseUrl}</text>
				<text fg={config.apiKey ? c.dim : c.warn}>
					{config.apiKey ? `api key ${maskedApiKey(config.apiKey)}` : 'no inline api key — uses auth.json or env'}
				</text>
				<box height={1} />
				<text fg={c.accent} attributes={1}>
					Models <span fg={c.dim}>{models.length}</span>
				</text>
				{models.length === 0 ? (
					<text fg={c.dim}>None declared — the provider exposes no models.</text>
				) : (
					models.slice(modelWindow.start, modelWindow.end).map((modelId) => (
						<box key={modelId} height={1} flexDirection="row" gap={1}>
							<text fg={c.dim}>·</text>
							<text fg={c.text} overflow="hidden" wrapMode="none">{modelId}</text>
						</box>
					))
				)}
				{modelWindow.end < models.length && (
					<text fg={c.dim}>{`+${models.length - modelWindow.end} more`}</text>
				)}
			</box>
		);
	};

	const renderListBody = () => {
		if (entries.length === 0) {
			return (
				<box height={listBodyRows} flexDirection="column" justifyContent="center" alignItems="center" gap={1}>
					<text fg={c.subtext} attributes={1}>{totalProviders === 0 ? 'No custom providers yet' : 'No matching providers'}</text>
					<text fg={c.dim}>{query ? 'Esc clears the filter · a adds a provider' : 'Add an OpenAI-compatible endpoint to get started'}</text>
					<text fg={c.info}>press a to add one</text>
				</box>
			);
		}
		if (layout === 'split' && mode === 'list') {
			const visible = entries.slice(listWindow.start, listWindow.end);
			return (
				<box height={listBodyRows} flexDirection="row" overflow="hidden">
					<box width={Math.max(28, Math.min(40, Math.floor(contentWidth * 0.38)))} flexDirection="column" flexShrink={0} paddingRight={1}>
						{visible.map(([id, config], index) => renderSplitRow(id, config, listWindow.start + index))}
					</box>
					<box flexGrow={1} flexDirection="column" border={['left']} borderColor={c.border} paddingLeft={1}>
						{renderDetail()}
					</box>
				</box>
			);
		}
		const visible = entries.slice(listWindow.start, listWindow.end);
		return (
			<box height={listBodyRows} flexDirection="column" overflow="hidden">
				{visible.map(([id, config], index) => renderStackRow(id, config, listWindow.start + index))}
			</box>
		);
	};

	const title =
		mode === 'add' ? 'Add provider' : mode === 'edit' ? `Edit ${editingId ?? 'provider'}` : mode === 'delete' ? 'Remove provider' : 'Providers';
	const subtitle =
		mode === 'list'
			? `${entries.length}${query ? `/${totalProviders}` : ''} configured · OpenAI-compatible endpoints`
			: mode === 'add'
				? 'Register a custom OpenAI-compatible endpoint'
				: mode === 'edit'
					? `Editing providers.${editingId ?? ''} · id is locked`
					: `providers.${deleteId ?? ''}`;

	const modelFocused = MODEL_FIELD.test(activeField);
	const formHints = [
		'tab field',
		activeField === 'enabled' ? 'space toggle' : 'enter next',
		'ctrl+s save',
		modelFocused ? 'ctrl+x remove model' : undefined,
		activeField === 'apiKey' ? 'ctrl+r reveal' : undefined,
		'esc cancel',
	]
		.filter((hint): hint is string => Boolean(hint))
		.join(' · ');

	const footerHints =
		mode === 'delete'
			? 'y remove · esc keep'
			: confirmDiscard
				? 'y discard changes · n keep editing'
				: mode === 'list'
					? contentWidth >= 74
						? '↑↓ select · enter edit · a add · d delete · space toggle · / filter · esc close'
						: '↑↓ · enter edit · a add · d delete · esc close'
					: contentWidth >= 64
						? formHints
						: 'tab · ctrl+s save · esc cancel';

	const statusColor = status?.tone === 'success' ? c.success : status?.tone === 'error' ? c.error : c.info;

	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box
				position="absolute"
				left={ml}
				top={mt}
				width={modalWidth}
				height={modalHeight}
				backgroundColor={c.bgCard}
				border
				borderStyle="rounded"
				borderColor={c.border}
				flexDirection="column"
			>
				<box height={2} paddingX={2} paddingTop={1} flexDirection="row" justifyContent="space-between" flexShrink={0}>
					<box flexDirection="row" gap={1} flexShrink={1} overflow="hidden">
						<text fg={c.accent} attributes={1} wrapMode="none" overflow="hidden">{title}</text>
						<text fg={c.dim}>{mode === 'list' ? '· manager' : ''}</text>
					</box>
					{status ? (
						<text fg={statusColor} wrapMode="none" overflow="hidden">
							{truncateMenuText(status.text, Math.max(10, contentWidth - 22))}
						</text>
					) : (
						<box flexDirection="row" gap={2}>
							{(mode === 'add' || mode === 'edit') && issueCount > 0 && (showValidation || touched.id || touched.baseUrl) && (
								<text fg={c.warn}>{issueCount} issue{issueCount === 1 ? '' : 's'}</text>
							)}
							<text fg={c.dim}>esc</text>
						</box>
					)}
				</box>

				<box height={1} paddingX={2} flexShrink={0}>
					{mode === 'list' && filtering ? (
						<input
							key="provider-filter"
							placeholder="Filter by name, id, URL, or model"
							value={query}
							focused={true}
							textColor={c.text}
							placeholderColor={c.dim}
							cursorColor={c.accent}
							cursorStyle={{ style: 'line', blinking: true }}
							onInput={(next: string) => {
								setQuery(next);
								setListSel(0);
							}}
							onSubmit={() => setFiltering(false)}
						/>
					) : (
						<text fg={c.dim} overflow="hidden" wrapMode="none">{subtitle}</text>
					)}
				</box>

				<box height={1} flexShrink={0} />
				<box height={1} paddingX={2} flexShrink={0}>
					<text fg={c.border}>{'─'.repeat(Math.max(0, contentWidth))}</text>
				</box>

				{mode === 'list' && renderListBody()}

				{(mode === 'add' || mode === 'edit') && renderFormBody()}

				{mode === 'delete' && (
					<box height={listBodyRows} flexDirection="column" paddingX={2} gap={1} flexShrink={0}>
						<text fg={c.text}>
							Remove <span fg={c.accent}>{deleting?.name || deleteId}</span>?
						</text>
						<text fg={c.dim} wrapMode="word">
							This deletes providers.{deleteId} from spectra.json and unregisters the endpoint immediately.
						</text>
						<text fg={c.dim} overflow="hidden" wrapMode="none">{deleting?.baseUrl ?? ''}</text>
						<box flexDirection="row" gap={2} marginTop={1}>
							<box paddingX={1} backgroundColor={c.error} onMouseDown={removeProvider}>
								<text fg={c.bg}>remove</text>
							</box>
							<box paddingX={1} border borderColor={c.border} onMouseDown={() => { setDeleteId(null); setMode('list'); }}>
								<text fg={c.text}>keep</text>
							</box>
						</box>
					</box>
				)}

				<box flexGrow={1} />

				<box height={1} paddingX={2} flexShrink={0}>
					<text fg={c.border}>{'─'.repeat(Math.max(0, contentWidth))}</text>
				</box>
				<box height={1} paddingX={2} flexDirection="row" justifyContent="space-between" gap={2} flexShrink={0}>
					<text fg={confirmDiscard ? c.warn : c.dim} overflow="hidden" wrapMode="none">{footerHints}</text>
					{mode === 'list' && entries.length > 0 && (
						<text fg={c.dim}>{listSel + 1}/{entries.length}</text>
					)}
					{(mode === 'add' || mode === 'edit') && !confirmDiscard && (
						<text fg={issueCount === 0 ? c.success : c.dim}>{issueCount === 0 ? '✓ ready' : ''}</text>
					)}
				</box>
				<box height={1} flexShrink={0} />
			</box>
		</box>
	);
}
