import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { formatHashlineHeader, formatNumberedLine } from './hashline/index.js';
import type { ToolResult } from '@mohanscodex/spectra-agent';
import { z } from 'zod';
import type { Skill } from '@mohanscodex/spectra-agent';
import { ArtifactStore, createInternalUrlRouter, internalScheme, type InternalResource, type InternalUrlRouter, type NamedResource } from '../internal-urls/index.js';
import type { SessionStore } from '../services/session-store.js';
import { outputTextDigest, truncateUtf8Head } from '../security/output-guard.js';
import { readHttp } from './web-fetch.js';
import type { SsrfGuard } from '../security/ssrf-guard.js';
import { readArchiveMember, parseArchivePath } from './archive-reader.js';
import { convertDocument, isConvertibleDocument } from './document-reader.js';
import { imageMimeType, loadImageContent } from './image-reader.js';
import { ReadSnapshotStore } from './read-snapshots.js';
import { materializeRanges, splitReadTarget, type ReadSelector } from './read-selectors.js';
import { parseSqlitePath, readSqlite } from './sqlite-reader.js';
import { summarizeSource } from './source-summary.js';
import type { SpectraTool } from './types.js';
import { errorResult } from './utils.js';

const MAX_READ_BYTES = 16 * 1024 * 1024;
const MAX_INLINE_BYTES = 50 * 1024;
const MAX_INLINE_LINES = 3_000;
const SPILL_NOTE_RESERVE_BYTES = 256;

export interface ReadToolOptions {
	cwd?: string;
	sessionId?: string;
	sessionStore?: SessionStore;
	skills?: ReadonlyMap<string, Skill>;
	rules?: ReadonlyMap<string, NamedResource>;
	artifactDir?: string;
	localDir?: string;
	vaultDir?: string;
	router?: InternalUrlRouter;
	ssrfGuard?: SsrfGuard;
	snapshots?: ReadSnapshotStore;
}

function conflictRanges(lines: string[]): Array<{ start: number; end: number }> {
	const ranges: Array<{ start: number; end: number }> = [];
	let start: number | undefined;
	for (let index = 0; index < lines.length; index++) {
		if (lines[index].startsWith('<<<<<<< ')) start = index + 1;
		if (start !== undefined && lines[index].startsWith('>>>>>>> ')) {
			ranges.push({ start, end: index + 1 });
			start = undefined;
		}
	}
	if (start !== undefined) ranges.push({ start, end: lines.length });
	return ranges;
}

function formatReadBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${Math.round(bytes / 1024)} KiB`;
}

function selectedLines(
	content: string,
	selector: ReadSelector | undefined,
	offset?: number,
	limit?: number,
	maxBytes = Number.MAX_SAFE_INTEGER,
	maxLines = Number.MAX_SAFE_INTEGER,
): { text: string; seenLines: number[]; truncated: boolean; firstLineTooLarge: boolean } {
	if (selector?.kind === 'raw') {
		const truncated = Buffer.byteLength(content, 'utf8') > maxBytes;
		return {
			text: truncated ? truncateUtf8Head(content, maxBytes) : content,
			seenLines: [],
			truncated,
			firstLineTooLarge: false,
		};
	}
	const lines = content.split(/\r?\n/);
	const ranges = selector?.kind === 'conflicts'
		? conflictRanges(lines)
		: materializeRanges(selector, lines.length, offset, limit);
	let text = '';
	let bytes = 0;
	const seenLines: number[] = [];
	let truncated = false;
	let firstLineTooLarge = false;
	outer: for (const range of ranges) {
		let emittedInRange = false;
		for (let line = Math.max(1, range.start); line <= Math.min(lines.length, range.end); line++) {
			const rawLine = lines[line - 1]!;
			const separator = emittedInRange ? '\n' : (seenLines.length > 0 ? '\n\n' : '');
			const linePrefix = formatNumberedLine(line, '');
			const lineBytes =
				Buffer.byteLength(separator, 'utf8') +
				Buffer.byteLength(linePrefix, 'utf8') +
				Buffer.byteLength(rawLine, 'utf8');
			if (seenLines.length >= maxLines || bytes + lineBytes > maxBytes) {
				truncated = true;
				if (seenLines.length === 0) firstLineTooLarge = true;
				break outer;
			}
			text += separator + formatNumberedLine(line, rawLine);
			bytes += lineBytes;
			seenLines.push(line);
			emittedInRange = true;
		}
	}
	return { text, seenLines, truncated, firstLineTooLarge };
}

async function readPath(target: string, cwd: string): Promise<InternalResource> {
	const resolved = path.resolve(cwd, target);
	let stat;
	try {
		stat = await fs.stat(resolved);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`File not found: ${resolved}`);
		throw error;
	}
	if (stat.isDirectory()) {
		const entries = await fs.readdir(resolved, { withFileTypes: true });
		const content = entries.sort((left, right) => left.name.localeCompare(right.name))
			.map((entry) => `${entry.isDirectory() ? 'd' : entry.isSymbolicLink() ? 'l' : 'f'} ${entry.name}${entry.isDirectory() ? '/' : ''}`).join('\n');
		return { url: resolved, content, contentType: 'text/plain', size: Buffer.byteLength(content), sourcePath: resolved, immutable: false, isDirectory: true };
	}
	if (!stat.isFile()) throw new Error(`Not a regular file: ${resolved}`);
	if (stat.size > MAX_READ_BYTES) throw new Error(`File exceeds the ${MAX_READ_BYTES / 1024 / 1024} MiB read limit: ${resolved}`);
	if (isConvertibleDocument(resolved)) {
		const content = await convertDocument(resolved);
		return { url: resolved, content, contentType: 'text/markdown', size: Buffer.byteLength(content), sourcePath: resolved, immutable: false };
	}
	const content = await fs.readFile(resolved, 'utf8');
	const extension = path.extname(resolved).toLowerCase();
	const contentType = extension === '.md' || extension === '.mdx' ? 'text/markdown' as const : extension === '.json' ? 'application/json' as const : 'text/plain' as const;
	return { url: resolved, content, contentType, size: stat.size, sourcePath: resolved, immutable: false };
}

function result(content: ToolResult['content'], isError = false, details?: unknown): ToolResult {
	return { content, isError, ...(details === undefined ? {} : { details }) };
}

export function createReadTool(options: ReadToolOptions = {}): SpectraTool {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const router = options.router ?? createInternalUrlRouter();
	const artifactDir = options.artifactDir ?? path.join(cwd, '.spectra', 'artifacts');
	const snapshots = options.snapshots ?? new ReadSnapshotStore();
	return {
		name: 'read',
		capabilities: { reads: true, writes: false },
		description: `Read files, directories, documents, images, archives, SQLite data, HTTP(S) URLs, or internal resources through one interface.
Internal schemes: ${router.listSchemes().map((scheme) => `${scheme}://`).join(', ')}.
Use skills:// for all skill summaries, skills://?q=topic to search, skill://name for instructions (?args=... for arguments), or skill://name/path for supporting files.
HTTP(S) returns Markdown or formatted JSON where applicable. Append :raw for original text.
Read archive members with archive.ext:member/path. Read SQLite tables with database.sqlite:table, rows with database.sqlite:table:key, and read-only SQL with ?q=SELECT....
Append :N, :N-M, :N+K, :N-, :raw, or :conflicts to select content. Large unselected output becomes artifact://<id>; read the relevant artifact range instead of repeating work.
Source files may return a structural summary with an explicit re-read selector. Mutable text files include [path#TAG] anchors for the hashline edit tool.`,
		parameters: z.object({
			path: z.string().describe('File path, archive member, SQLite selector, HTTP(S) URL, or internal resource URI with an optional selector'),
			maxLength: z.number().int().min(1).optional().describe('Maximum HTTP response characters'),
			offset: z.number().int().min(1).optional().describe('Starting line number, 1-indexed'),
			limit: z.number().int().min(1).optional().describe('Maximum number of lines'),
		}),
		execute: async ({ path: input, offset, limit, maxLength }, toolContext) => {
			try {
				const split = splitReadTarget(input);
				const scheme = internalScheme(split.target);
				const archive = !scheme ? parseArchivePath(split.target, cwd) : undefined;
				const sqlite = !scheme && !archive ? parseSqlitePath(split.target, cwd) : undefined;
				const localImagePath = !scheme && !archive && !sqlite && !/^https?:\/\//i.test(split.target) && imageMimeType(split.target)
					? path.resolve(cwd, split.target)
					: undefined;
				if (localImagePath) {
					const loaded = await loadImageContent(localImagePath);
					return result([{ type: 'text', text: loaded.note }, loaded.image]);
				}
				let resource: InternalResource;
				if (scheme && router.canHandle(split.target)) {
					try {
						resource = await router.resolve(split.target, { cwd, signal: toolContext.signal, sessionId: options.sessionId, sessionStore: options.sessionStore, skills: options.skills, rules: options.rules, artifactDir, localDir: options.localDir, vaultDir: options.vaultDir });
					} catch (error) {
						if (!split.opaqueFallback) throw error;
						resource = await router.resolve(split.opaqueFallback.target, { cwd, signal: toolContext.signal, sessionId: options.sessionId, sessionStore: options.sessionStore, skills: options.skills, rules: options.rules, artifactDir, localDir: options.localDir, vaultDir: options.vaultDir });
						split.selector = split.opaqueFallback.selector;
					}
				} else if (/^https?:\/\//i.test(split.target)) {
					resource = await readHttp(split.target, options.ssrfGuard, toolContext.signal, split.selector?.kind === 'raw', maxLength);
				} else if (scheme) {
					throw new Error(`Unsupported resource protocol: ${scheme}://\nSupported: ${router.listSchemes().map((item) => `${item}://`).join(', ')}`);
				} else if (archive) {
					const member = await readArchiveMember(archive);
					resource = { url: split.target, content: member.content, contentType: 'text/plain', size: Buffer.byteLength(member.content), immutable: true, isDirectory: member.isDirectory };
				} else if (sqlite) {
					const content = readSqlite(sqlite);
					resource = { url: split.target, content, contentType: 'application/json', size: Buffer.byteLength(content), immutable: true };
				} else {
					resource = await readPath(split.target, cwd);
				}

				const hasSelection = split.selector !== undefined || offset !== undefined || limit !== undefined;
				const summaryHeaderReserve = resource.sourcePath
					? Buffer.byteLength(`${formatHashlineHeader(resource.sourcePath, 'F'.repeat(16))}\n`, 'utf8')
					: 0;
				if (!hasSelection && resource.sourcePath && !resource.isDirectory && !resource.immutable) {
					const summary = summarizeSource(resource.content, resource.sourcePath);
					if (summary && Buffer.byteLength(summary.content, 'utf8') + summaryHeaderReserve <= MAX_INLINE_BYTES) {
						const tag = await snapshots.record(resource.sourcePath, resource.content, summary.elidedRanges.flatMap((range) => [range.start, range.end]));
						const header = tag ? `${formatHashlineHeader(resource.sourcePath, tag)}\n` : '';
						return result([{ type: 'text', text: `${header}${summary.content}` }]);
					}
				}

				const details = [resource.url, resource.contentType, resource.immutable ? 'immutable' : 'mutable', resource.isDirectory ? 'directory' : undefined].filter(Boolean).join(' | ');
				const tagHeaderReserve = resource.sourcePath && !resource.isDirectory && !resource.immutable && split.selector?.kind !== 'raw'
					? Buffer.byteLength(`${formatHashlineHeader(resource.sourcePath, 'F'.repeat(16))}\n`, 'utf8')
					: 0;
				const fixedBytes = Buffer.byteLength(`[${details}]\n`, 'utf8') + tagHeaderReserve + SPILL_NOTE_RESERVE_BYTES;
				const maxContentBytes = Math.max(0, MAX_INLINE_BYTES - fixedBytes);
				const selected = selectedLines(resource.content, split.selector, offset, limit, maxContentBytes, MAX_INLINE_LINES);
				const tag = resource.sourcePath && !resource.isDirectory && !resource.immutable && split.selector?.kind !== 'raw'
					&& !(selected.firstLineTooLarge && selected.seenLines.length === 0)
					? await snapshots.record(resource.sourcePath, resource.content, selected.seenLines)
					: undefined;
				const header = tag ? `${formatHashlineHeader(resource.sourcePath!, tag)}\n` : '';
				let spillNote = '';
				let outputGuard: {
					bytes: number;
					truncated: boolean;
					artifactId: string;
					inlineDigest?: string;
					artifactDigest?: string;
				} | undefined;
				if (selected.truncated) {
					const artifactId = await new ArtifactStore(artifactDir).put(
						resource.content,
						resource.contentType === 'application/json' ? 'json' : resource.contentType === 'text/markdown' ? 'md' : 'txt',
					);
					const totalBytes = Buffer.byteLength(resource.content, 'utf8');
					outputGuard = { bytes: totalBytes, truncated: true, artifactId };
					if (split.selector?.kind === 'raw') {
						spillNote = `\n\n[Output truncated: raw output is ${formatReadBytes(totalBytes)} total. Full content: artifact://${artifactId}]`;
					} else if (selected.firstLineTooLarge) {
						spillNote = `\n\n[Output truncated: the first selected line exceeds the ${MAX_INLINE_BYTES / 1024} KiB inline read limit (${formatReadBytes(totalBytes)} total). Use :raw for a capped prefix or read the full content: artifact://${artifactId}]`;
					} else {
						spillNote = `\n\n[Output truncated after ${selected.seenLines.length} lines (${formatReadBytes(totalBytes)} total). Full content: artifact://${artifactId}. Use line selectors to read another range.]`;
					}
				}
				const text = `${header}[${details}]\n${selected.text}${spillNote}`;
				if (outputGuard) {
					outputGuard.inlineDigest = outputTextDigest(text);
					outputGuard.artifactDigest = outputTextDigest(resource.content);
					return result([{ type: 'text', text }], false, { outputGuard });
				}
				return result([{ type: 'text', text }]);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return errorResult(Buffer.byteLength(message, 'utf8') <= MAX_INLINE_BYTES
					? message
					: `${truncateUtf8Head(message, MAX_INLINE_BYTES - 32)}\n[Error message truncated]`);
			}
		},
	};
}

export const readTool = createReadTool();
