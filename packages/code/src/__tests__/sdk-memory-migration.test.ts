import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AgentMemory,
	InMemoryMemoryStore,
	type MemoryScope,
} from '@mohanscodex/spectra-agent';
import {
	addEntry,
	getMemoryFileSpec,
	readEntries,
	removeEntry,
	replaceEntry,
	type MemoryTarget,
} from '../services/memory.js';

const userScope: MemoryScope = { kind: 'user', id: 'markdown' };
const globalTargets: readonly MemoryTarget[] = ['profile', 'preferences', 'user', 'memory'];
const projectTargets: readonly MemoryTarget[] = ['project', 'recent'];

function entryKey(target: MemoryTarget, entry: string): string {
	return `${target}/${createHash('sha256').update(entry).digest('hex').slice(0, 16)}`;
}

async function migrateMarkdown(cwd: string, store: InMemoryMemoryStore) {
	const projectScope: MemoryScope = { kind: 'project', id: cwd };
	let updatedAt = 1;
	for (const target of globalTargets) {
		for (const value of readEntries(target, cwd)) {
			await store.retain({
				scope: userScope,
				key: entryKey(target, value),
				value,
				updatedAt: updatedAt++,
				...(target === 'profile' ? { pinned: true } : {}),
			});
		}
	}
	for (const target of projectTargets) {
		for (const value of readEntries(target, cwd)) {
			await store.retain({
				scope: projectScope,
				key: entryKey(target, value),
				value,
				updatedAt: updatedAt++,
			});
		}
	}
	return {
		projectScope,
		memory: new AgentMemory({
			store,
			scope: userScope,
			recallScopes: [userScope, projectScope],
		}),
	};
}

let root: string;
let workspaceA: string;
let workspaceB: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'spectra-sdk-memory-'));
	workspaceA = join(root, 'workspace-a');
	workspaceB = join(root, 'workspace-b');
	mkdirSync(workspaceA);
	mkdirSync(workspaceB);
	vi.stubEnv('SPECTRA_HOME', join(root, 'home'));
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe('SDK memory migration from existing Markdown stores', () => {
	it('copies scoped notes, edits and removals while leaving Markdown authoritative', async () => {
		addEntry('profile', 'Builds lunar rovers');
		addEntry('preferences', 'Use short answers');
		addEntry('preferences', 'Avoid unnecessary dependencies');
		addEntry('project', 'Use Branchcut for repository search', workspaceA);
		addEntry('project', 'Only workspace B', workspaceB);
		const legacy = getMemoryFileSpec('user').path;
		mkdirSync(dirname(legacy), { recursive: true });
		writeFileSync(legacy, 'Original legacy profile\r\n§\r\nSecond legacy entry');

		const store = new InMemoryMemoryStore();
		const { memory, projectScope } = await migrateMarkdown(workspaceA, store);
		const workspaceBMemory = (await migrateMarkdown(workspaceB, store)).memory;

		const recalled = await memory.recall('');
		expect(recalled.map(record => record.value)).toEqual(expect.arrayContaining([
			'Builds lunar rovers',
			'Use short answers',
			'Use Branchcut for repository search',
			'Original legacy profile',
			'Second legacy entry',
		]));
		expect(recalled.map(record => record.value)).not.toContain('Only workspace B');
		expect((await memory.recall('branchcut')).map(record => record.value)).toContain('Use Branchcut for repository search');
		const workspaceBHits = (await workspaceBMemory.recall('workspace')).map(record => record.value);
		expect(workspaceBHits).toContain('Only workspace B');
		expect(workspaceBHits).not.toContain('Use Branchcut for repository search');

		expect(replaceEntry('preferences', 'Use short answers', 'Use concise answers')).toMatchObject({ success: true });
		expect(removeEntry('preferences', 'Avoid unnecessary dependencies')).toMatchObject({ success: true });
		expect(readEntries('profile')).toEqual(['Builds lunar rovers']);
		expect(readEntries('preferences')).toEqual(['Use concise answers']);

		const finalFiles = [
			getMemoryFileSpec('profile').path,
			getMemoryFileSpec('preferences').path,
			legacy,
			getMemoryFileSpec('project', workspaceA).path,
		].map(path => [path, readFileSync(path, 'utf8')] as const);
		const updated = await migrateMarkdown(workspaceA, new InMemoryMemoryStore());
		expect((await updated.memory.recall('concise')).map(record => record.value)).toContain('Use concise answers');
		expect((await updated.memory.recall('unnecessary')).map(record => record.value)).not.toContain('Avoid unnecessary dependencies');

		await memory.forget(entryKey('profile', 'Builds lunar rovers'));
		expect(await memory.recall('lunar')).toEqual([]);
		for (const [path, content] of finalFiles) {
			expect(readFileSync(path, 'utf8')).toBe(content);
		}
		expect(projectScope).toEqual({ kind: 'project', id: workspaceA });
	});
});
