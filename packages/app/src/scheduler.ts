import { createHash, randomUUID } from 'node:crypto';
import { nextCronOccurrence, parseCron, previousCronOccurrence, validateTimeZone } from './cron.js';
import {
	InMemoryScheduleStore,
	type ScheduleDefinition,
	type ScheduleEvent,
	type ScheduleMissedRunPolicy,
	type ScheduleOverlapPolicy,
	type SchedulePolicy,
	type ScheduleReceipt,
	type ScheduleReceiptFilter,
	type ScheduleReceiptStatus,
	type ScheduleRecord,
	type ScheduleStore,
	type ScheduleTrigger,
} from './schedule-store.js';
import { WorkflowEngine, type WorkflowRun, type WorkflowRunStatus } from './workflow.js';

export type ScheduleAuthorizationDecision =
	| boolean
	| { allowed: boolean; reason?: string };

export interface ScheduleAuthorizationContext {
	schedule: ScheduleRecord;
	receipt: ScheduleReceipt;
	trigger: ScheduleTrigger;
	unattended: true;
}

export interface ScheduleInputContext {
	schedule: ScheduleRecord;
	trigger: ScheduleTrigger;
}

/** Default workflow input unless a custom `mapInput` mapper is provided. */
export interface ScheduledWorkflowInput {
	scheduleId: string;
	workflowId: string;
	workspace?: string;
	budget?: unknown;
	policy?: SchedulePolicy;
	input?: unknown;
	trigger: ScheduleTrigger;
}

export type ScheduleInputMapper = (
	context: ScheduleInputContext,
) => unknown | Promise<unknown>;

export interface ScheduleEngineOptions {
	workflows: WorkflowEngine;
	store?: ScheduleStore;
	now?: () => number;
	/** How late a due occurrence may be without being treated as missed. Defaults to 5 seconds. */
	latenessToleranceMs?: number;
	/** How often active or queued work is checked by the background worker. Defaults to 1 second. */
	pollIntervalMs?: number;
	authorize?: (
		context: ScheduleAuthorizationContext,
	) => ScheduleAuthorizationDecision | Promise<ScheduleAuthorizationDecision>;
	mapInput?: ScheduleInputMapper;
	/** Resume interrupted workflow runs when the worker starts. Defaults to true. */
	recoverWorkflows?: boolean;
}

export interface ScheduleTriggerOptions {
	id?: string;
	payload?: unknown;
	at?: number;
}

export type ScheduleReceiptListener = (receipt: ScheduleReceipt) => void;

interface Occurrence {
	scheduledFor: number;
	firedAt: number;
}

const TERMINAL_STATUSES: readonly ScheduleReceiptStatus[] = [
	'completed', 'failed', 'cancelled', 'skipped', 'denied',
];
const TERMINAL_SET = new Set<ScheduleReceiptStatus>(TERMINAL_STATUSES);
const ACTIVE_SET = new Set<ScheduleReceiptStatus>(['claimed', 'started', 'waiting', 'needs_review']);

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

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function assertNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a nonempty string`);
	return value.trim();
}

function assertTimestamp(value: number, label: string): number {
	if (!Number.isFinite(value)) throw new RangeError(`${label} must be a finite timestamp`);
	return Math.trunc(value);
}

function assertPolicy(policy: SchedulePolicy | undefined): SchedulePolicy | undefined {
	if (policy === undefined) return undefined;
	if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
		throw new TypeError('Schedule policy must be an object');
	}
	if (policy.write !== undefined && typeof policy.write !== 'boolean') throw new TypeError('Schedule policy write must be boolean');
	if (policy.network !== undefined && typeof policy.network !== 'boolean') throw new TypeError('Schedule policy network must be boolean');
	if (policy.allowUnattendedWrite !== undefined && typeof policy.allowUnattendedWrite !== 'boolean') {
		throw new TypeError('Schedule policy allowUnattendedWrite must be boolean');
	}
	if (policy.tools !== undefined) {
		if (!Array.isArray(policy.tools) || policy.tools.some(tool => typeof tool !== 'string' || !tool.trim())) {
			throw new TypeError('Schedule policy tools must contain nonempty strings');
		}
	}
	return cloneJson({
		...(policy.write !== undefined ? { write: policy.write } : {}),
		...(policy.network !== undefined ? { network: policy.network } : {}),
		...(policy.allowUnattendedWrite !== undefined ? { allowUnattendedWrite: policy.allowUnattendedWrite } : {}),
		...(policy.tools !== undefined ? { tools: [...policy.tools] } : {}),
	}, 'Schedule policy');
}

function isOverlapPolicy(value: string): value is ScheduleOverlapPolicy {
	return value === 'skip' || value === 'queue' || value === 'replace';
}

function isMissedRunPolicy(value: string): value is ScheduleMissedRunPolicy {
	return value === 'skip' || value === 'run_once' || value === 'catch_up';
}

function formatReceiptId(kind: ScheduleTrigger['kind'], scheduleId: string, discriminator: string | number): string {
	return `${kind}:${JSON.stringify([scheduleId, discriminator])}`;
}

function receiptIdFor(scheduleId: string, trigger: ScheduleTrigger): string {
	if (trigger.kind === 'cron') return formatReceiptId('cron', scheduleId, trigger.scheduledFor);
	if (trigger.kind === 'event') return formatReceiptId('event', scheduleId, trigger.eventId);
	return formatReceiptId('manual', scheduleId, trigger.triggerId);
}

function runIdFor(receiptId: string): string {
	return `scheduled-${createHash('sha256').update(receiptId).digest('hex').slice(0, 40)}`;
}

function defaultWorkflowInput(schedule: ScheduleRecord, trigger: ScheduleTrigger): ScheduledWorkflowInput {
	return cloneJson({
		scheduleId: schedule.id,
		workflowId: schedule.workflowId,
		...(schedule.workspace !== undefined ? { workspace: schedule.workspace } : {}),
		...(schedule.budget !== undefined ? { budget: schedule.budget } : {}),
		...(schedule.policy !== undefined ? { policy: schedule.policy } : {}),
		...(schedule.input !== undefined ? { input: schedule.input } : {}),
		trigger,
	} satisfies ScheduledWorkflowInput, 'Scheduled workflow input');
}

function mapWorkflowStatus(status: WorkflowRunStatus): ScheduleReceiptStatus {
	switch (status) {
		case 'pending':
		case 'running':
			return 'started';
		case 'waiting':
			return 'waiting';
		case 'needs_review':
			return 'needs_review';
		case 'completed':
			return 'completed';
		case 'failed':
			return 'failed';
		case 'cancelled':
			return 'cancelled';
	}
}

function dedupeReceipts(receipts: ScheduleReceipt[]): ScheduleReceipt[] {
	const unique = new Map<string, ScheduleReceipt>();
	for (const receipt of receipts) unique.set(receipt.id, receipt);
	return [...unique.values()];
}

export class ScheduleEngine {
	private readonly workflows: WorkflowEngine;
	private readonly store: ScheduleStore;
	private readonly now: () => number;
	private readonly latenessToleranceMs: number;
	private readonly pollIntervalMs: number;
	private readonly authorize?: ScheduleEngineOptions['authorize'];
	private readonly mapInput?: ScheduleInputMapper;
	private readonly recoverWorkflows: boolean;
	private readonly listeners = new Set<ScheduleReceiptListener>();
	private lock: Promise<void> = Promise.resolve();
	private running = false;
	private timer?: ReturnType<typeof setTimeout>;
	private timerGeneration = 0;
	private recoveryPromise?: Promise<unknown>;

	constructor(options: ScheduleEngineOptions) {
		const workflows = options?.workflows;
		if (
			!workflows ||
			typeof workflows.start !== 'function' ||
			typeof workflows.get !== 'function' ||
			typeof workflows.list !== 'function' ||
			typeof workflows.wait !== 'function' ||
			typeof workflows.cancel !== 'function' ||
			typeof workflows.recover !== 'function'
		) {
			throw new TypeError('ScheduleEngine requires a WorkflowEngine-compatible runner');
		}
		this.workflows = workflows;
		this.store = options.store ?? new InMemoryScheduleStore();
		this.now = options.now ?? Date.now;
		const tolerance = options.latenessToleranceMs ?? 5_000;
		if (!Number.isFinite(tolerance) || tolerance < 0) {
			throw new RangeError('Schedule latenessToleranceMs must be a nonnegative finite number');
		}
		this.latenessToleranceMs = tolerance;
		const poll = options.pollIntervalMs ?? 1_000;
		if (!Number.isFinite(poll) || poll <= 0) {
			throw new RangeError('Schedule pollIntervalMs must be a positive finite number');
		}
		this.pollIntervalMs = poll;
		this.authorize = options.authorize;
		this.mapInput = options.mapInput;
		this.recoverWorkflows = options.recoverWorkflows ?? true;
	}

	private exclusive<T>(operation: () => Promise<T> | T): Promise<T> {
		const next = this.lock.then(operation, operation);
		this.lock = next.then(() => undefined, () => undefined);
		return next;
	}

	onReceipt(listener: ScheduleReceiptListener): () => void {
		if (typeof listener !== 'function') throw new TypeError('Schedule receipt listener must be a function');
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private publishReceipt(receipt: ScheduleReceipt): void {
		const snapshot = cloneJson(receipt, 'schedule receipt');
		for (const listener of this.listeners) {
			try {
				listener(snapshot);
			} catch {
				// Listener failures are isolated from scheduler state.
			}
		}
	}

	private async persistReceipt(receipt: ScheduleReceipt, at: number): Promise<void> {
		receipt.updatedAt = at;
		await this.store.saveReceipt(receipt);
		this.publishReceipt(receipt);
	}

	private normalizeSchedule(definition: ScheduleDefinition, at: number): ScheduleRecord {
		if (!definition || typeof definition !== 'object') throw new TypeError('Schedule definition must be an object');
		const id = assertNonEmptyString(definition.id, 'Schedule id');
		const workflowId = assertNonEmptyString(definition.workflowId, 'Schedule workflowId');
		const timezone = definition.timezone === undefined
			? 'UTC'
			: validateTimeZone(definition.timezone);
		let cron: string | undefined;
		if (definition.cron !== undefined) {
			cron = assertNonEmptyString(definition.cron, 'Schedule cron');
			parseCron(cron, timezone);
		}
		if (definition.events !== undefined && !Array.isArray(definition.events)) {
			throw new TypeError('Schedule events must be an array');
		}
		const events = [...new Set((definition.events ?? []).map(event => assertNonEmptyString(event, 'Schedule event type')))];
		if (!cron && events.length === 0) {
			throw new TypeError('Schedule requires a cron expression, event types, or both');
		}
		const overlap = definition.overlap ?? 'skip';
		if (!isOverlapPolicy(overlap)) throw new TypeError('Schedule overlap must be skip, queue, or replace');
		const missedRuns = definition.missedRuns ?? 'skip';
		if (!isMissedRunPolicy(missedRuns)) throw new TypeError('Schedule missedRuns must be skip, run_once, or catch_up');
		const maxCatchUp = definition.maxCatchUp ?? 10;
		if (!Number.isSafeInteger(maxCatchUp) || maxCatchUp < 1 || maxCatchUp > 1000) {
			throw new RangeError('Schedule maxCatchUp must be an integer between 1 and 1000');
		}
		if (definition.paused !== undefined && typeof definition.paused !== 'boolean') {
			throw new TypeError('Schedule paused must be boolean');
		}
		const workspace = definition.workspace === undefined
			? undefined
			: assertNonEmptyString(definition.workspace, 'Schedule workspace');
		const input = cloneJson(definition.input, 'Schedule input');
		const budget = cloneJson(definition.budget, 'Schedule budget');
		const metadata = definition.metadata === undefined
			? undefined
			: cloneJson(definition.metadata, 'Schedule metadata');
		if (metadata !== undefined && (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata))) {
			throw new TypeError('Schedule metadata must be an object');
		}
		const policy = assertPolicy(definition.policy);
		return {
			id,
			workflowId,
			...(cron !== undefined ? { cron } : {}),
			timezone,
			events,
			...(input !== undefined ? { input } : {}),
			...(policy !== undefined ? { policy } : {}),
			...(workspace !== undefined ? { workspace } : {}),
			...(budget !== undefined ? { budget } : {}),
			...(metadata !== undefined ? { metadata } : {}),
			overlap,
			missedRuns,
			maxCatchUp,
			paused: definition.paused ?? false,
			...(cron ? { nextFireAt: nextCronOccurrence(cron, at, timezone) } : {}),
			createdAt: at,
			updatedAt: at,
		};
	}

	async add(definition: ScheduleDefinition): Promise<ScheduleRecord> {
		const schedule = await this.exclusive(async () => {
			const at = assertTimestamp(this.now(), 'Schedule clock');
			const record = this.normalizeSchedule(definition, at);
			if (await this.store.loadSchedule(record.id)) {
				throw new Error(`Schedule already exists: ${record.id}`);
			}
			await this.store.saveSchedule(record);
			return cloneJson(record, 'schedule');
		});
		if (this.running) void this.planNextWake();
		return schedule;
	}

	async get(id: string): Promise<ScheduleRecord | null> {
		const schedule = await this.store.loadSchedule(id);
		return schedule ? cloneJson(schedule, 'schedule') : null;
	}

	async list(): Promise<ScheduleRecord[]> {
		return (await this.store.listSchedules()).map(schedule => cloneJson(schedule, 'schedule'));
	}

	async pause(id: string): Promise<ScheduleRecord> {
		const schedule = await this.exclusive(async () => {
			const current = await this.store.loadSchedule(id);
			if (!current) throw new Error(`Schedule not found: ${id}`);
			if (!current.paused) {
				current.paused = true;
				current.updatedAt = assertTimestamp(this.now(), 'Schedule clock');
				await this.store.saveSchedule(current);
			}
			return cloneJson(current, 'schedule');
		});
		if (this.running) void this.planNextWake();
		return schedule;
	}

	async resume(id: string): Promise<ScheduleRecord> {
		const schedule = await this.exclusive(async () => {
			const current = await this.store.loadSchedule(id);
			if (!current) throw new Error(`Schedule not found: ${id}`);
			const at = assertTimestamp(this.now(), 'Schedule clock');
			let changed = false;
			if (current.paused) {
				current.paused = false;
				changed = true;
			}
			if (current.cron && current.nextFireAt === undefined) {
				current.nextFireAt = nextCronOccurrence(current.cron, at, current.timezone);
				changed = true;
			}
			if (changed) {
				current.updatedAt = at;
				await this.store.saveSchedule(current);
			}
			return cloneJson(current, 'schedule');
		});
		if (this.running) void this.planNextWake();
		return schedule;
	}

	async getReceipt(id: string): Promise<ScheduleReceipt | null> {
		const receipt = await this.store.loadReceipt(id);
		return receipt ? cloneJson(receipt, 'schedule receipt') : null;
	}

	async listReceipts(filter?: ScheduleReceiptFilter): Promise<ScheduleReceipt[]> {
		return (await this.store.listReceipts(filter)).map(receipt => cloneJson(receipt, 'schedule receipt'));
	}

	async undelivered(): Promise<ScheduleReceipt[]> {
		const receipts = await this.store.listReceipts({ undelivered: true });
		return receipts
			.filter(receipt => TERMINAL_SET.has(receipt.status))
			.map(receipt => cloneJson(receipt, 'schedule receipt'));
	}

	async claimDelivery(receiptId: string): Promise<boolean> {
		return this.exclusive(async () => {
			const receipt = await this.store.loadReceipt(receiptId);
			if (!receipt || !TERMINAL_SET.has(receipt.status) || receipt.deliveredAt !== undefined) return false;
			const at = assertTimestamp(this.now(), 'Schedule clock');
			receipt.deliveredAt = at;
			await this.persistReceipt(receipt, at);
			return true;
		});
	}

	async trigger(scheduleId: string, options: ScheduleTriggerOptions = {}): Promise<ScheduleReceipt> {
		const triggerId = options.id === undefined
			? randomUUID()
			: assertNonEmptyString(options.id, 'Manual trigger id');
		const at = options.at === undefined
			? assertTimestamp(this.now(), 'Schedule clock')
			: assertTimestamp(options.at, 'Manual trigger time');
		const payload = cloneJson(options.payload, 'Manual trigger payload');
		const receipt = await this.exclusive(async () => {
			const schedule = await this.store.loadSchedule(scheduleId);
			if (!schedule) throw new Error(`Schedule not found: ${scheduleId}`);
			const trigger: ScheduleTrigger = {
				kind: 'manual',
				triggerId,
				firedAt: at,
				...(payload !== undefined ? { payload } : {}),
			};
			const result = await this.processOccurrence(schedule, trigger, at);
			return cloneJson(result, 'schedule receipt');
		});
		if (this.running) void this.planNextWake();
		return receipt;
	}

	async emit(event: ScheduleEvent): Promise<ScheduleReceipt[]> {
		if (!event || typeof event !== 'object') throw new TypeError('Schedule event must be an object');
		const eventId = assertNonEmptyString(event.id, 'Schedule event id');
		const eventType = assertNonEmptyString(event.type, 'Schedule event type');
		const at = event.occurredAt === undefined
			? assertTimestamp(this.now(), 'Schedule clock')
			: assertTimestamp(event.occurredAt, 'Schedule event time');
		const payload = cloneJson(event.payload, 'Schedule event payload');
		const receipts = await this.exclusive(async () => {
			const schedules = await this.store.listSchedules();
			const output: ScheduleReceipt[] = [];
			for (const schedule of schedules) {
				if (schedule.paused || !schedule.events.includes(eventType)) continue;
				const trigger: ScheduleTrigger = {
					kind: 'event',
					eventId,
					eventType,
					occurredAt: at,
					...(payload !== undefined ? { payload } : {}),
				};
				output.push(await this.processOccurrence(schedule, trigger, at));
			}
			return output.map(receipt => cloneJson(receipt, 'schedule receipt'));
		});
		if (this.running) void this.planNextWake();
		return receipts;
	}

	async cancel(receiptId: string): Promise<ScheduleReceipt> {
		const receipt = await this.exclusive(async () => {
			const current = await this.store.loadReceipt(receiptId);
			if (!current) throw new Error(`Schedule receipt not found: ${receiptId}`);
			const at = assertTimestamp(this.now(), 'Schedule clock');
			const result = await this.cancelReceipt(current, at);
			return cloneJson(result, 'schedule receipt');
		});
		if (this.running) void this.planNextWake();
		return receipt;
	}

	async tick(at = assertTimestamp(this.now(), 'Schedule clock')): Promise<ScheduleReceipt[]> {
		const timestamp = assertTimestamp(at, 'Schedule tick time');
		const receipts = await this.exclusive(async () => {
			const output: ScheduleReceipt[] = [];
			output.push(...await this.syncReceipts(timestamp));
			output.push(...await this.drainQueues(timestamp));
			const schedules = await this.store.listSchedules();
			for (const schedule of schedules) {
				if (schedule.paused || !schedule.cron) continue;
				if (schedule.nextFireAt === undefined) {
					schedule.nextFireAt = nextCronOccurrence(schedule.cron, timestamp, schedule.timezone);
					schedule.updatedAt = timestamp;
					await this.store.saveSchedule(schedule);
					continue;
				}
				const plan = this.planCronOccurrences(schedule, timestamp);
				if (plan.occurrences.length === 0) {
					if (plan.nextFireAt !== schedule.nextFireAt) {
						schedule.nextFireAt = plan.nextFireAt;
						schedule.updatedAt = timestamp;
						await this.store.saveSchedule(schedule);
					}
					continue;
				}
				for (const occurrence of plan.occurrences) {
					const trigger: ScheduleTrigger = {
						kind: 'cron',
						scheduledFor: occurrence.scheduledFor,
						firedAt: occurrence.firedAt,
					};
					output.push(await this.processOccurrence(schedule, trigger, timestamp));
				}
				if (plan.nextFireAt !== schedule.nextFireAt) {
					schedule.nextFireAt = plan.nextFireAt;
					schedule.updatedAt = timestamp;
					await this.store.saveSchedule(schedule);
				}
			}
			return dedupeReceipts(output).map(receipt => cloneJson(receipt, 'schedule receipt'));
		});
		return receipts;
	}

	async wait(receiptId: string): Promise<ScheduleReceipt> {
		const receipt = await this.store.loadReceipt(receiptId);
		if (!receipt) throw new Error(`Schedule receipt not found: ${receiptId}`);
		if (receipt.runId) {
			const run = await this.workflows.get(receipt.runId);
			if (run) {
				try {
					await this.workflows.wait(receipt.runId);
				} catch {
					// The receipt reconciliation below reports terminal or missing runs.
				}
			}
		}
		return this.exclusive(async () => {
			const current = await this.store.loadReceipt(receiptId);
			if (!current) throw new Error(`Schedule receipt not found: ${receiptId}`);
			const at = assertTimestamp(this.now(), 'Schedule clock');
			const synced = await this.syncReceipt(current, at);
			return cloneJson(synced, 'schedule receipt');
		});
	}

	async start(): Promise<void> {
		if (this.running) return;
		this.running = true;
		if (this.recoverWorkflows) this.ensureWorkflowRecovery();
		try {
			await this.tick();
		} catch (error) {
			this.running = false;
			throw error;
		}
		if (this.running) await this.planNextWake();
	}

	async stop(): Promise<void> {
		this.running = false;
		this.timerGeneration += 1;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		await this.lock;
	}

	private async planNextWake(): Promise<void> {
		const generation = ++this.timerGeneration;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (!this.running) return;
		let delay: number | undefined;
		try {
			const [schedules, receipts] = await Promise.all([
				this.store.listSchedules(),
				this.store.listReceipts(),
			]);
			if (!this.running || generation !== this.timerGeneration) return;
			const pausedIds = new Set(schedules.filter(schedule => schedule.paused).map(schedule => schedule.id));
			const pending = receipts.some(receipt =>
				(receipt.status === 'queued' && !pausedIds.has(receipt.scheduleId)) ||
				ACTIVE_SET.has(receipt.status),
			);
			if (pending) {
				delay = this.pollIntervalMs;
			} else {
				const next = Math.min(
					...schedules
						.filter(schedule => !schedule.paused && schedule.nextFireAt !== undefined)
						.map(schedule => schedule.nextFireAt as number),
				);
				if (Number.isFinite(next)) delay = Math.max(0, next - this.now());
			}
		} catch {
			delay = this.pollIntervalMs;
		}
		if (delay === undefined || !this.running || generation !== this.timerGeneration) return;
		const timer = setTimeout(() => {
			if (!this.running || generation !== this.timerGeneration) return;
			this.timer = undefined;
			void this.tick()
				.catch(() => undefined)
				.finally(() => {
					if (this.running) void this.planNextWake();
				});
		}, Math.min(Math.max(0, delay), 2_147_483_647));
		timer.unref?.();
		this.timer = timer;
	}

	private planCronOccurrences(
		schedule: ScheduleRecord,
		at: number,
	): { occurrences: Occurrence[]; nextFireAt: number } {
		if (!schedule.cron || schedule.nextFireAt === undefined) return { occurrences: [], nextFireAt: at };
		const first = schedule.nextFireAt;
		if (first > at) return { occurrences: [], nextFireAt: first };
		const lateness = at - first;
		if (lateness <= this.latenessToleranceMs) {
			const occurrences: Occurrence[] = [];
			let cursor = first;
			while (cursor <= at && occurrences.length < schedule.maxCatchUp) {
				occurrences.push({ scheduledFor: cursor, firedAt: at });
				cursor = nextCronOccurrence(schedule.cron, cursor, schedule.timezone);
			}
			if (cursor <= at) cursor = nextCronOccurrence(schedule.cron, at, schedule.timezone);
			return { occurrences, nextFireAt: cursor };
		}
		const nextAfterNow = nextCronOccurrence(schedule.cron, at, schedule.timezone);
		if (schedule.missedRuns === 'skip') {
			return { occurrences: [], nextFireAt: nextAfterNow };
		}
		if (schedule.missedRuns === 'run_once') {
			const latest = previousCronOccurrence(schedule.cron, at, schedule.timezone);
			if (latest < first) return { occurrences: [], nextFireAt: nextAfterNow };
			return {
				occurrences: [{ scheduledFor: latest, firedAt: at }],
				nextFireAt: nextAfterNow,
			};
		}
		const occurrences: Occurrence[] = [];
		let cursor = at;
		for (let index = 0; index < schedule.maxCatchUp; index++) {
			const previous = previousCronOccurrence(schedule.cron, cursor, schedule.timezone);
			if (previous < first) break;
			occurrences.push({ scheduledFor: previous, firedAt: at });
			cursor = previous - 1;
		}
		occurrences.reverse();
		return { occurrences, nextFireAt: nextAfterNow };
	}

	private async processOccurrence(
		schedule: ScheduleRecord,
		trigger: ScheduleTrigger,
		at: number,
	): Promise<ScheduleReceipt> {
		const receiptId = receiptIdFor(schedule.id, trigger);
		const existing = await this.store.loadReceipt(receiptId);
		if (existing) {
			if (existing.status === 'claimed' && existing.runId) {
				const run = await this.workflows.get(existing.runId);
				if (run) return this.applyWorkflowRun(existing, run, at);
				return this.startClaimedReceipt(existing, at);
			}
			return this.syncReceipt(existing, at);
		}

		if (!schedule.paused || trigger.kind === 'manual') {
			await this.drainQueueForSchedule(schedule, at);
		}

		const base: ScheduleReceipt = {
			id: receiptId,
			scheduleId: schedule.id,
			workflowId: schedule.workflowId,
			trigger: cloneJson(trigger, 'Schedule trigger'),
			status: 'claimed',
			createdAt: at,
			updatedAt: at,
		};

		let input: unknown;
		try {
			if (this.mapInput) {
				input = await this.mapInput({
					schedule: cloneJson(schedule, 'schedule'),
					trigger: cloneJson(trigger, 'Schedule trigger'),
				});
			} else {
				input = defaultWorkflowInput(schedule, trigger);
			}
			input = cloneJson(input, 'Scheduled workflow input');
		} catch (error) {
			base.status = 'failed';
			base.finishedAt = at;
			base.error = `Scheduled input mapping failed: ${errorMessage(error)}`;
			await this.persistReceipt(base, at);
			return cloneJson(base, 'schedule receipt');
		}
		if (input !== undefined) base.input = input;

		const authorization = await this.checkAuthorization(schedule, base, trigger);
		if (authorization.error !== undefined) {
			base.status = 'failed';
			base.finishedAt = at;
			base.error = `Schedule authorization failed: ${authorization.error}`;
			await this.persistReceipt(base, at);
			return cloneJson(base, 'schedule receipt');
		}
		if (!authorization.allowed) {
			base.status = 'denied';
			base.finishedAt = at;
			base.reason = authorization.reason ?? 'Schedule denied by authorization policy';
			await this.persistReceipt(base, at);
			return cloneJson(base, 'schedule receipt');
		}

		const blocking = await this.blockingReceipts(schedule.id, at);
		if (blocking.length > 0) {
			if (schedule.overlap === 'skip') {
				base.status = 'skipped';
				base.finishedAt = at;
				base.reason = 'Overlapped by an active run';
				if (blocking[0].runId) base.previousRunId = blocking[0].runId;
				await this.persistReceipt(base, at);
				return cloneJson(base, 'schedule receipt');
			}
			if (schedule.overlap === 'queue') {
				base.status = 'queued';
				await this.persistReceipt(base, at);
				return cloneJson(base, 'schedule receipt');
			}
			for (const previous of blocking) await this.cancelReceipt(previous, at);
			const remaining = await this.blockingReceipts(schedule.id, at);
			if (remaining.length > 0) {
				base.status = 'skipped';
				base.finishedAt = at;
				base.reason = 'Unable to replace an active run';
				if (remaining[0].runId) base.previousRunId = remaining[0].runId;
				await this.persistReceipt(base, at);
				return cloneJson(base, 'schedule receipt');
			}
		}

		base.runId = runIdFor(receiptId);
		await this.persistReceipt(base, at);
		return this.startClaimedReceipt(base, at);
	}

	private async checkAuthorization(
		schedule: ScheduleRecord,
		receipt: ScheduleReceipt,
		trigger: ScheduleTrigger,
	): Promise<{ allowed: boolean; reason?: string; error?: string }> {
		if (schedule.policy?.write && schedule.policy.allowUnattendedWrite !== true) {
			return { allowed: false, reason: 'Unattended write access is disabled by default' };
		}
		if (!this.authorize) return { allowed: true };
		try {
			const decision = await this.authorize({
				schedule: cloneJson(schedule, 'schedule'),
				receipt: cloneJson(receipt, 'schedule receipt'),
				trigger: cloneJson(trigger, 'Schedule trigger'),
				unattended: true,
			});
			if (typeof decision === 'boolean') return { allowed: decision };
			if (!decision || typeof decision.allowed !== 'boolean') {
				return { allowed: false, error: 'Authorizer must return a boolean or { allowed, reason }' };
			}
			return {
				allowed: decision.allowed,
				...(decision.reason !== undefined ? { reason: decision.reason } : {}),
			};
		} catch (error) {
			return { allowed: false, error: errorMessage(error) };
		}
	}

	private async startClaimedReceipt(receipt: ScheduleReceipt, at: number): Promise<ScheduleReceipt> {
		if (receipt.status !== 'claimed') return cloneJson(receipt, 'schedule receipt');
		if (!receipt.runId) {
			receipt.runId = runIdFor(receipt.id);
		}
		let run = await this.workflows.get(receipt.runId);
		if (!run) {
			try {
				const handle = await this.workflows.start(receipt.workflowId, receipt.input, { id: receipt.runId });
				void handle.wait().catch(() => undefined);
				run = await this.workflows.get(receipt.runId);
			} catch (error) {
				run = await this.workflows.get(receipt.runId);
				if (!run) {
					receipt.status = 'failed';
					receipt.finishedAt = at;
					receipt.error = `Unable to start scheduled workflow: ${errorMessage(error)}`;
					await this.persistReceipt(receipt, at);
					return cloneJson(receipt, 'schedule receipt');
				}
			}
		}
		if (!run) {
			receipt.status = 'failed';
			receipt.finishedAt = at;
			receipt.error = 'Scheduled workflow run was not persisted';
			await this.persistReceipt(receipt, at);
			return cloneJson(receipt, 'schedule receipt');
		}
		return this.applyWorkflowRun(receipt, run, at);
	}

	private async applyWorkflowRun(receipt: ScheduleReceipt, run: WorkflowRun, at: number): Promise<ScheduleReceipt> {
		const status = mapWorkflowStatus(run.status);
		if (run.status === 'pending' || run.status === 'running') this.ensureWorkflowRecovery();
		let changed = false;
		if (receipt.status !== status) {
			receipt.status = status;
			changed = true;
		}
		if (receipt.startedAt === undefined) {
			receipt.startedAt = run.createdAt;
			changed = true;
		}
		if (TERMINAL_SET.has(status)) {
			const finishedAt = run.finishedAt ?? at;
			if (receipt.finishedAt !== finishedAt) {
				receipt.finishedAt = finishedAt;
				changed = true;
			}
			if ((status === 'failed' || status === 'cancelled') && run.error && receipt.error !== run.error) {
				receipt.error = run.error;
				changed = true;
			}
		} else if (status === 'needs_review' && run.error && receipt.error !== run.error) {
			receipt.error = run.error;
			changed = true;
		}
		if (changed) await this.persistReceipt(receipt, at);
		return cloneJson(receipt, 'schedule receipt');
	}

	private ensureWorkflowRecovery(): void {
		if (!this.recoverWorkflows || this.recoveryPromise) return;
		const recovery: Promise<void> = this.workflows.recover()
			.then(() => undefined, () => undefined)
			.finally(() => {
				if (this.recoveryPromise === recovery) this.recoveryPromise = undefined;
			});
		this.recoveryPromise = recovery;
	}

	private async syncReceipt(receipt: ScheduleReceipt, at: number): Promise<ScheduleReceipt> {
		if (TERMINAL_SET.has(receipt.status) || receipt.status === 'queued') {
			return cloneJson(receipt, 'schedule receipt');
		}
		if (receipt.status === 'claimed' && receipt.runId) {
			const run = await this.workflows.get(receipt.runId);
			if (run) return this.applyWorkflowRun(receipt, run, at);
			return this.startClaimedReceipt(receipt, at);
		}
		if (receipt.runId) {
			const run = await this.workflows.get(receipt.runId);
			if (run) return this.applyWorkflowRun(receipt, run, at);
			receipt.status = 'failed';
			receipt.finishedAt = receipt.finishedAt ?? at;
			receipt.error = 'Scheduled workflow run not found';
			await this.persistReceipt(receipt, at);
			return cloneJson(receipt, 'schedule receipt');
		}
		receipt.status = 'failed';
		receipt.finishedAt = receipt.finishedAt ?? at;
		receipt.error = 'Schedule receipt has no workflow run id';
		await this.persistReceipt(receipt, at);
		return cloneJson(receipt, 'schedule receipt');
	}

	private async syncReceipts(at: number): Promise<ScheduleReceipt[]> {
		const receipts = await this.store.listReceipts();
		const output: ScheduleReceipt[] = [];
		for (const receipt of receipts) {
			if (TERMINAL_SET.has(receipt.status) || receipt.status === 'queued') continue;
			output.push(await this.syncReceipt(receipt, at));
		}
		return output;
	}

	private async blockingReceipts(scheduleId: string, at: number): Promise<ScheduleReceipt[]> {
		const receipts = await this.store.listReceipts({ scheduleId });
		const blocking: ScheduleReceipt[] = [];
		for (const receipt of receipts) {
			if (TERMINAL_SET.has(receipt.status)) continue;
			const synced = await this.syncReceipt(receipt, at);
			if (!TERMINAL_SET.has(synced.status)) blocking.push(synced);
		}
		return blocking.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}

	private async cancelReceipt(receipt: ScheduleReceipt, at: number): Promise<ScheduleReceipt> {
		if (TERMINAL_SET.has(receipt.status)) return cloneJson(receipt, 'schedule receipt');
		if (receipt.runId) {
			const run = await this.workflows.get(receipt.runId);
			if (run) {
				const cancelled = await this.workflows.cancel(receipt.runId);
				return this.applyWorkflowRun(receipt, cancelled, at);
			}
		}
		receipt.status = 'cancelled';
		receipt.finishedAt = receipt.finishedAt ?? at;
		receipt.error = receipt.error ?? 'Schedule run cancelled';
		await this.persistReceipt(receipt, at);
		return cloneJson(receipt, 'schedule receipt');
	}

	private async drainQueues(at: number): Promise<ScheduleReceipt[]> {
		const schedules = await this.store.listSchedules();
		const output: ScheduleReceipt[] = [];
		for (const schedule of schedules) {
			if (schedule.paused) continue;
			output.push(...await this.drainQueueForSchedule(schedule, at));
		}
		return output;
	}

	private async drainQueueForSchedule(schedule: ScheduleRecord, at: number): Promise<ScheduleReceipt[]> {
		if (schedule.paused) return [];
		const receipts = await this.store.listReceipts({ scheduleId: schedule.id });
		for (const receipt of receipts) {
			if (TERMINAL_SET.has(receipt.status) || receipt.status === 'queued') continue;
			const synced = await this.syncReceipt(receipt, at);
			if (!TERMINAL_SET.has(synced.status)) return [];
		}
		const queued = receipts
			.filter(receipt => receipt.status === 'queued')
			.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
		const next = queued[0];
		if (!next) return [];
		const current = await this.store.loadReceipt(next.id);
		if (!current || current.status !== 'queued') return [];
		const authorization = await this.checkAuthorization(schedule, current, current.trigger);
		if (authorization.error !== undefined) {
			current.status = 'failed';
			current.finishedAt = at;
			current.error = `Schedule authorization failed: ${authorization.error}`;
			await this.persistReceipt(current, at);
			return [cloneJson(current, 'schedule receipt')];
		}
		if (!authorization.allowed) {
			current.status = 'denied';
			current.finishedAt = at;
			current.reason = authorization.reason ?? 'Schedule denied by authorization policy';
			await this.persistReceipt(current, at);
			return [cloneJson(current, 'schedule receipt')];
		}
		current.runId = runIdFor(current.id);
		current.status = 'claimed';
		await this.persistReceipt(current, at);
		return [await this.startClaimedReceipt(current, at)];
	}
}

export {
	FileScheduleStore,
	InMemoryScheduleStore,
} from './schedule-store.js';

export type {
	ScheduleDefinition,
	ScheduleEvent,
	ScheduleMissedRunPolicy,
	ScheduleOverlapPolicy,
	SchedulePolicy,
	ScheduleReceipt,
	ScheduleReceiptFilter,
	ScheduleReceiptStatus,
	ScheduleRecord,
	ScheduleStore,
	ScheduleTrigger,
} from './schedule-store.js';
