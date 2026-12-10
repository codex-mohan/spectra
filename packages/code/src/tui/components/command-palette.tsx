import { MenuRowText } from './menu-row-text.js';
import { useMemo, type ReactNode } from 'react';
import { c } from '../theme.js';
import { getCenteredWindow } from '../utils/selection-window.js';
import { iconForCommand } from '../utils/icons.js';
import type { ResolvedCommand } from '../command-types.js';



export interface CommandPaletteProps {
	filter: string;
	selected: number;
	items: readonly ResolvedCommand[];
	termWidth: number;
	termHeight: number;
	onFilterChange: (value: string) => void;
	onNavigate: (delta: number) => void;
}

export function CommandPalette(props: CommandPaletteProps) {
	const { filter, selected, items, termWidth, termHeight, onFilterChange, onNavigate } = props;

	const mw = Math.max(0, Math.min(64, termWidth - 4));
	const ml = Math.floor((termWidth - mw) / 2);
	const innerW = Math.max(0, mw - 4);

	const { rows, selectedRowIndex } = useMemo(() => {
		const r: ReactNode[] = [];
		let selectedRowIndex = 0;
		let prevCat = '';
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			const def = item.definition;
			if (def.category && def.category !== prevCat) {
				if (prevCat) {
					r.push(<box key={`gap-${i}`} height={1} backgroundColor={c.bgCard} />);
				}
				prevCat = def.category;
				r.push(
					<box key={`cat-${i}`} height={1} paddingLeft={2} backgroundColor={c.bgCard}>
						<text fg={c.warn} attributes={1}>
							{def.category}
						</text>
					</box>,
				);
			}
			const isSelected = i === selected;
			if (isSelected) selectedRowIndex = r.length;
			const icon = iconForCommand(def);
			r.push(
				<box
					key={def.id}
					id={`cmd-${def.id}`}
					height={1}
					paddingLeft={2}
					paddingRight={1}
					backgroundColor={isSelected ? c.bgSelect : c.bgCard}
					flexDirection="row"
					justifyContent="space-between"
					alignItems="center"
				>
					<box flexDirection="row" alignItems="center" width={Math.max(0, mw - 5)}>
						<text width={2} fg={icon.color}>{icon.glyph}</text>
						<MenuRowText width={Math.max(0, mw - 7)} title={def.title} detail={def.description} selected={isSelected} />
					</box>
				</box>,
			);
		}
		return { rows: r, selectedRowIndex };
	}, [items, selected, mw]);

	const mh = Math.min(22, termHeight - 4);
	const listH = Math.max(1, mh - 6);
	const mt = Math.max(1, Math.floor((termHeight - mh) / 2));

	const visibleWindow = getCenteredWindow(rows.length, selectedRowIndex, listH);
	const visibleRows = rows.slice(visibleWindow.start, visibleWindow.end);


	return (
		<box position="absolute" left={0} right={0} top={0} bottom={0} backgroundColor={c.bgOverlay}>
			<box position="absolute" left={ml} top={mt} width={mw} height={mh} backgroundColor={c.bgCard}>
				<box
					height={2}
					paddingX={2}
					paddingTop={1}
					flexDirection="row"
					justifyContent="space-between"
					alignItems="center"
					flexShrink={0}
				>
					<box flexDirection="row" gap={1} alignItems="center" flexGrow={1} height={1}>
						<text fg={c.accent}>{'>'}</text>
						<box flexGrow={1} height={1}>
							<input
								key="command-filter"
								placeholder="Type to filter..."
								value={filter}
								focused={true}
								textColor={c.text}
								placeholderColor={c.dim}
								cursorColor={c.accent}
								cursorStyle={{ style: 'line', blinking: true }}
								selectionBg={c.bgSelect}
								selectionFg={c.text}
								keyBindings={[{ name: 'a', ctrl: true, action: 'select-all' }]}
								onInput={onFilterChange}
							/>
						</box>
					</box>
					<box flexDirection="row" height={1}>
						<text fg={c.dim}>esc</text>
					</box>
				</box>
				<box height={1} paddingX={2}>
					<text fg={c.border}>{'─'.repeat(innerW)}</text>
				</box>
				<box
					paddingX={1}
					height={listH}
					flexDirection="column"
					overflow="hidden"
					onMouseScroll={(event) => {
						const direction = event.scroll?.direction;
						if (direction !== 'up' && direction !== 'down') return;
						event.stopPropagation();
						event.preventDefault();
						onNavigate(direction === 'down' ? 1 : -1);
					}}
				>
					{rows.length === 0 ? (
						<box height={listH} alignItems="center" justifyContent="center">
							<text fg={c.dim}>No matching commands</text>
						</box>
					) : (
						visibleRows
					)}
				</box>
				<box height={1} flexShrink={0} />
				<box paddingX={2} justifyContent="center" flexDirection="row" height={1} flexShrink={0}>
					<text fg={c.dim} height={1}>{'\u2191\u2193'} navigate · {'\u23CE'} select · esc close</text>
				</box>
				<box height={1} flexShrink={0} />
			</box>
		</box>
	);
}
