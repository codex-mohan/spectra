import { memoryQueryTerms } from '@mohanscodex/spectra-agent';
import { createRequire } from 'node:module';
import { catalog, type Note, type Scope } from './memory-documents.js';
import { getGlobalDataDir } from '../utils/paths.js';

interface Database {
	exec(sql: string): unknown;
	prepare(sql: string): { run(...params: string[]): unknown; all(...params: string[]): unknown[] };
	close(): void;
}

function openIndex(): Database {
	if (typeof Bun !== 'undefined') return new (require('bun:sqlite').Database)(':memory:');
	const Database = createRequire(import.meta.url)('better-sqlite3');
	return new Database(':memory:');
}

export function sections(note: Note) {
	return note.body.split(/(?=^#{1,6} +)/m).map(body => ({
		heading: /^#{1,6} +(.+)$/m.exec(body)?.[1]?.trim() ?? '',
		body: body.trim(),
	})).filter(s => s.body);
}

type Hit = { id: string; heading: string; excerpt: string; updated: string; score: number };
const indexes = new Map<string, { db: Database; signature: string }>();

export function clearMemoryIndexes() {
	for (const { db } of indexes.values()) db.close();
	indexes.clear();
}

export function searchNotes(cwd: string, scope: Scope, query: string, rebuild = false): Hit[] {
	const key = JSON.stringify([getGlobalDataDir(), scope, scope === 'workspace' ? cwd : '']);
	const notes = catalog(cwd, scope).filter(n => !n.archived);
	const signature = JSON.stringify(notes.map(n => [n.id, n.revision]));
	let index = indexes.get(key);
	if (index && (index.signature !== signature || rebuild)) {
		index.db.close();
		indexes.delete(key);
		index = undefined;
	}
	if (!notes.length) return [];
	if (!index) {
		const db = openIndex();
		try {
			db.exec('CREATE VIRTUAL TABLE docs USING fts5(id, name, description, heading, body, updated UNINDEXED)');
			const insert = db.prepare('INSERT INTO docs VALUES (?, ?, ?, ?, ?, ?)');
			db.exec('BEGIN');
			for (const note of notes) {
				for (const part of sections(note)) insert.run(note.id, note.name, note.description, part.heading, part.body, note.updated);
			}
			db.exec('COMMIT');
		} catch (error) {
			db.close();
			throw error;
		}
		if (indexes.size >= 4) {
			const oldest = indexes.keys().next().value!;
			indexes.get(oldest)!.db.close();
			indexes.delete(oldest);
		}
		index = { db, signature };
		indexes.set(key, index);
	}
	const terms = memoryQueryTerms(query);
	if (!terms.length) return [];
	return index.db.prepare("SELECT id, heading, snippet(docs, 4, '', '', '…', 36) AS excerpt, updated, bm25(docs, 6, 4, 3, 2, 1) AS score FROM docs WHERE docs MATCH ? ORDER BY score, updated DESC, id LIMIT 8")
		.all(terms.map(t => '"' + t + '"').join(' OR ')) as Hit[];
}
