import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getMemoryFileSpec } from './memory.js';

export type Scope = 'global' | 'workspace';
export interface Note {
	id: string;
	name: string;
	description: string;
	source: string;
	updated: string;
	body: string;
	revision: string;
	archived: boolean;
}

const marker = '<!-- Spectra generated memory index -->';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function rootFor(cwd: string, scope: Scope) {
	const root = dirname(getMemoryFileSpec(scope === 'global' ? 'profile' : 'project', cwd).path);
	for (const dir of [dirname(root), root]) directory(dir);
	return root;
}

function directory(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isDirectory()) throw new Error('Unsafe memory directory');
}

function location(root: string, id: string) {
	const parts = id.split('/');
	if (parts.length < 2 || parts.length > 6 || parts[0] === 'recent' || id.length > 160 ||
		parts.some(p => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(p))) {
		throw new Error('Use a lowercase category/name without a file extension');
	}
	let dir = root;
	for (const part of parts.slice(0, -1)) {
		dir = join(dir, part);
		directory(dir);
	}
	return join(dir, parts.at(-1) + '.md');
}

function read(path: string, limit = 65536) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Unsafe or oversized memory document');
	return readFileSync(path, 'utf8');
}

function atomic(path: string, text: string) {
	const tmp = path + '.' + randomUUID() + '.tmp';
	try {
		writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function parse(id: string, raw: string): Note {
	const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
	const fields = new Map<string, string>();
	for (const line of (header?.[1] ?? '').split(/\r?\n/)) {
		const match = /^([a-z]+):\s*(.*)$/.exec(line);
		if (!match) continue;
		const value = match[2];
		fields.set(match[1], value.startsWith('"') ? String(JSON.parse(value)) : value);
	}
	return {
		id, name: fields.get('name') || id.split('/').at(-1)!,
		description: fields.get('description') ?? '', source: fields.get('source') ?? 'manual',
		updated: fields.get('updated') ?? '', archived: fields.get('archived') === 'true',
		body: raw.slice(header?.[0].length ?? 0).trim(), revision: digest(raw),
	};
}

export function readNote(cwd: string, scope: Scope, id: string) {
	const raw = read(location(rootFor(cwd, scope), id));
	return raw === undefined ? undefined : parse(id, raw);
}

export function catalog(cwd: string, scope: Scope) {
	const root = rootFor(cwd, scope);
	const notes: Note[] = [];
	let bytes = 0;
	function visit(dir: string, prefix: string, depth: number) {
		for (const file of readdirSync(dir, { withFileTypes: true })) {
			if (file.isDirectory() && depth < 5 && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(file.name)) {
				if (!prefix && file.name === 'recent') continue;
				visit(join(dir, file.name), prefix + file.name + '/', depth + 1);
			} else if (prefix && file.isFile() && file.name.endsWith('.md')) {
				const id = prefix + file.name.slice(0, -3);
				let note;
				try { note = readNote(cwd, scope, id); } catch { continue; }
				if (!note) continue;
				bytes += Buffer.byteLength(note.body);
				if (bytes > 8388608 || notes.length >= 2000) throw new Error('Memory catalog exceeds scan limit');
				notes.push(note);
			}
		}
	}
	if (existsSync(root)) visit(root, '', 0);
	return notes.sort((a, b) => a.id.localeCompare(b.id));
}

function writeIndex(root: string, notes: Note[]) {
	const path = join(root, 'INDEX.md');
	const current = read(path, 2097152);
	if (current !== undefined && !current.startsWith(marker)) throw new Error('Preserve your custom INDEX.md by renaming it before rebuilding');
	const rows = notes.filter(n => !n.archived).map(n => '- [' + n.id + '](' + n.id + '.md) ' +
		n.description.slice(0, 240).replace(/[\r\n<>[\]]/g, ' '));
	const next = [marker, '# Memory', '', ...rows, ''].join('\n');
	if (current !== next) atomic(path, next);
}

export type DocumentAction = 'save' | 'forget' | 'archive' | 'restore' | 'rebuild';
export function changeNote(cwd: string, scope: Scope, action: DocumentAction, input: {
	id?: string; description?: string; body?: string; revision?: string; source?: string;
}) {
	const root = rootFor(cwd, scope);
	const id = input.id ?? '';
	const path = action === 'rebuild' ? undefined : location(root, id);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = join(root, '.catalog.lock');
	const fd = openSync(lock, 'wx', 0o600);
	try {
		if (path) {
			const raw = read(path);
			const old = raw === undefined ? undefined : parse(id, raw);
			if (old?.revision !== input.revision || (!old && action !== 'save')) throw new Error('Read the current note and supply its revision');
			if (action === 'forget') {
				if (read(path) !== raw) throw new Error('Memory changed during delete');
				rmSync(path);
			}
			else {
				const body = action === 'save' ? input.body?.trim() : old?.body;
				if (!body) throw new Error('Missing memory content');
				const description = (action === 'save' && input.description?.trim()) || old?.description || id;
				if (description.length > 240) throw new Error('Description exceeds 240 characters');
				const metadata = { name: old?.name ?? id.split('/').at(-1), description, source: action === 'save' ? input.source ?? 'tool' : old?.source ?? 'manual',
					updated: new Date().toISOString(), archived: action === 'archive' };
				// Preserve user-owned metadata such as tags and relationships.
				const prior = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw ?? '')?.[1] ?? '';
				const extra = prior.split(/\r?\n/).filter(line => !/^(name|description|source|updated|archived):/.test(line));
				const header = Object.entries(metadata).map(([k, v]) => k + ': ' + JSON.stringify(v)).concat(extra.filter(Boolean)).join('\n');
				const text = '---\n' + header + '\n---\n\n' + body + '\n';
				if (Buffer.byteLength(text) > 65536) throw new Error('Document exceeds 64 KiB');
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				if (read(path) !== raw) throw new Error('Memory changed during update');
				atomic(path, text);
			}
		}
		const notes = catalog(cwd, scope);
		try { writeIndex(root, notes); } catch (error) {
			if (!path) throw error;
			return 'Saved change. Index refresh failed: ' + String(error);
		}
		return action === 'rebuild' ? 'Indexed ' + notes.filter(n => !n.archived).length + ' documents.' : 'Applied ' + action + ' to ' + id;
	} finally {
		closeSync(fd);
		rmSync(lock);
	}
}
