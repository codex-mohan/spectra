import { catalog, changeNote, readNote } from '../services/memory-documents.js';
import { searchNotes, sections, clearMemoryIndexes } from '../services/memory-search.js';
import { loadConfig } from '../services/config.js';
import { z } from 'zod';
import type { SpectraTool } from './types.js';
import { errorResult, textResult } from './utils.js';
import {
	addEntry,
	replaceEntry,
	removeEntry,
	readEntries,
	getMemoryUsage,
	type MemoryTarget, memoryTargets, isProjectMemory,
} from '../services/memory.js';

const targets = [...memoryTargets, 'global', 'workspace'] as const;
const actions = ['add', 'replace', 'remove', 'read', 'list', 'save', 'search', 'archive', 'restore', 'forget', 'rebuild', 'reflect', 'split'] as const;

export function createMemoryTool(cwd?: string): SpectraTool {
	return {
		name: 'memory',
		capabilities: { reads: true, writes: true },
		description: `Use global or workspace for categorized Markdown documents. Choose a new lowercase category/name id as needed.
Search by query, list active notes (section=archive lists archived notes) or read by id and optional section. Save a complete entry with description. Read first and supply revision to correct, archive, restore or forget. Use reflect for maintenance suggestions. To split, supply id, revision, section and a new destination id. Consolidate related facts under headings. Rebuild after manual edits.
Read or update saved notes. Session context includes only a bounded excerpt. Read before correcting a fact.
	Use profile for stable user facts, preferences for recurring choices, project for workspace decisions, recent for today's workspace progress (UTC).
	Legacy user and memory are global notes. Save explicit requests and durable facts only. Never store credentials or secrets.
	Use read for full entries, list for usage, add for new notes, replace or remove for an exact existing entry.`,
		displayName: (args: { action: string; target: string }) => `${args.action} ${args.target}`,
		parameters: z.object({
			target: z.enum(targets).describe('Which memory scope to operate on'),
			action: z.enum(actions),
			id: z.string().optional(),
			destination: z.string().optional(),
			query: z.string().optional(),
			section: z.string().optional(),
			description: z.string().optional(),
			revision: z.string().optional(),
			entry: z.string().optional().describe('Entry text for add/remove — the exact entry content'),
			replacement: z.string().optional().describe('New entry text for replace'),
		}),
		execute: async ({ target, action, entry, replacement, id, destination, query, section, description, revision }) => {
			const t = target as MemoryTarget;
			const memory = loadConfig(cwd).memory;
			if (memory?.enabled === false || ((target === 'workspace' || isProjectMemory(t)) && memory?.projectScope === false)) {
				return errorResult('This memory scope is disabled.');
			}

			if (target === 'global' || target === 'workspace') {
				const dir = cwd ?? process.cwd();
				try {
					if (action === 'reflect') {
						const seen = new Map<string, string>();
						const suggestions: string[] = [];
						for (const note of catalog(dir, target)) {
							if (note.archived) continue;
							const previous = seen.get(note.body);
							if (previous) suggestions.push('Duplicate: ' + note.id + ' matches ' + previous);
							else seen.set(note.body, note.id);
							if (note.body.length > 4096 && sections(note).length > 1) suggestions.push('Consider splitting ' + note.id);
							if (Date.parse(note.updated) < Date.now() - 90 * 86400000) suggestions.push('Review age of ' + note.id);
						}
						return textResult(suggestions.join('\n') || 'No maintenance suggestions.');
					}
					if (action === 'split') {
						const note = readNote(dir, target, id ?? '');
						if (!note || note.archived || note.revision !== revision) return errorResult('Read the active note and supply its revision.');
						const parts = sections(note);
						const matches = parts.filter(s => s.heading === section);
						if (!section || matches.length !== 1 || parts.length < 2) return errorResult('Choose a unique heading and retain at least one section.');
						// Save the destination first. A stale source can only leave a duplicate, never lose content.
						changeNote(dir, target, 'save', { id: destination, body: matches[0].body, description: section, source: note.id });
						try {
							return textResult(changeNote(dir, target, 'save', {
								id, revision, description: note.description, source: note.source,
								body: parts.filter(s => s !== matches[0]).map(s => s.body).join('\n\n'),
							}));
						} catch (error) {
							return errorResult('Destination saved. Check the source before retrying: ' + String(error));
						} finally {
							clearMemoryIndexes();
						}
					}
					if (action === 'list') {
						const rows = catalog(dir, target).filter(n => n.archived === (section === 'archive')).map(n => n.id + ' — ' + n.description);
						return textResult(rows.join('\n') || 'No documents.');
					}
					if (action === 'search') {
						if (!query?.trim()) return errorResult('Supply a search query.');
						const hits = searchNotes(dir, target, query);
						return textResult(hits.map(h => h.id + ' ' + h.heading + '\n' + h.excerpt).join('\n\n') || 'No matches.');
					}
					if (action === 'read') {
						const note = readNote(dir, target, id ?? '');
						if (!note) return errorResult('Document missing.');
						const body = section ? sections(note).find(s => s.heading === section)?.body : note.body;
						if (!body) return errorResult('Section missing.');
						return textResult([note.id, note.description, 'revision ' + note.revision, 'source ' + note.source, note.updated, body].join('\n'));
					}
					if (!['save', 'forget', 'archive', 'restore', 'rebuild'].includes(action)) return errorResult('Use save for documents.');
					const message = changeNote(dir, target, action, { id, description, revision, body: entry, source: 'tool' });
					clearMemoryIndexes();
					if (action === 'rebuild') searchNotes(dir, target, '', true);
					return textResult(message);
				} catch (error) {
					return errorResult(String(error));
				}
			}
			switch (action) {
				case 'read': {
					const entries = readEntries(t, cwd);
					if (entries.length === 0) return textResult(`No entries in ${target}.`);
					const usage = getMemoryUsage(t, cwd);
					return textResult(
						`${target} (${usage.used}/${usage.limit} chars, ${usage.entries} entries):\n\n${entries.join('\n\n')}`,
					);
				}

				case 'list': {
					const usage = getMemoryUsage(t, cwd);
					return textResult(
						`${target}: ${usage.entries} entries, ${usage.used}/${usage.limit} chars used.`,
					);
				}

				case 'add': {
					if (!entry) return errorResult('Missing required parameter: entry');
					const result = addEntry(t, entry, cwd);
					return result.success ? textResult(result.message) : errorResult(result.message);
				}

				case 'replace': {
					if (!entry) return errorResult('Missing required parameter: entry (the entry to replace)');
					if (!replacement) return errorResult('Missing required parameter: replacement');
					const result = replaceEntry(t, entry, replacement, cwd);
					return result.success ? textResult(result.message) : errorResult(result.message);
				}

				case 'remove': {
					if (!entry) return errorResult('Missing required parameter: entry');
					const result = removeEntry(t, entry, cwd);
					return result.success ? textResult(result.message) : errorResult(result.message);
				}

				default:
					return errorResult(`Unknown action: ${action}`);
			}
		},
	};
}

export const memoryTool = createMemoryTool();
