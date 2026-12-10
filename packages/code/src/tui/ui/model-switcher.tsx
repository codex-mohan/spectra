import { useState, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { c } from '../theme.js';
import { listProviders } from '@mohanscodex/spectra-ai';
import { loadConfig } from '../../services/config.js';
import { readAll } from '../../services/auth-store.js';
import { isCredentialConnected } from '../../services/provider-connection.js';
import { getProviderDisplayName, resolveMetaKey } from '../utils/provider-meta.js';
import { resolveModelsForProvider } from '../../services/model-service.js';

export interface ModelSwitcherProps {
	providerId: string;
	termWidth: number;
	termHeight: number;
	onModelSelected: (modelId: string, providerId: string) => void;
	onClose: () => void;
	registerHandler: (fn: ((key: unknown) => void) | null) => void;
}

export interface ModelEntry {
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
	const [sel, setSel] = useState(0);
	const scrollRef = useRef<ScrollBoxHandle | null>(null);

	useEffect(() => {
		const cfg = loadConfig();
		const customProviders = cfg.providers || {};
		const builtinIds = listProviders();
		const collected: ModelEntry[] = [];

		const connectedBuiltins = builtinIds.filter((id) => isProviderConnected(resolveMetaKey(id), customProviders) || id === providerId);
		const connectedCustoms = Object.entries(customProviders).filter(([id]) => isProviderConnected(id, customProviders));

		const promises = connectedBuiltins.map((id) =>
			resolveModelsForProvider(resolveMetaKey(id)).then((models) => {
				const displayName = getProviderDisplayName(id, customProviders);
				for (const m of models) {
					collected.push({ id: m.id, name: m.name, provider: id, providerName: displayName });
				}
			}).catch(() => {}),
		);

		for (const [id, pcfg] of connectedCustoms) {
			if (pcfg.models) {
				for (const [modelId, meta] of Object.entries(pcfg.models)) {
					collected.push({ id: modelId, name: meta.name || modelId, provider: id, providerName: pcfg.name || id });
				}
			}
		}

		Promise.all(promises).then(() => {
			const sorted = dedupeModels(collected).sort((a, b) => {
				const nameCmp = a.providerName.localeCompare(b.providerName);
				if (nameCmp !== 0) return nameCmp;
				return a.name.localeCompare(b.name);
			});
			setAllModels(sorted);
			const currentIdx = sorted.findIndex((m) => m.provider === providerId);
			setSel(currentIdx >= 0 ? currentIdx : 0);
		});
	}, [providerId]);

	const filtered = useMemo(() => {
		const q = filter.toLowerCase();
		if (!q) return allModels;
		return allModels.filter(
			(m) =>
				m.name.toLowerCase().includes(q) ||
				m.id.toLowerCase().includes(q) ||
				m.provider.toLowerCase().includes(q) ||
				m.providerName.toLowerCase().includes(q),
		);
	}, [filter, allModels]);

	useEffect(() => {
		registerHandler((rawKey) => {
			const key = asDialogKey(rawKey);
			if (!key || key.ctrl || key.meta) return;
			if (key.name === 'escape') {
				if (filter) {
					setFilter('');
					setSel(0);
					return;
				}
				onClose();
				return;
			}
			if (key.name === 'return' || key.name === 'enter') {
				if (filtered.length > 0 && filtered[sel]) {
					onModelSelected(filtered[sel].id, filtered[sel].provider);
					onClose();
				}
				return;
			}
			if (key.name === 'up') {
				setSel((previous) => (previous > 0 ? previous - 1 : Math.max(0, filtered.length - 1)));
				return;
			}
			if (key.name === 'down') {
				setSel((previous) => (previous < filtered.length - 1 ? previous + 1 : 0));
			}
		});
		return () => registerHandler(null);
	}, [filter, filtered, sel, onModelSelected, onClose, registerHandler]);

	useEffect(() => {
		const el = scrollRef.current;
		if (el && typeof el.scrollChildIntoView === 'function' && filtered[sel]) {
			el.scrollChildIntoView(`${filtered[sel].provider}-${filtered[sel].id}`);
		}
	}, [sel, filtered]);

	const mw = Math.min(66, termWidth - 4);
	const ml = Math.max(0, Math.floor((termWidth - mw) / 2));
	const mh = Math.min(termHeight - 4, Math.max(13, filtered.length + 9));
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));
	const listH = Math.max(3, mh - 8);

	const rows = useMemo(() => {
		const r: ReactNode[] = [];
		let prevProvider = '';
		for (let i = 0; i < filtered.length; i++) {
			const m = filtered[i];
			if (m.providerName !== prevProvider) {
				if (prevProvider) r.push(<box key={`gap-${m.providerName}`} height={1} backgroundColor={c.bgCard} />);
				prevProvider = m.providerName;
				r.push(
					<box key={`cat-${m.providerName}-${i}`} height={1} paddingLeft={2} backgroundColor={c.bgCard}>
						<text fg={c.warn} attributes={1}>
							{m.providerName}
						</text>
					</box>,
				);
			}
			const isSelected = i === sel;
			r.push(
				<box
					key={`${m.provider}-${m.id}`}
					id={`${m.provider}-${m.id}`}
					height={1}
					paddingX={1}
					backgroundColor={isSelected ? c.bgSelect : c.bgCard}
					flexDirection="row"
					alignItems="center"
					gap={1}
					onMouseDown={() => setSel(i)}
				>
					<box width={1} flexShrink={0} backgroundColor={isSelected ? c.accent : undefined} />
					<text fg={isSelected ? c.accent : c.dim}>{isSelected ? '▸' : ' '}</text>
					<text fg={isSelected ? c.text : c.subtext} overflow="hidden" wrapMode="none" flexGrow={1}>
						{m.name}
					</text>
					<text fg={c.dim} flexShrink={0}>
						{m.id}
					</text>
				</box>,
			);
		}
		return r;
	}, [filtered, sel]);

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
								key="model-search"
								placeholder="Search models..."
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
								<text fg={c.dim}>No models. Connect a provider first.</text>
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
