import { useEffect, useMemo, useState } from 'react';
import type { RegistrySnapshot } from '../../command/registry.js';
import { c } from '../tokens.js';
import { commandHelp, filterHelp } from '../utils/help.js';
import { truncateMenuText } from '../utils/menu-text.js';
import { getCenteredWindow } from '../utils/selection-window.js';
import { ModalFrame } from './modal-frame.js';

interface HelpDialogProps {
	registry: RegistrySnapshot;
	query: string;
	termWidth: number;
	termHeight: number;
	onClose: () => void;
	registerHandler: (handler: ((key: unknown) => void) | null) => void;
}

export function HelpDialog({ registry, query, termWidth, termHeight, onClose, registerHandler }: HelpDialogProps) {
	const [search, setSearch] = useState(query);
	const [showCommands, setShowCommands] = useState(false);
	const [position, setPosition] = useState(0);
	const commands = useMemo(() => commandHelp(registry), [registry]);
	const entries = useMemo(() => filterHelp(commands, search, showCommands), [commands, search, showCommands]);
	const selected = Math.max(0, Math.min(entries.length - 1, position));
	const current = entries[selected];
	const width = Math.max(8, Math.min(88, termWidth - 4));
	const inner = width - 4;
	const height = Math.max(6, Math.min(26, termHeight - 2));
	const keyWidth = Math.min(24, Math.floor(inner * 0.38));
	const footer = height >= 10;
	const details = height >= 13;
	const rows = Math.max(1, height - 6 - (footer ? 2 : 0) - (details ? 3 : 0));
	const range = getCenteredWindow(entries.length, selected, rows);
	const move = (by: number) => setPosition(Math.max(0, Math.min(entries.length - 1, selected + by)));
	const filter = (value: string) => {
		setSearch(value);
		setPosition(0);
	};
	const switchPage = () => {
		filter('');
		setShowCommands(value => !value);
	};
	useEffect(() => {
		registerHandler(raw => {
			if (!raw || typeof raw !== 'object' || !('name' in raw)) return;
			switch (raw.name) {
				case 'escape': onClose(); break;
				case 'tab': switchPage(); break;
				case 'up': move(-1); break;
				case 'down': move(1); break;
				case 'pageup': move(-rows); break;
				case 'pagedown': move(rows); break;
				default: return;
			}
			if ('preventDefault' in raw && typeof raw.preventDefault === 'function') raw.preventDefault();
		});
		return () => registerHandler(null);
	});
	const section = search.trim() ? 'Results' : showCommands ? 'Commands' : 'Shortcuts';
	const next = showCommands ? 'shortcuts' : 'commands';
	return (
		<ModalFrame termWidth={termWidth} termHeight={termHeight} width={width} height={height}
			title={truncateMenuText('Help · ' + section, inner - 10)}
			rightHint={`${current ? selected + 1 : 0}/${entries.length}  esc`}
			footer={footer ? <text fg={c.subtext} height={1}>{truncateMenuText(
				inner < 54 ? `Tab ${next}  ↑ ↓ move  Esc close` : `Tab ${next}   ↑ ↓ move   PgUp PgDn page   Esc close`, inner)}</text> : undefined}>
			<box paddingX={2} onMouseScroll={event => move(event.scroll?.direction === 'up' ? -1 : 1)}>
				<box height={1} flexDirection="row" marginBottom={1}>
					<text fg={c.accent}>› </text>
					<input focused value={search} onInput={filter} flexGrow={1}
						placeholder="Search shortcuts and commands…" placeholderColor={c.subtext}
						cursorColor={c.accent} textColor={c.text} />
				</box>
				<box height={rows} overflow="hidden">
					{!current && <text fg={c.subtext}>No matches. Try “model” or “exit”.</text>}
					{entries.slice(range.start, range.end).map((entry, i) => {
						const index = range.start + i;
						return <box key={index} height={1} flexDirection="row"
							backgroundColor={index === selected ? c.bgSelect : undefined}
							onMouseDown={() => setPosition(index)}>
							<text width={keyWidth} fg={entry.key.startsWith('/') && entry.key.length > 1 ? c.blue : c.accent}>
								{truncateMenuText(entry.key, keyWidth - 1)}
							</text>
							<text fg={c.text}>{truncateMenuText(entry.label, inner - keyWidth)}</text>
						</box>;
					})}
				</box>
				{details && <box height={3}>
					<text fg={c.border} height={1}>{'─'.repeat(inner)}</text>
					<text fg={c.subtext} height={2} wrapMode="char">
						{current ? truncateMenuText(current.key + ' · ' + current.detail, inner * 2) : ''}
					</text>
				</box>}
			</box>
		</ModalFrame>
	);
}
