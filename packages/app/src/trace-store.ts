import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeJsonFileAtomic } from './atomic-file.js';
import type { TraceRecord, TraceStatus } from './trace.js';

export interface TraceListFilter {
	status?: TraceStatus | readonly TraceStatus[];
	name?: string;
}

export interface TraceStore {
	save(trace: TraceRecord): Promise<void>;
	load(id: string): Promise<TraceRecord | null>;
	list(filter?: TraceListFilter): Promise<TraceRecord[]>;
}

function cloneJson<T>(value: T, label: string): T {
	if (value === undefined) return value;
	try {
		const text = JSON.stringify(value);
		if (text === undefined) throw new Error('not JSON serializable');
		return JSON.parse(text) as T;
	} catch (error) {
		throw new TypeError(`${label} must be JSON serializable: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function filterTraces(traces: TraceRecord[], filter?: TraceListFilter): TraceRecord[] {
	if (!filter) return traces;
	const statuses = filter.status === undefined
		? undefined
		: Array.isArray(filter.status) ? new Set(filter.status) : new Set([filter.status as TraceStatus]);
	return traces.filter(trace =>
		(statuses === undefined || statuses.has(trace.status)) &&
		(filter.name === undefined || trace.name === filter.name),
	);
}

export class InMemoryTraceStore implements TraceStore {
	private readonly traces = new Map<string, TraceRecord>();

	async save(trace: TraceRecord): Promise<void> {
		this.traces.set(trace.id, cloneJson(trace, 'trace'));
	}

	async load(id: string): Promise<TraceRecord | null> {
		const trace = this.traces.get(id);
		return trace ? cloneJson(trace, 'trace') : null;
	}

	async list(filter?: TraceListFilter): Promise<TraceRecord[]> {
		return filterTraces(
			[...this.traces.values()].map(trace => cloneJson(trace, 'trace')),
			filter,
		).sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
	}
}

const digest = (id: string) => createHash('sha256').update(id).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Atomic JSON trace storage. Use a trusted private directory and keep secrets out before recording. */
export class FileTraceStore implements TraceStore {
	private readonly root: string;

	constructor(directory: string) {
		if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('Trace directory is required');
		this.root = resolve(directory);
	}

	private path(id: string): string {
		return join(this.root, `trace-${digest(id)}.json`);
	}

	private async checkRoot(create = false): Promise<boolean> {
		if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
		try {
			const stat = await lstat(this.root);
			if (!stat.isDirectory()) throw new Error('Unsafe trace store directory');
			return true;
		} catch (error) {
			if (!create && missing(error)) return false;
			throw error;
		}
	}

	async save(trace: TraceRecord): Promise<void> {
		await this.checkRoot(true);
		await writeJsonFileAtomic(this.path(trace.id), trace);
	}

	async load(id: string): Promise<TraceRecord | null> {
		if (!await this.checkRoot()) return null;
		const path = this.path(id);
		try {
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe trace file');
			const trace = JSON.parse(await readFile(path, 'utf8')) as TraceRecord;
			if (trace.id !== id) throw new Error('Trace identity mismatch');
			return trace;
		} catch (error) {
			if (missing(error)) return null;
			throw error;
		}
	}

	async list(filter?: TraceListFilter): Promise<TraceRecord[]> {
		if (!await this.checkRoot()) return [];
		const traces: TraceRecord[] = [];
		const pattern = /^trace-([a-f0-9]{64})\.json$/;
		for (const name of await readdir(this.root)) {
			const match = pattern.exec(name);
			if (!match) continue;
			const path = join(this.root, name);
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe trace file');
			const trace = JSON.parse(await readFile(path, 'utf8')) as TraceRecord;
			if (digest(trace.id) !== match[1]) throw new Error('Trace file identity mismatch');
			traces.push(trace);
		}
		return filterTraces(traces, filter).sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
	}
}
