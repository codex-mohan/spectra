import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Agent } from '@mohanscodex/spectra-agent';
import { buildContextMessages, composeContext } from '../services/context.js';
import { addEntry, getMemoryFileSpec, readEntries, removeEntry, replaceEntry } from '../services/memory.js';
import { preloadMemory } from '../services/memory-context.js';
import { createMemoryTool } from '../tools/memory.js';

let root: string;
let cwd: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'spectra-preload-'));
	cwd = join(root, 'workspace');
	mkdirSync(cwd);
	vi.stubEnv('SPECTRA_HOME', join(root, 'home'));
	vi.stubEnv('SPECTRA_CONFIG', '{}');
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe('memory at session startup', () => {
	it('loads the first write into a fresh model request without copying notes into chat history', async () => {
		const tool = createMemoryTool(cwd);
		const result = await tool.execute({ action: 'add', target: 'profile', entry: 'Builds lunar rovers' }, { toolCallId: '1' });
		expect(result.isError).not.toBe(true);
		addEntry('preferences', 'Use short answers');
		const systemPrompt = composeContext({ cwd }).systemPrompt;
		expect(systemPrompt).not.toContain('lunar rovers');
		let captured = '';
		const agent = new Agent({
			model: { id: 'fixture', name: 'fixture', provider: 'fixture', api: 'fixture' },
			systemPrompt,
			contextMessages: buildContextMessages('Build mode', { cwd }),
			beforeModelCall: async context => {
				captured = JSON.stringify(context.contextMessages);
				throw new Error('Stop before network');
			},
		});
		for await (const event of agent.run('Hello')) {
			if (event.type === 'agent_end') break;
		}
		expect(agent.errorMessage).toBe('Stop before network');
		expect(captured).toContain('Build mode');
		expect(captured).toContain('lunar rovers');
		expect(captured).toContain('Use short answers');
		expect(JSON.stringify(agent.messages)).not.toContain('lunar rovers');
	});

	it('keeps legacy files readable and preserves the agent prompt when memory is empty', () => {
		expect(buildContextMessages('Plan', { cwd })).toEqual([{ role: 'developer', content: 'Plan' }]);
		const file = getMemoryFileSpec('user').path;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, 'Original\r\n\u00a7\r\nSecond');
		expect(readEntries('user')).toEqual(['Original', 'Second']);
		expect(preloadMemory({ cwd })).toContain('Original');
	});

	it('binds writes to the session directory and limits child preloads to the workspace', async () => {
		addEntry('profile', 'private profile');
		await createMemoryTool(cwd).execute({ action: 'add', target: 'project', entry: 'repo A' }, { toolCallId: '2' });
		addEntry('recent', 'local progress', cwd);
		const child = preloadMemory({ cwd, projectOnly: true });
		expect(child).toContain('repo A');
		expect(child).toContain('local progress');
		expect(child).not.toContain('private profile');
		expect(preloadMemory({ cwd: root })).not.toContain('repo A');
		expect(preloadMemory({ cwd: root })).not.toContain('local progress');
	});

	it('limits recent work to the two newest days within a week', () => {
		for (const day of ['01', '09', '10', '11']) {
			const file = getMemoryFileSpec('recent', cwd, new Date('2026-01-' + day)).path;
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, 'task-' + day);
		}
		const text = preloadMemory({ cwd, now: new Date('2026-01-12') })!;
		expect(text).toContain('task-11');
		expect(text).toContain('task-10');
		expect(text).not.toMatch(/task-(01|09)/);
	});

	it('honors both memory switches for preload and explicit calls', async () => {
		addEntry('project', 'workspace fact', cwd);
		addEntry('preferences', 'global fact');
		expect(preloadMemory({ cwd, config: { enabled: false } })).toBeUndefined();
		const global = preloadMemory({ cwd, config: { projectScope: false } });
		expect(global).toContain('global fact');
		expect(global).not.toContain('workspace fact');
		vi.stubEnv('SPECTRA_CONFIG', JSON.stringify({ memory: { enabled: false } }));
		const result = await createMemoryTool(cwd).execute({ action: 'read', target: 'preferences' }, { toolCallId: '3' });
		expect(result.isError).toBe(true);
	});

	it('bounds UTF-8 context without letting one large note hide a short one', () => {
		addEntry('profile', '好'.repeat(3000));
		addEntry('project', 'check CI', cwd);
		const text = preloadMemory({ cwd, contextWindow: 4096 })!;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(614);
		expect(text).toContain('check CI');
		expect(text).not.toContain('\ufffd');
		expect(text).toContain('...');
	});

	it('skips unsafe paths and preserves other notes', () => {
		addEntry('profile', 'visible');
		const file = getMemoryFileSpec('project', cwd).path;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(join(root, 'outside'), 'unrelated data');
		if (process.platform === 'win32') mkdirSync(file);
		else linkSync(join(root, 'outside'), file);
		expect(() => readEntries('project', cwd)).toThrow('Unsafe');
		expect(preloadMemory({ cwd })).toContain('visible');
		expect(preloadMemory({ cwd })).not.toContain('unrelated data');
	});

	it('supports correction, deletion, duplicate detection and oversized first writes', () => {
		expect(addEntry('preferences', 'x'.repeat(9000)).success).toBe(false);
		expect(addEntry('preferences', 'A').success).toBe(true);
		expect(addEntry('preferences', 'A').success).toBe(false);
		addEntry('preferences', 'B');
		expect(replaceEntry('preferences', 'A', 'C').success).toBe(true);
		expect(removeEntry('preferences', 'B').success).toBe(true);
		expect(readEntries('preferences')).toEqual(['C']);
	});
});
