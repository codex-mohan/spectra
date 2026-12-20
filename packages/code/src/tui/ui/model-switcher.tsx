import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalStateDir } from '../../utils/paths.js';
import { readUsageEntries } from '../../services/usage-store.js';
import { getCenteredWindow } from '../utils/selection-window.js';
import { truncateMenuText } from '../utils/menu-text.js';
import { modelStats, price, shortLimit } from '../utils/model-stats.js';
import { useState, useEffect, useMemo } from 'react';
import { c } from '../theme.js';
import { ModalFrame } from './modal-frame.js';
import { listProviders, getModelPricing, type ModelInfo } from '@mohanscodex/spectra-ai';
import { loadConfig } from '../../services/config.js';
import { readAll } from '../../services/auth-store.js';
import { isCredentialConnected } from '../../services/provider-connection.js';
import { getProviderDisplayName, resolveMetaKey } from '../utils/provider-meta.js';
import { resolveModelsForProvider } from '../../services/model-service.js';

export interface ModelSwitcherProps {
	modelId?: string;
	providerId: string;
	termWidth: number;
	termHeight: number;
	onModelSelected: (modelId: string, providerId: string) => void;
	onClose: () => void;
	registerHandler: (fn: ((key: unknown) => void) | null) => void;
}

export interface ModelEntry extends ModelInfo {
	id: string;
	name: string;
	provider: string;
	providerName: string;
}

interface DialogKey {
	name: string;
	ctrl?: boolean;
	meta?: boolean;
}

function asDialogKey(value: unknown): DialogKey | null {
	if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string') return null;
	return {
		name: value.name,
		ctrl: 'ctrl' in value && typeof value.ctrl === 'boolean' ? value.ctrl : undefined,
		meta: 'meta' in value && typeof value.meta === 'boolean' ? value.meta : undefined,
	};
}

export function isProviderConnected(providerId: string, customProviders?: Record<string, { apiKey?: string }>): boolean {
	return isCredentialConnected(readAll()[providerId], customProviders?.[providerId]);
}


export function dedupeModels(models: ModelEntry[]): ModelEntry[] {
	const seen = new Set<string>();
	const unique: ModelEntry[] = [];

	for (const model of models) {
		const key = `${model.provider}\0${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(model);
	}

	return unique;
}


export function ModelSwitcher(props: ModelSwitcherProps) {
	const { providerId, termWidth, termHeight, onModelSelected, onClose, registerHandler } = props;
	const [allModels, setAllModels] = useState<ModelEntry[]>([]);
	const [filter, setFilter] = useState('');
	const [active, setActive] = useState(providerId);
	const [left, setLeft] = useState(false);
	const [details, setDetails] = useState(false);
	const [loading, setLoading] = useState(true);
	const [positions, setPositions] = useState<Record<string, string>>({ [providerId]: props.modelId ?? '' });
	const favoritePath = join(getGlobalStateDir(), 'favorite-models.json');
	const [favorites, setFavorites] = useState<Set<string>>(() => {
		try { return new Set<string>(JSON.parse(readFileSync(favoritePath, 'utf8'))); }
		catch { return new Set(); }
	});
	const usage = useMemo(() => readUsageEntries(), []);
	const recent = useMemo(() => new Map(usage.map(call => [call.provider + '/' + call.model, call.recordedAt])), [usage]);

	useEffect(() => {
		let closed = false;
		const custom = loadConfig().providers ?? {};
		const credentials = readAll();
		const builtins = listProviders().filter(id => id === providerId || isCredentialConnected(credentials[resolveMetaKey(id)], custom[id]));
		const collected: ModelEntry[] = [];
		for (const [id, config] of Object.entries(custom)) {
			if (id !== providerId && !isCredentialConnected(credentials[id], config)) continue;
			for (const [modelId, model] of Object.entries(config.models ?? {})) {
				collected.push({ id: modelId, name: model.name || modelId, provider: id, providerName: config.name || id,
					contextWindow: model.contextWindow, maxTokens: model.maxOutput, cost: getModelPricing(id, modelId) ?? undefined });
			}
		}
		const publish = () => {
			if (!closed) setAllModels(dedupeModels(collected).sort((a, b) => a.providerName.localeCompare(b.providerName) || a.name.localeCompare(b.name)));
		};
		publish();
		void Promise.allSettled(builtins.map(async id => {
			const models = await resolveModelsForProvider(resolveMetaKey(id));
			if (closed) return;
			for (const model of models) collected.push({ ...model, provider: id, providerName: getProviderDisplayName(id, custom),
				cost: model.cost ?? getModelPricing(id, model.id) ?? undefined });
			publish();
		})).then(() => { if (!closed) setLoading(false); });
		return () => { closed = true; };
	}, [providerId]);

	const groups = useMemo(() => {
		const result = new Map<string, ModelEntry[]>();
		const query = filter.trim().toLowerCase();
		for (const model of allModels) {
			if (![model.name, model.id, model.provider, model.providerName].some(value => value.toLowerCase().includes(query))) continue;
			const group = result.get(model.provider) ?? [];
			group.push(model);
			result.set(model.provider, group);
		}
		return [...result.values()];
	}, [allModels, filter]);
	const providerIndex = Math.max(0, groups.findIndex(group => group[0].provider === active));
	const group = groups[providerIndex];
	const keyOf = (model: ModelEntry) => model.provider + '/' + model.id;
	const models = useMemo(() => [...(group ?? [])].sort((a, b) =>
		Number(favorites.has(keyOf(b))) - Number(favorites.has(keyOf(a))) ||
		(recent.get(keyOf(b)) ?? 0) - (recent.get(keyOf(a)) ?? 0)), [group, favorites, recent]);
	const selected = Math.max(0, models.findIndex(model => model.id === positions[model.provider]));
	const current = models[selected];
	const select = (model: ModelEntry) => {
		setActive(model.provider);
		setPositions(prev => ({ ...prev, [model.provider]: model.id }));
		setLeft(false);
	};
	const [saveError, setSaveError] = useState(false);
	const move = (providerPane: boolean, delta: number) => {
		if (!current) return;
		if (providerPane) {
			setActive(groups[(providerIndex + delta + groups.length) % groups.length][0].provider);
			setLeft(true);
		} else select(models[(selected + delta + models.length) % models.length]);
	};
	useEffect(() => {
		registerHandler(raw => {
			const key = asDialogKey(raw);
			if (!key || key.meta || key.ctrl) return;
			if (key.name === 'escape') {
				if (filter) setFilter('');
				else onClose();
				return;
			}
			if (key.name === 'left' || key.name === 'right' || key.name === 'tab') {
				(raw as { preventDefault?: () => void }).preventDefault?.();
				setLeft(key.name === 'tab' ? !left : key.name === 'left');
				return;
			}
			if (!current) return;
			if (key.name === 'f2') setDetails(v => !v);
			if (key.name === 'f3') {
				const next = new Set(favorites);
				const id = keyOf(current);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				select(current);
				setFavorites(next);
				try {
					mkdirSync(getGlobalStateDir(), { recursive: true });
					writeFileSync(favoritePath, JSON.stringify([...next]));
					setSaveError(false);
				} catch { setSaveError(true); }
			}
			if (key.name === 'return' || key.name === 'enter') {
				if (left) setLeft(false);
				else { onModelSelected(current.id, current.provider); onClose(); }
			}
			if (key.name === 'up' || key.name === 'down') {
				move(left, key.name === 'up' ? -1 : 1);
			}
		});
		return () => registerHandler(null);
	});

	const width = Math.max(8, Math.min(98, termWidth - 4));
	const height = Math.max(6, Math.min(25, termHeight - 2));
	const inner = width - 4;
	const narrow = inner < 62;
	const title = height >= 16;
	const footer = height >= 9;
	const statsRows = height >= 13 ? 3 : 0;
	// Reserve the frame's bottom margin, search and column headings even with no results.
	const rows = height - 3 - (title ? 4 : 0) - (footer ? 2 : 0) - statsRows;
	const providers = getCenteredWindow(groups.length, providerIndex, rows);
	const window = getCenteredWindow(models.length, selected, rows);
	const showProviders = !narrow || left;
	const showModels = !narrow || !left;
	const providerWidth = narrow ? inner : Math.min(24, Math.floor(inner * 0.28));
	const modelWidth = inner - (narrow ? 0 : providerWidth + 2);
	const prices = modelWidth >= 49;
	const stats = useMemo(() => current ? modelStats(current,
		usage.filter(call => call.provider === current.provider && call.model === current.id), details) : [], [current, details, usage]);
	return (
		<ModalFrame termWidth={termWidth} termHeight={termHeight} width={width} height={height}
			title={title ? 'Select model' : undefined}
			footer={footer ? <text height={1} fg={c.dim}>{truncateMenuText(saveError ? 'Favorite saved in memory only' : narrow ? '← → pane  F2 stats  F3 ★  ↵ select  esc' : '← → pane   ↑ ↓ move   F2 stats   F3 favorite   ↵ select   esc close', inner)}</text> : undefined}>
			<box paddingX={2}>
				<box height={title ? 2 : 1} flexDirection="row">
					<text fg={c.accent}>› </text>
					<input placeholder="Search providers and models…" value={filter} focused textColor={c.text}
						placeholderColor={c.dim} cursorColor={c.accent} flexGrow={1}
						keyBindings={[{ name: 'a', ctrl: true, action: 'select-all' }]} onInput={setFilter} />
				</box>
				<box height={rows + 1} flexDirection="row" gap={2}>
					{showProviders && <box width={providerWidth} overflow="hidden" onMouseScroll={event => move(true, event.scroll?.direction === 'up' ? -1 : 1)}>
						<text fg={left ? c.accent : c.dim} height={1}>Providers</text>
						{groups.slice(providers.start, providers.end).map((list, i) => {
							const model = list[0];
							const chosen = i + providers.start === providerIndex;
							return <box key={model.provider} height={1} flexDirection="row" justifyContent="space-between"
								backgroundColor={chosen ? c.bgSelect : undefined}
								onMouseDown={() => { setActive(model.provider); setLeft(!narrow); }}>
								<text fg={chosen ? c.accent : c.text}>{chosen ? '▸ ' : '  '}{truncateMenuText(model.providerName, providerWidth - 7)}</text>
								<text fg={c.dim}>{list.length}</text>
							</box>;
						})}
					</box>}
					{showModels && <box width={modelWidth} overflow="hidden" onMouseScroll={event => move(false, event.scroll?.direction === 'up' ? -1 : 1)}>
						<box flexDirection="row" height={1} justifyContent="space-between">
							<text fg={!left ? c.accent : c.dim}>{truncateMenuText(narrow ? current?.providerName ?? 'Models' : 'Models', modelWidth - (prices ? 26 : 10))}</text>
							<text fg={c.dim}>{prices ? 'Context     In / Out $/1M' : 'Context'}</text>
						</box>
						{!current && <text fg={c.dim}>{loading ? 'Loading models…' : filter ? 'No matches' : 'Connect a provider first'}</text>}
						{models.slice(window.start, window.end).map((model, i) => {
							const chosen = i + window.start === selected;
							const key = keyOf(model);
							const badge = favorites.has(key) ? '★' : model.id === props.modelId && model.provider === providerId ? '✓' : recent.has(key) ? '·' : ' ';
							return <box key={key} height={1} flexDirection="row" justifyContent="space-between"
								backgroundColor={chosen ? c.bgSelect : undefined} onMouseDown={() => select(model)}>
								<text fg={chosen && !left ? c.accent : c.text}>{chosen ? '▸' : ' '}{badge} {truncateMenuText(model.name, modelWidth - (prices ? 29 : 12))}</text>
								<text fg={c.subtext}>{shortLimit(model.contextWindow).padStart(7)}
									{prices ? (price(model.cost?.input) + ' / ' + price(model.cost?.output)).padStart(18) : ''}</text>
							</box>;
						})}
					</box>}
				</box>
				{statsRows > 0 && <box height={statsRows}>
					<text height={1} fg={c.border}>{'─'.repeat(inner)}</text>
					{stats.map(line => <text key={line} height={1} fg={c.subtext}>{truncateMenuText(line, inner)}</text>)}
				</box>}
			</box>
		</ModalFrame>
	);
}
