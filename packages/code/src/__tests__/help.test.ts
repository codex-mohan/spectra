import { expect, it, vi } from 'vitest';
import { createRegistry } from '../command/registry.js';
import { commandHelp, filterHelp } from '../tui/utils/help.js';

it('opens on shortcuts with accurate interrupt and exit keys', () => {
	const rows = filterHelp([], '', false);
	expect(rows.find(row => row.key === 'Esc')?.label).toContain('Interrupt');
	expect(rows.find(row => row.key === 'Ctrl+D')?.label).toContain('Exit');
	expect(filterHelp([], 'SHIFT+ENTER', false)[0].label).toContain('new line');
});

it('searches resolved command names and aliases without executing handlers', () => {
	const execute = vi.fn();
	const definition = { id: 'model', name: 'model', aliases: ['models'], title: 'Switch Model',
		description: 'Pick a provider', source: 'builtin' as const, execute };
	const commands = commandHelp(createRegistry([definition, { ...definition, id: 'other', title: 'Other model' }]));
	expect(filterHelp(commands, '', true).map(row => row.key)).toEqual(['/model', '/model:2']);
	expect(filterHelp(commands, 'model', false)[0].key).toBe('/model');
	expect(filterHelp(commands, '/models:2', true).map(row => row.key)).toEqual(['/model:2']);
	expect(filterHelp(commands, 'pick a provider', false)).toHaveLength(2);
	expect(filterHelp(commands, 'no such command', false)).toEqual([]);
	expect(execute).not.toHaveBeenCalled();
});
