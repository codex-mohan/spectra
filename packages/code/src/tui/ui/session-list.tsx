import { useState, useMemo, useRef, useEffect, type ReactNode } from 'react';
import { c } from '../theme.js';
import { SessionStore } from '../../services/session-store.js';
import type { ChatMessage } from '../types.js';
import { truncateMenuText } from '../utils/menu-text.js';

export interface SessionListProps {
	store: SessionStore;
	termWidth: number;
	termHeight: number;
	mode?: 'load' | 'delete' | 'rename';
	onLoad?: (session: {
		id: string;
		messages: ChatMessage[];
		model: string;
		provider: string;
		agent: string;
		title: string;
		thinkingEffort?: string;
	}) => void;
	onDelete?: (id: string) => void;
	onRename?: (id: string, title: string) => void;
	onClose: () => void;
	registerHandler: (fn: ((key: unknown) => void) | null) => void;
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

export function SessionList(props: SessionListProps) {
	const { store, termWidth, termHeight, mode = 'load', onLoad, onDelete, onRename, onClose, registerHandler } = props;
	const [filter, setFilter] = useState('');
	const [sel, setSel] = useState(0);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [renameInput, setRenameInput] = useState('');
	const [refreshKey, setRefreshKey] = useState(0);
	const scrollRef = useRef<ScrollBoxHandle | null>(null);

	const sessions = useMemo(() => {
		const list = store.listTopLevel(process.cwd());
		const q = filter.toLowerCase();
		if (!q) return list;
		return list.filter(
			(s) => s.title.toLowerCase().includes(q) || s.model.toLowerCase().includes(q) || s.id.includes(q),
		);
	}, [store, filter, refreshKey]);

	const listRows = Math.max(2, Math.min(Math.max(sessions.length, 2), termHeight - 12));
	const modalWidth = Math.max(24, Math.min(64, termWidth - 4));
	const modalHeight = Math.min(termHeight - 2, 10 + listRows);
	const ml = Math.max(0, Math.floor((termWidth - modalWidth) / 2));
	const mt = Math.max(0, Math.floor((termHeight - modalHeight) / 2));
	const contentWidth = Math.max(12, modalWidth - 6);
	const wide = contentWidth >= 56;

	useEffect(() => {
		if (scrollRef.current && sessions[sel]) scrollRef.current.scrollChildIntoView?.(sessions[sel].id);
	}, [sel, sessions]);

	useEffect(() => {
		if (mode !== 'rename') return;
		setRenameInput(sessions[sel]?.title ?? '');
	}, [mode, sel, sessions]);

	useEffect(() => {
		if (sel >= sessions.length) setSel(Math.max(0, sessions.length - 1));
	}, [sessions.length, sel]);

	const selected = sessions[Math.min(sel, Math.max(0, sessions.length - 1))];

	useEffect(() => {
		registerHandler((rawKey) => {
			const key = asDialogKey(rawKey);
			if (!key || key.ctrl || key.meta) return;
			if (key.name === 'escape') {
				if (confirmDelete) {
					setConfirmDelete(false);
					return;
				}
				onClose();
				return;
			}
			if (key.name === 'return' || key.name === 'enter') {
				if (mode === 'rename') {
					const title = renameInput.trim();
					if (title && selected) {
						onRename?.(selected.id, title);
						setRefreshKey((value) => value + 1);
					}
					return;
				}
				if (mode === 'delete') {
					if (!selected) return;
					if (confirmDelete) {
						onDelete?.(selected.id);
						setConfirmDelete(false);
						setFilter('');
						setSel(0);
						setRefreshKey((value) => value + 1);
					} else {
						setConfirmDelete(true);
					}
					return;
				}
				if (!selected) return;
				const data = store.get(selected.id);
				if (!data) return;
				onLoad?.({
					id: selected.id,
					messages: data.messages as unknown as ChatMessage[],
					model: data.model,
					provider: data.provider,
					agent: data.agent,
					title: data.title,
					thinkingEffort: data.thinkingEffort,
				});
				return;
			}
			if (mode === 'rename') return;
			if (key.name === 'up') {
				setSel((current) => (current > 0 ? current - 1 : Math.max(0, sessions.length - 1)));
				return;
			}
			if (key.name === 'down') {
				setSel((current) => (current < sessions.length - 1 ? current + 1 : 0));
			}
		});
		return () => registerHandler(null);
	}, [sessions.length, selected, confirmDelete, mode, renameInput, onLoad, onDelete, onRename, onClose, registerHandler]);

	const rows: ReactNode[] = sessions.map((session, index) => {
		const isSelected = index === sel;
		const date = new Date(session.updated).toLocaleDateString();
		return (
			<box
				key={session.id}
				id={session.id}
				height={1}
				paddingX={1}
				backgroundColor={isSelected ? c.bgSelect : undefined}
				flexDirection="row"
				alignItems="center"
				gap={1}
				onMouseDown={() => setSel(index)}
			>
				<box width={1} flexShrink={0} backgroundColor={isSelected ? c.accent : undefined} />
				<text fg={isSelected ? c.accent : c.dim}>{isSelected ? '▸' : ' '}</text>
				<text fg={isSelected ? c.text : c.subtext} overflow="hidden" wrapMode="none" flexGrow={1}>
					{truncateMenuText(session.title, wide ? contentWidth - 34 : contentWidth - 16)}
				</text>
				{wide && (
					<text fg={c.dim} flexShrink={0}>
						{truncateMenuText(session.model, 16)}
					</text>
				)}
				<text fg={c.dim} flexShrink={0}>
					{date}
				</text>
			</box>
		);
	});

	const searching = mode !== 'rename';
	const title = mode === 'rename' ? 'Rename session' : confirmDelete ? 'Delete session' : 'Sessions';
	const subtitle =
		mode === 'delete'
			? confirmDelete
				? `Delete "${truncateMenuText(selected?.title ?? '', contentWidth - 24)}"? This cannot be undone.`
				: `${sessions.length} session${sessions.length === 1 ? '' : 's'} · select one to delete`
			: mode === 'rename'
				? 'Type a new title and press enter'
				: filter
					? `${sessions.length} match${sessions.length === 1 ? '' : 'es'} for "${truncateMenuText(filter, 24)}"`
					: 'Saved conversations in this workspace';
	const hint =
		mode === 'delete'
			? confirmDelete
				? 'enter delete · esc cancel'
				: '↑↓ navigate · enter delete · esc close'
			: mode === 'rename'
				? 'enter save · esc cancel'
				: '↑↓ navigate · enter load · esc close';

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
				overflow="hidden"
			>
				<box height={2} paddingX={2} paddingTop={1} flexDirection="row" justifyContent="space-between" flexShrink={0}>
					<box flexDirection="row" gap={1} flexGrow={1} height={1} overflow="hidden">
						<text fg={mode === 'delete' ? c.error : mode === 'rename' ? c.warn : c.accent}>{'>'}</text>
						<box flexGrow={1} height={1}>
							{searching ? (
								<input
									key="session-filter"
									placeholder="Search sessions..."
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
							) : (
								<input
									key="session-rename"
									placeholder={selected?.title ?? 'New title...'}
									value={renameInput}
									focused={true}
									textColor={c.text}
									placeholderColor={c.dim}
									cursorColor={c.accent}
									cursorStyle={{ style: 'line', blinking: true }}
									selectionBg={c.bgSelect}
									selectionFg={c.text}
									keyBindings={[{ name: 'a', ctrl: true, action: 'select-all' }]}
									onInput={setRenameInput}
								/>
							)}
						</box>
					</box>
					<text fg={c.dim}>esc</text>
				</box>
				<box height={1} paddingX={2} flexShrink={0}>
					<text fg={confirmDelete ? c.error : c.dim} wrapMode="none" overflow="hidden">
						{subtitle}
					</text>
				</box>
				<box height={1} flexShrink={0} />
				<box height={1} paddingX={2} flexShrink={0}>
					<text fg={c.border}>{'─'.repeat(Math.max(0, contentWidth))}</text>
				</box>
				<box height={listRows} flexDirection="column" paddingX={1} overflow="hidden" flexShrink={0}>
					{sessions.length === 0 ? (
						<box flexGrow={1} flexDirection="column" alignItems="center" justifyContent="center">
							<text fg={c.subtext} attributes={1}>{filter ? 'No matching sessions' : 'No sessions yet'}</text>
							<text fg={c.dim}>{filter ? 'Esc clears the filter' : 'Start a conversation to save one here'}</text>
						</box>
					) : (
						<scrollbox
							ref={(value: ScrollBoxHandle | null) => {
								scrollRef.current = value;
							}}
							height={listRows}
							scrollY={true}
							scrollbarOptions={{ visible: false }}
						>
							<box flexDirection="column">{rows}</box>
						</scrollbox>
					)}
				</box>
				<box height={1} paddingX={2} flexShrink={0}>
					<text fg={c.border}>{'─'.repeat(Math.max(0, contentWidth))}</text>
				</box>
				<box height={1} paddingX={2} flexShrink={0} justifyContent="center" flexDirection="row">
					<text fg={confirmDelete ? c.error : c.dim} wrapMode="none" overflow="hidden">
						{hint}
					</text>
				</box>
				<box height={1} flexShrink={0} />
			</box>
		</box>
	);
}
