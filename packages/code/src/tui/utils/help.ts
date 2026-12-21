import type { RegistrySnapshot } from '../../command/registry.js';
import type { CommandDefinition } from '../../command/types.js';

export interface HelpEntry {
	key: string;
	label: string;
	detail: string;
}

export const shortcuts: HelpEntry[] = [
	['Ctrl+P', 'Open the command palette', 'Type to search, then press Enter to run a command.'],
	['Esc', 'Interrupt the current turn', 'Close an open menu first. Your unsent draft stays in the prompt.'],
	['Enter', 'Send a prompt', 'During streaming, send a message to steer the next step.'],
	['Shift+Enter', 'Insert a new line', 'Write a multiline prompt without sending it.'],
	['Tab', 'Cycle agents', 'In a suggestion menu, Tab completes the selected item.'],
	['Ctrl+T', 'Cycle thinking effort', 'Use /thinking-effort to pick a level on supported models.'],
	['↑ / ↓', 'Browse prompt history', 'Press Up at the start or Down at the end of the prompt.'],
	['@', 'Find a file', 'Type @ followed by part of a file path.'],
	['/', 'Find a command or skill', 'Start with / for commands. Type / within a prompt for skills.'],
	['Ctrl+L', 'Clear the chat view', 'Removes the messages currently on screen.'],
	['Ctrl+Y', 'Redo a reverted turn', 'Available after reverting messages.'],
	['Ctrl+C', 'Copy selection, clear draft or exit', 'Without a selection or draft, press twice within half a second to exit.'],
	['Ctrl+D', 'Exit Spectra', 'You can also use /exit.'],
	['← / →', 'Model picker · switch panes', 'Use /model, then move between providers and models.'],
	['F2', 'Model picker · toggle stats', 'Switch between model capabilities and local usage.'],
	['F3', 'Model picker · toggle favorite', 'Favorites appear first for that provider.'],
].map(([key, label, detail]) => ({ key, label, detail }));

export function commandHelp(registry: RegistrySnapshot): HelpEntry[] {
	const aliases = new Map<CommandDefinition, string[]>();
	for (const name of registry.slashNames) {
		const match = registry.resolve(name);
		if (match?.matchedBy !== 'alias') continue;
		const list = aliases.get(match.definition) ?? [];
		list.push('/' + name);
		aliases.set(match.definition, list);
	}
	return registry.entries.map(({ invocation, definition }) => ({
		key: '/' + invocation,
		label: definition.title,
		detail: [definition.category, ...(aliases.get(definition) ?? []), definition.description].filter(Boolean).join(' · '),
	})).sort((a, b) => a.key.localeCompare(b.key));
}

export function filterHelp(commands: HelpEntry[], query: string, showCommands: boolean) {
	const search = query.trim().toLowerCase();
	if (!search) return showCommands ? commands : shortcuts;
	const results: HelpEntry[][] = [[], [], [], []];
	for (const entry of [...shortcuts, ...commands]) {
		const key = entry.key.toLowerCase();
		if (key === search || key === '/' + search) results[0].push(entry);
		else if (key.includes(search)) results[1].push(entry);
		else if (entry.label.toLowerCase().includes(search)) results[2].push(entry);
		else if (entry.detail.toLowerCase().includes(search)) results[3].push(entry);
	}
	return results.flat();
}
