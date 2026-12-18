import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getGlobalDataDir } from '../utils/paths.js';

export const memoryTargets = ['profile', 'preferences', 'project', 'recent', 'user', 'memory'] as const;
export type MemoryTarget = (typeof memoryTargets)[number];

export function isProjectMemory(target: MemoryTarget): boolean {
	return target === 'project' || target === 'recent';
}

export function getMemoryFileSpec(target: MemoryTarget, cwd = process.cwd(), date = new Date()) {
	const global = join(getGlobalDataDir(), 'memory');
	const local = join(cwd, '.spectra', 'memory');
	const day = date.toISOString().slice(0, 10);
	switch (target) {
		case 'profile': return { path: join(global, 'profile.md'), charLimit: 8192, label: 'Profile' };
		case 'preferences': return { path: join(global, 'preferences.md'), charLimit: 8192, label: 'Preferences' };
		case 'recent': return { path: join(local, 'recent', day + '.md'), charLimit: 8192, label: 'Recent work' };
		case 'memory': return { path: join(global, 'MEMORY.md'), charLimit: 2200, label: 'Memory' };
		case 'user': return { path: join(global, 'USER.md'), charLimit: 1375, label: 'User Profile' };
		case 'project': return { path: join(local, 'PROJECT.md'), charLimit: 2200, label: 'Project Memory' };
	}
}

// Keep existing entry boundaries in legacy files. New documents use Markdown horizontal rules.
function separator(target: MemoryTarget) {
	return ['user', 'memory', 'project'].includes(target) ? '\n\u00a7\n' : '\n\n---\n\n';
}

export function checkedMemoryPath(target: MemoryTarget, cwd = process.cwd(), date?: Date): string {
	const file = getMemoryFileSpec(target, cwd, date).path;
	const dirs = isProjectMemory(target) ? [join(cwd, '.spectra'), join(cwd, '.spectra', 'memory')] : [];
	for (const dir of new Set([...dirs, dirname(file)])) {
		const stat = lstatSync(dir, { throwIfNoEntry: false });
		if (stat && !stat.isDirectory()) throw new Error('Expected a memory directory without symlinks');
	}
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink > 1 || stat.size > 65536)) throw new Error('Unsafe or oversized memory file');
	return file;
}

export function readEntries(target: MemoryTarget, cwd?: string, date?: Date): string[] {
	const path = checkedMemoryPath(target, cwd, date);
	if (!existsSync(path)) return [];
	return readFileSync(path, 'utf8').replace(/\r\n/g, '\n').split(separator(target)).map(e => e.trim()).filter(Boolean);
}

export function charUsage(target: MemoryTarget, cwd?: string): number {
	return readEntries(target, cwd).join(separator(target)).length;
}

type Result = { success: boolean; message: string };

function updateEntries(target: MemoryTarget, cwd: string | undefined, change: (entries: string[]) => string[] | string): Result {
	const date = new Date();
	const spec = getMemoryFileSpec(target, cwd, date);
	const path = checkedMemoryPath(target, cwd, date);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const lock = path + '.lock';
	const fd = openSync(lock, 'wx', 0o600);
	try {
		const entries = change(readEntries(target, cwd, date));
		if (typeof entries === 'string') return { success: false, message: entries };
		const delimiter = separator(target);
		if (entries.some(e => !e.trim() || e.replace(/\r\n/g, '\n').includes(delimiter))) {
			return { success: false, message: 'Provide one nonempty entry without an entry separator.' };
		}
		const content = entries.join(delimiter);
		if (content.length > spec.charLimit) {
			return { success: false, message: spec.label + ' would exceed char limit (' + content.length + '/' + spec.charLimit + '). Shorten entries first.' };
		}
		const temp = path + '.' + randomUUID() + '.tmp';
		try {
			writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
			renameSync(temp, path);
		} finally {
			rmSync(temp, { force: true });
		}
		return { success: true, message: 'Updated ' + spec.label + ' (' + content.length + '/' + spec.charLimit + ' chars).' };
	} finally {
		closeSync(fd);
		rmSync(lock);
	}
}

export function writeEntries(target: MemoryTarget, entries: string[], cwd?: string): void {
	const result = updateEntries(target, cwd, () => entries);
	if (!result.success) throw new Error(result.message);
}

export function addEntry(target: MemoryTarget, entry: string, cwd?: string): Result {
	return updateEntries(target, cwd, entries => entries.includes(entry.trim()) ? 'Entry already exists.' : [...entries, entry.trim()]);
}

export function replaceEntry(target: MemoryTarget, oldEntry: string, newEntry: string, cwd?: string): Result {
	return updateEntries(target, cwd, entries => {
		const index = entries.indexOf(oldEntry.trim());
		if (index === -1) return 'Entry not found.';
		if (entries.some((e, i) => i !== index && e === newEntry.trim())) return 'Entry already exists.';
		entries[index] = newEntry.trim();
		return entries;
	});
}

export function removeEntry(target: MemoryTarget, entry: string, cwd?: string): Result {
	return updateEntries(target, cwd, entries => {
		const index = entries.indexOf(entry.trim());
		if (index === -1) return 'Entry not found.';
		entries.splice(index, 1);
		return entries;
	});
}

export function getMemoryUsage(target: MemoryTarget, cwd?: string) {
	const entries = readEntries(target, cwd);
	return { used: entries.join(separator(target)).length, limit: getMemoryFileSpec(target, cwd).charLimit, entries: entries.length };
}
