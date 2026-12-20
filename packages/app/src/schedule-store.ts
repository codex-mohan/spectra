import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeJsonFileAtomic } from './atomic-file.js';

export type ScheduleOverlapPolicy = 'skip' | 'queue' | 'replace';
export type ScheduleMissedRunPolicy = 'skip' | 'run_once' | 'catch_up';

export interface SchedulePolicy {
	write?: boolean;
	network?: boolean;
	tools?: readonly string[];
	/** Explicit opt-in required before an unattended workflow may request write access. */
	allowUnattendedWrite?: boolean;
}

export interface ScheduleDefinition {
	id: string;
	workflowId: string;
	cron?: string;
	/** IANA time zone used to evaluate cron. Defaults to UTC. */
	timezone?: string;
	/** Event types that trigger this schedule. */
	events?: readonly string[];
	/** JSON-serializable payload passed to the workflow alongside trigger metadata. */
	input?: unknown;
	policy?: SchedulePolicy;
	workspace?: string;
	budget?: unknown;
	metadata?: Record<string, unknown>;
	overlap?: ScheduleOverlapPolicy;
	missedRuns?: ScheduleMissedRunPolicy;
	/** Maximum number of missed occurrences replayed by "catch_up". Defaults to 10. */
	maxCatchUp?: number;
	paused?: boolean;
}

export interface ScheduleRecord {
	id: string;
	workflowId: string;
	cron?: string;
	timezone: string;
	events: string[];
	input?: unknown;
	policy?: SchedulePolicy;
	workspace?: string;
	budget?: unknown;
	metadata?: Record<string, unknown>;
	overlap: ScheduleOverlapPolicy;
	missedRuns: ScheduleMissedRunPolicy;
	maxCatchUp: number;
	paused: boolean;
	nextFireAt?: number;
	createdAt: number;
	updatedAt: number;
}

export type ScheduleTrigger =
	| {
		kind: 'cron';
		scheduledFor: number;
		firedAt: number;
	}
	| {
		kind: 'event';
		eventId: string;
		eventType: string;
		occurredAt: number;
		payload?: unknown;
	}
	| {
		kind: 'manual';
		triggerId: string;
		firedAt: number;
		payload?: unknown;
	};

export interface ScheduleEvent {
	id: string;
	type: string;
	occurredAt?: number;
	payload?: unknown;
}

export type ScheduleReceiptStatus =
	| 'queued'
	| 'claimed'
	| 'started'
	| 'waiting'
	| 'needs_review'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'skipped'
	| 'denied';

export interface ScheduleReceipt {
	id: string;
	scheduleId: string;
	workflowId: string;
	trigger: ScheduleTrigger;
	input?: unknown;
	status: ScheduleReceiptStatus;
	runId?: string;
	previousRunId?: string;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	finishedAt?: number;
	deliveredAt?: number;
	error?: string;
	reason?: string;
}

export interface ScheduleReceiptFilter {
	scheduleId?: string;
	status?: ScheduleReceiptStatus | readonly ScheduleReceiptStatus[];
	undelivered?: boolean;
}

export interface ScheduleStore {
	loadSchedule(id: string): Promise<ScheduleRecord | null>;
	saveSchedule(schedule: ScheduleRecord): Promise<void>;
	listSchedules(): Promise<ScheduleRecord[]>;
	loadReceipt(id: string): Promise<ScheduleReceipt | null>;
	saveReceipt(receipt: ScheduleReceipt): Promise<void>;
	listReceipts(filter?: ScheduleReceiptFilter): Promise<ScheduleReceipt[]>;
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

function filterReceipts(receipts: ScheduleReceipt[], filter?: ScheduleReceiptFilter): ScheduleReceipt[] {
	if (!filter) return receipts;
	const statuses = filter.status === undefined
		? undefined
		: Array.isArray(filter.status) ? new Set(filter.status) : new Set([filter.status as ScheduleReceiptStatus]);
	return receipts.filter(receipt =>
		(filter.scheduleId === undefined || receipt.scheduleId === filter.scheduleId) &&
		(statuses === undefined || statuses.has(receipt.status)) &&
		(filter.undelivered === undefined || (receipt.deliveredAt === undefined) === filter.undelivered),
	);
}

export class InMemoryScheduleStore implements ScheduleStore {
	private readonly schedules = new Map<string, ScheduleRecord>();
	private readonly receipts = new Map<string, ScheduleReceipt>();

	async loadSchedule(id: string): Promise<ScheduleRecord | null> {
		const schedule = this.schedules.get(id);
		return schedule ? cloneJson(schedule, 'schedule') : null;
	}

	async saveSchedule(schedule: ScheduleRecord): Promise<void> {
		this.schedules.set(schedule.id, cloneJson(schedule, 'schedule'));
	}

	async listSchedules(): Promise<ScheduleRecord[]> {
		return [...this.schedules.values()]
			.map(schedule => cloneJson(schedule, 'schedule'))
			.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}

	async loadReceipt(id: string): Promise<ScheduleReceipt | null> {
		const receipt = this.receipts.get(id);
		return receipt ? cloneJson(receipt, 'schedule receipt') : null;
	}

	async saveReceipt(receipt: ScheduleReceipt): Promise<void> {
		this.receipts.set(receipt.id, cloneJson(receipt, 'schedule receipt'));
	}

	async listReceipts(filter?: ScheduleReceiptFilter): Promise<ScheduleReceipt[]> {
		return filterReceipts(
			[...this.receipts.values()].map(receipt => cloneJson(receipt, 'schedule receipt')),
			filter,
		).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}
}

const digest = (id: string) => createHash('sha256').update(id).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Atomic JSON storage for schedules and delivery receipts. Use a trusted private directory and one engine per store. */
export class FileScheduleStore implements ScheduleStore {
	private readonly root: string;

	constructor(directory: string) {
		if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('Schedule directory is required');
		this.root = resolve(directory);
	}

	private schedulePath(id: string): string {
		return join(this.root, `schedule-${digest(id)}.json`);
	}

	private receiptPath(id: string): string {
		return join(this.root, `receipt-${digest(id)}.json`);
	}

	private async checkRoot(create = false): Promise<boolean> {
		if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
		try {
			const stat = await lstat(this.root);
			if (!stat.isDirectory()) throw new Error('Unsafe schedule store directory');
			return true;
		} catch (error) {
			if (!create && missing(error)) return false;
			throw error;
		}
	}

	private async loadFile<T extends { id: string }>(path: string, id: string, label: string): Promise<T | null> {
		if (!await this.checkRoot()) return null;
		try {
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe ${label} file`);
			const record = JSON.parse(await readFile(path, 'utf8')) as T;
			if (record.id !== id) throw new Error(`${label} identity mismatch`);
			return record;
		} catch (error) {
			if (missing(error)) return null;
			throw error;
		}
	}

	private async saveFile(path: string, value: unknown): Promise<void> {
		await this.checkRoot(true);
		await writeJsonFileAtomic(path, value);
	}

	private async listFiles<T extends { id: string; createdAt: number }>(prefix: string, label: string): Promise<T[]> {
		if (!await this.checkRoot()) return [];
		const records: T[] = [];
		const pattern = new RegExp(`^${prefix}([a-f0-9]{64})\\.json$`);
		for (const name of await readdir(this.root)) {
			const match = pattern.exec(name);
			if (!match) continue;
			const path = join(this.root, name);
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe ${label} file`);
			const record = JSON.parse(await readFile(path, 'utf8')) as T;
			if (digest(record.id) !== match[1]) throw new Error(`${label} file identity mismatch`);
			records.push(record);
		}
		return records.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}

	async loadSchedule(id: string): Promise<ScheduleRecord | null> {
		return this.loadFile<ScheduleRecord>(this.schedulePath(id), id, 'schedule');
	}

	async saveSchedule(schedule: ScheduleRecord): Promise<void> {
		await this.saveFile(this.schedulePath(schedule.id), schedule);
	}

	async listSchedules(): Promise<ScheduleRecord[]> {
		return this.listFiles<ScheduleRecord>('schedule-', 'schedule');
	}

	async loadReceipt(id: string): Promise<ScheduleReceipt | null> {
		return this.loadFile<ScheduleReceipt>(this.receiptPath(id), id, 'schedule receipt');
	}

	async saveReceipt(receipt: ScheduleReceipt): Promise<void> {
		await this.saveFile(this.receiptPath(receipt.id), receipt);
	}

	async listReceipts(filter?: ScheduleReceiptFilter): Promise<ScheduleReceipt[]> {
		const receipts = await this.listFiles<ScheduleReceipt>('receipt-', 'schedule receipt');
		return filterReceipts(receipts, filter);
	}
}
