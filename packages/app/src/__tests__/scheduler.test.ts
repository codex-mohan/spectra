import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	FileScheduleStore,
	FileWorkflowStore,
	InMemoryScheduleStore,
	InMemoryWorkflowStore,
	ScheduleEngine,
	WorkflowEngine,
	nextCronOccurrence,
	parseCron,
	previousCronOccurrence,
	type ScheduleReceipt,
	type ScheduleTrigger,
	type WorkflowRun,
} from '../index.js';

const utc = (day: number, hour: number, minute = 0, second = 0): number =>
	Date.UTC(2026, 0, day, hour, minute, second);

function triggerOf(receipt: ScheduleReceipt): ScheduleTrigger {
	return receipt.trigger;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error(`Condition was not met within ${timeoutMs}ms`);
}

function blockingWorkflow(id: string): { workflows: WorkflowEngine; starts: () => number } {
	const workflows = new WorkflowEngine();
	let starts = 0;
	workflows.register({
		id,
		steps: [{
			kind: 'task',
			id: 'wait',
			idempotency: 'safe',
			run: context => {
				starts += 1;
				return new Promise<never>((_resolve, reject) => {
					const signal = context.signal;
					if (signal?.aborted) {
						reject(signal.reason);
						return;
					}
					signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
				});
			},
		}],
	});
	return { workflows, starts: () => starts };
}

describe('cron scheduling', () => {
	it('parses cron fields and applies weekday, month, and OR day semantics', () => {
		const parsed = parseCron('*/15 9-17 * JAN,MAR MON-FRI', 'UTC');
		expect(parsed.minutes).toEqual([0, 15, 30, 45]);
		expect(parsed.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
		expect(parsed.months).toEqual([1, 3]);
		expect(parsed.daysOfWeek).toEqual([1, 2, 3, 4, 5]);

		expect(nextCronOccurrence('0 9 * * MON-FRI', Date.UTC(2026, 0, 2, 9), 'UTC'))
			.toBe(Date.UTC(2026, 0, 5, 9));
		expect(previousCronOccurrence('0 9 * * MON-FRI', Date.UTC(2026, 0, 6, 8), 'UTC'))
			.toBe(Date.UTC(2026, 0, 5, 9));

		// A restricted day-of-month and weekday match when either side matches.
		expect(nextCronOccurrence('0 0 1 * MON', Date.UTC(2026, 0, 1, 0), 'UTC'))
			.toBe(Date.UTC(2026, 0, 5, 0));
		expect(nextCronOccurrence('0 0 1 * MON', Date.UTC(2026, 0, 31, 0), 'UTC'))
			.toBe(Date.UTC(2026, 1, 1, 0));

		expect(() => parseCron('* * * *')).toThrow(/five fields/);
		expect(() => parseCron('61 * * * *', 'UTC')).toThrow(/between 0 and 59/);
		expect(() => parseCron('* * * * *', 'Not/A_Zone')).toThrow(/time zone/);
	});

	it('handles DST gaps and repeated local times', () => {
		const newYork = 'America/New_York';
		expect(nextCronOccurrence('30 2 * * *', Date.UTC(2026, 2, 8, 0), newYork))
			.toBe(Date.UTC(2026, 2, 9, 6, 30));

		const first = nextCronOccurrence('30 1 * * *', Date.UTC(2026, 10, 1, 0), newYork);
		const second = nextCronOccurrence('30 1 * * *', first, newYork);
		expect(first).toBe(Date.UTC(2026, 10, 1, 5, 30));
		expect(second).toBe(Date.UTC(2026, 10, 1, 6, 30));
		expect(previousCronOccurrence('30 1 * * *', Date.UTC(2026, 10, 1, 7), newYork))
			.toBe(Date.UTC(2026, 10, 1, 6, 30));
	});
});

describe('ScheduleEngine', () => {
	it('runs cron schedules as durable workflows and persists the next fire time', async () => {
		let now = utc(5, 9, 59);
		const workflows = new WorkflowEngine();
		const inputs: unknown[] = [];
		workflows.register({
			id: 'daily',
			steps: [{
				kind: 'task',
				id: 'record',
				idempotency: 'safe',
				run: context => {
					inputs.push(context.input);
					return { recorded: true };
				},
			}],
		});
		const store = new InMemoryScheduleStore();
		const scheduler = new ScheduleEngine({ workflows, store, now: () => now });
		const schedule = await scheduler.add({
			id: 'daily-schedule',
			workflowId: 'daily',
			cron: '0 10 * * *',
			timezone: 'UTC',
			input: { source: 'cron' },
		});
		expect(schedule.nextFireAt).toBe(utc(5, 10));

		now = utc(5, 10, 0, 1);
		const receipts = await scheduler.tick(now);
		const receipt = receipts.find(entry => entry.trigger.kind === 'cron');
		expect(receipt?.status).toBe('started');
		expect(receipt?.runId).toBeTruthy();

		const completed = await scheduler.wait(receipt!.id);
		expect(completed.status).toBe('completed');
		expect((await scheduler.get('daily-schedule'))?.nextFireAt).toBe(utc(6, 10));
		expect(inputs).toHaveLength(1);
		expect(inputs[0]).toMatchObject({
			scheduleId: 'daily-schedule',
			input: { source: 'cron' },
			trigger: {
				kind: 'cron',
				scheduledFor: utc(5, 10),
			},
		});
	});

	it('applies skip, run-once, and bounded catch-up missed-run policies', async () => {
		let now = utc(5, 9, 59);
		const workflows = new WorkflowEngine();
		const started: number[] = [];
		workflows.register({
			id: 'missed',
			steps: [{
				kind: 'task',
				id: 'record',
				idempotency: 'safe',
				run: context => {
					const trigger = (context.input as { trigger: ScheduleTrigger }).trigger;
					if (trigger.kind === 'cron') started.push(trigger.scheduledFor);
					if (
						(context.input as { scheduleId: string }).scheduleId === 'catch-up-schedule' &&
						trigger.kind === 'cron' &&
						trigger.scheduledFor < utc(5, 10, 5)
					) {
						return new Promise<never>((_resolve, reject) => {
							const signal = context.signal;
							if (signal?.aborted) reject(signal.reason);
							else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
						});
					}
					return trigger.kind === 'cron' ? trigger.scheduledFor : null;
				},
			}],
		});
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => now,
			latenessToleranceMs: 1_000,
		});
		await scheduler.add({
			id: 'skip-schedule',
			workflowId: 'missed',
			cron: '* * * * *',
			missedRuns: 'skip',
		});
		await scheduler.add({
			id: 'once-schedule',
			workflowId: 'missed',
			cron: '* * * * *',
			missedRuns: 'run_once',
		});
		await scheduler.add({
			id: 'catch-up-schedule',
			workflowId: 'missed',
			cron: '* * * * *',
			missedRuns: 'catch_up',
			maxCatchUp: 3,
			overlap: 'queue',
		});

		now = utc(5, 10, 5, 30);
		const receipts = await scheduler.tick(now);
		const bySchedule = (id: string) => receipts.filter(receipt => receipt.scheduleId === id);

		expect(bySchedule('skip-schedule')).toHaveLength(0);
		expect((await scheduler.get('skip-schedule'))?.nextFireAt).toBe(utc(5, 10, 6));

		const onceReceipts = bySchedule('once-schedule');
		expect(onceReceipts).toHaveLength(1);
		expect(triggerOf(onceReceipts[0]!)).toMatchObject({
			kind: 'cron',
			scheduledFor: utc(5, 10, 5),
		});
		expect((await scheduler.wait(onceReceipts[0]!.id)).status).toBe('completed');

		const catchUpReceipts = bySchedule('catch-up-schedule');
		expect(catchUpReceipts).toHaveLength(3);
		expect(catchUpReceipts.map(receipt => {
			const trigger = triggerOf(receipt);
			return trigger.kind === 'cron' ? trigger.scheduledFor : 0;
		}).sort((a, b) => a - b)).toEqual([utc(5, 10, 3), utc(5, 10, 4), utc(5, 10, 5)]);
		expect((await scheduler.get('catch-up-schedule'))?.nextFireAt).toBe(utc(5, 10, 6));
		const activeCatchUp = catchUpReceipts.find(receipt => receipt.status === 'started');
		expect(activeCatchUp).toBeDefined();
		await scheduler.cancel(activeCatchUp!.id);
		expect(started).toEqual(expect.arrayContaining([utc(5, 10, 3), utc(5, 10, 5)]));
	});

	it('enforces skip, queue, and replace overlap policies', async () => {
		const minute = (value: number, second = 0) => Date.UTC(2026, 0, 5, 10, value, second);
		let now = Date.UTC(2026, 0, 5, 9, 59);

		{
			const { workflows, starts } = blockingWorkflow('overlap-skip');
			const scheduler = new ScheduleEngine({
				workflows,
				store: new InMemoryScheduleStore(),
				now: () => now,
			});
			await scheduler.add({
				id: 'skip-overlap',
				workflowId: 'overlap-skip',
				cron: '* * * * *',
				overlap: 'skip',
			});
			now = minute(0);
			await scheduler.tick(now);
			now = minute(1);
			await scheduler.tick(now);
			const receipts = await scheduler.listReceipts({ scheduleId: 'skip-overlap' });
			expect(receipts).toHaveLength(2);
			expect(receipts[0]?.status).toBe('started');
			expect(receipts[1]).toMatchObject({ status: 'skipped', reason: 'Overlapped by an active run' });
			expect(starts()).toBe(1);
			await scheduler.cancel(receipts[0]!.id);
		}

		{
			const { workflows, starts } = blockingWorkflow('overlap-queue');
			const scheduler = new ScheduleEngine({
				workflows,
				store: new InMemoryScheduleStore(),
				now: () => now,
			});
			now = Date.UTC(2026, 0, 5, 9, 59);
			await scheduler.add({
				id: 'queue-overlap',
				workflowId: 'overlap-queue',
				cron: '* * * * *',
				overlap: 'queue',
			});
			now = minute(0);
			const firstTick = await scheduler.tick(now);
			const first = firstTick.find(receipt => receipt.status === 'started')!;
			now = minute(1);
			const secondTick = await scheduler.tick(now);
			const queued = secondTick.find(receipt => receipt.status === 'queued')!;
			expect(queued).toBeDefined();
			expect(starts()).toBe(1);

			now = minute(2);
			const thirdTick = await scheduler.tick(now);
			const thirdQueued = thirdTick.find(receipt => receipt.status === 'queued' && receipt.id !== queued.id)!;
			expect(thirdQueued).toBeDefined();

			await scheduler.cancel(first.id);
			now = minute(2, 30);
			const drained = await scheduler.tick(now);
			const queuedStarted = drained.find(receipt => receipt.id === queued.id);
			expect(queuedStarted?.status).toBe('started');
			expect(starts()).toBe(2);

			await scheduler.cancel(queued.id);
			await scheduler.cancel(thirdQueued.id);
			now = minute(2, 45);
			await scheduler.tick(now);
			expect(starts()).toBe(2);
		}

		{
			const { workflows, starts } = blockingWorkflow('overlap-replace');
			const scheduler = new ScheduleEngine({
				workflows,
				store: new InMemoryScheduleStore(),
				now: () => now,
			});
			now = Date.UTC(2026, 0, 5, 9, 59);
			await scheduler.add({
				id: 'replace-overlap',
				workflowId: 'overlap-replace',
				cron: '* * * * *',
				overlap: 'replace',
			});
			now = minute(0);
			await scheduler.tick(now);
			now = minute(1);
			await scheduler.tick(now);
			const receipts = await scheduler.listReceipts({ scheduleId: 'replace-overlap' });
			expect(receipts).toHaveLength(2);
			expect(receipts[0]?.status).toBe('cancelled');
			expect(receipts[1]?.status).toBe('started');
			expect(starts()).toBe(2);
			expect((await workflows.get(receipts[0]!.runId!))?.status).toBe('cancelled');
			await scheduler.cancel(receipts[1]!.id);
		}
	});

	it('deduplicates event and manual triggers and claims delivery once', async () => {
		const now = utc(5, 10);
		const workflows = new WorkflowEngine();
		let runs = 0;
		workflows.register({
			id: 'events',
			steps: [{
				kind: 'task',
				id: 'record',
				idempotency: 'safe',
				run: context => {
					runs += 1;
					return (context.input as { trigger: ScheduleTrigger }).trigger;
				},
			}],
		});
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => now,
		});
		await scheduler.add({
			id: 'build-events',
			workflowId: 'events',
			events: ['build.finished'],
			input: { pipeline: 'ci' },
		});

		const first = await scheduler.emit({
			id: 'evt-1',
			type: 'build.finished',
			occurredAt: now,
			payload: { branch: 'main' },
		});
		expect(first).toHaveLength(1);
		expect(first[0]?.status).toBe('started');
		const completed = await scheduler.wait(first[0]!.id);
		expect(completed.status).toBe('completed');
		expect(runs).toBe(1);

		const duplicate = await scheduler.emit({
			id: 'evt-1',
			type: 'build.finished',
			occurredAt: now + 100,
			payload: { branch: 'ignored' },
		});
		expect(duplicate[0]?.id).toBe(first[0]?.id);
		expect(duplicate[0]?.status).toBe('completed');
		expect(runs).toBe(1);

		expect(await scheduler.emit({ id: 'evt-other', type: 'other', occurredAt: now })).toEqual([]);
		expect(await scheduler.undelivered()).toHaveLength(1);
		expect(await scheduler.claimDelivery(completed.id)).toBe(true);
		expect(await scheduler.claimDelivery(completed.id)).toBe(false);
		expect(await scheduler.undelivered()).toHaveLength(0);

		const manual = await scheduler.trigger('build-events', {
			id: 'manual-1',
			at: now + 50,
			payload: { reason: 'retry' },
		});
		expect(manual.status).toBe('started');
		expect((await scheduler.wait(manual.id)).status).toBe('completed');
		expect(runs).toBe(2);
		const duplicateManual = await scheduler.trigger('build-events', {
			id: 'manual-1',
			at: now + 100,
			payload: { reason: 'ignored' },
		});
		expect(duplicateManual.id).toBe(manual.id);
		expect(duplicateManual.status).toBe('completed');
		expect(runs).toBe(2);
		expect((await workflows.get(manual.runId!))?.output).toMatchObject({
			kind: 'manual',
			triggerId: 'manual-1',
			payload: { reason: 'retry' },
		});
	});

	it('maps workflow failures to failed receipts without replaying them', async () => {
		const now = utc(5, 10);
		const workflows = new WorkflowEngine();
		let runs = 0;
		workflows.register({
			id: 'failing-schedule',
			steps: [{
				kind: 'task',
				id: 'boom',
				idempotency: 'safe',
				run: () => {
					runs += 1;
					throw new Error('scheduled boom');
				},
			}],
		});
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => now,
		});
		await scheduler.add({
			id: 'failure-events',
			workflowId: 'failing-schedule',
			events: ['go'],
		});
		const receipt = (await scheduler.emit({ id: 'failure-1', type: 'go', occurredAt: now }))[0]!;
		const failed = await scheduler.wait(receipt.id);
		expect(failed.status).toBe('failed');
		expect(failed.error).toContain('scheduled boom');
		expect(failed.finishedAt).toBeTypeOf('number');
		expect(runs).toBe(1);

		const duplicate = (await scheduler.emit({ id: 'failure-1', type: 'go', occurredAt: now }))[0]!;
		expect(duplicate.status).toBe('failed');
		expect(runs).toBe(1);
	});

	it('enforces unattended write policy and custom authorization', async () => {
		const now = utc(5, 10);
		const workflows = new WorkflowEngine();
		const executed: string[] = [];
		workflows.register({
			id: 'authorization',
			steps: [{
				kind: 'task',
				id: 'work',
				idempotency: 'safe',
				run: context => {
					executed.push((context.input as { scheduleId: string }).scheduleId);
					return 'ok';
				},
			}],
		});
		const authorizedIds: string[] = [];
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => now,
			authorize: context => {
				authorizedIds.push(context.schedule.id);
				expect(context.unattended).toBe(true);
				if (context.schedule.id === 'denied-by-host') return { allowed: false, reason: 'outside allowed workspace' };
				return true;
			},
		});
		await scheduler.add({
			id: 'write-default',
			workflowId: 'authorization',
			events: ['run'],
			policy: { write: true },
		});
		await scheduler.add({
			id: 'denied-by-host',
			workflowId: 'authorization',
			events: ['run'],
		});
		await scheduler.add({
			id: 'write-allowed',
			workflowId: 'authorization',
			events: ['run'],
			policy: { write: true, allowUnattendedWrite: true },
			workspace: '/workspace/project',
			budget: { maxTokens: 1_000 },
		});

		const receipts = await scheduler.emit({ id: 'evt-auth', type: 'run', occurredAt: now });
		const bySchedule = new Map(receipts.map(receipt => [receipt.scheduleId, receipt]));
		expect(bySchedule.get('write-default')).toMatchObject({
			status: 'denied',
			reason: 'Unattended write access is disabled by default',
		});
		expect(bySchedule.get('write-default')?.runId).toBeUndefined();
		expect(bySchedule.get('denied-by-host')).toMatchObject({
			status: 'denied',
			reason: 'outside allowed workspace',
		});
		const allowed = bySchedule.get('write-allowed')!;
		expect(allowed.status).toBe('started');
		expect((await scheduler.wait(allowed.id)).status).toBe('completed');
		expect(executed).toEqual(['write-allowed']);
		expect(authorizedIds).not.toContain('write-default');
		expect(authorizedIds).toEqual(expect.arrayContaining(['denied-by-host', 'write-allowed']));
		expect((await workflows.list()).map(run => run.status)).toEqual(['completed']);
		expect((await workflows.get(allowed.runId!))?.input).toMatchObject({
			workspace: '/workspace/project',
			budget: { maxTokens: 1_000 },
			policy: { write: true, allowUnattendedWrite: true },
		});
	});

	it('rechecks authorization before starting queued work', async () => {
		let now = utc(5, 9, 59);
		const { workflows, starts } = blockingWorkflow('queued-authorization');
		let allowed = true;
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => now,
			authorize: () => ({ allowed, reason: 'permission revoked' }),
		});
		await scheduler.add({
			id: 'queued-authorization-schedule',
			workflowId: 'queued-authorization',
			events: ['go'],
			overlap: 'queue',
		});
		now = utc(5, 10);
		const first = (await scheduler.emit({ id: 'evt-a', type: 'go', occurredAt: now }))[0]!;
		expect(first.status).toBe('started');
		const queued = (await scheduler.emit({ id: 'evt-b', type: 'go', occurredAt: now }))[0]!;
		expect(queued.status).toBe('queued');

		allowed = false;
		await scheduler.cancel(first.id);
		now += 1_000;
		const drained = await scheduler.tick(now);
		expect(drained.find(receipt => receipt.id === queued.id)).toMatchObject({
			status: 'denied',
			reason: 'permission revoked',
		});
		expect(starts()).toBe(1);
	});

	it('persists schedules and receipts across restarts and resumes missed work', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'spectra-schedule-'));
		const workflowDirectory = join(directory, 'workflows');
		const scheduleDirectory = join(directory, 'schedules');
		try {
			let now = utc(5, 9, 59);
			let runs = 0;
			const workflows1 = new WorkflowEngine({ store: new FileWorkflowStore(workflowDirectory) });
			workflows1.register({
				id: 'durable-schedule',
				steps: [{
					kind: 'task',
					id: 'work',
					idempotency: 'safe',
					run: () => {
						runs += 1;
						return 'done';
					},
				}],
			});
			const scheduler1 = new ScheduleEngine({
				workflows: workflows1,
				store: new FileScheduleStore(scheduleDirectory),
				now: () => now,
			});
			await scheduler1.add({
				id: 'persistent-daily',
				workflowId: 'durable-schedule',
				cron: '0 10 * * *',
				missedRuns: 'run_once',
			});

			// Simulate downtime across the 10:00 occurrence and a fresh process.
			now = utc(5, 10, 5);
			const workflows2 = new WorkflowEngine({ store: new FileWorkflowStore(workflowDirectory) });
			workflows2.register({
				id: 'durable-schedule',
				steps: [{
					kind: 'task',
					id: 'work',
					idempotency: 'safe',
					run: () => {
						runs += 1;
						return 'done';
					},
				}],
			});
			const store2 = new FileScheduleStore(scheduleDirectory);
			const scheduler2 = new ScheduleEngine({ workflows: workflows2, store: store2, now: () => now });
			const ticked = await scheduler2.tick(now);
			const receipt = ticked.find(entry => entry.trigger.kind === 'cron');
			expect(receipt).toBeDefined();
			expect((await scheduler2.wait(receipt!.id)).status).toBe('completed');
			expect(runs).toBe(1);
			expect((await workflows2.list()).filter(run => run.status === 'completed')).toHaveLength(1);

			// Simulate a crash after the workflow completed but before the receipt was updated.
			const stale = await store2.loadReceipt(receipt!.id);
			expect(stale).not.toBeNull();
			await store2.saveReceipt({
				...stale!,
				status: 'claimed',
				finishedAt: undefined,
				error: undefined,
			});
			now = utc(5, 10, 5, 30);
			const workflows3 = new WorkflowEngine({ store: new FileWorkflowStore(workflowDirectory) });
			workflows3.register({
				id: 'durable-schedule',
				steps: [{
					kind: 'task',
					id: 'work',
					idempotency: 'safe',
					run: () => {
						runs += 1;
						return 'done';
					},
				}],
			});
			const scheduler3 = new ScheduleEngine({
				workflows: workflows3,
				store: new FileScheduleStore(scheduleDirectory),
				now: () => now,
			});
			await scheduler3.tick(now);
			expect(runs).toBe(1);
			expect((await scheduler3.getReceipt(receipt!.id))?.status).toBe('completed');
			expect((await workflows3.list()).filter(run => run.id === receipt!.runId)).toHaveLength(1);

			// The next day's occurrence still fires after reconciliation.
			now = utc(6, 10, 5, 30);
			const next = await scheduler3.tick(now);
			const nextReceipt = next.find(entry => entry.trigger.kind === 'cron');
			expect(nextReceipt).toBeDefined();
			const nextCompleted = await scheduler3.wait(nextReceipt!.id);
			expect(nextCompleted.status, nextCompleted.error).toBe('completed');
			expect(runs).toBe(2);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('recovers an in-flight scheduled workflow after a process restart', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'spectra-schedule-recovery-'));
		const workflowDirectory = join(directory, 'workflows');
		const scheduleDirectory = join(directory, 'schedules');
		try {
			const now = utc(5, 10);
			const workflows1 = new WorkflowEngine({ store: new FileWorkflowStore(workflowDirectory) });
			workflows1.register({
				id: 'recoverable-schedule',
				steps: [{
					kind: 'task',
					id: 'work',
					idempotency: 'safe',
					run: () => 'initial',
				}],
			});
			const scheduler1 = new ScheduleEngine({
				workflows: workflows1,
				store: new FileScheduleStore(scheduleDirectory),
				now: () => now,
			});
			await scheduler1.add({
				id: 'recoverable-events',
				workflowId: 'recoverable-schedule',
				events: ['go'],
			});
			const receipt = (await scheduler1.emit({ id: 'recover-event', type: 'go', occurredAt: now }))[0]!;
			const completed = await scheduler1.wait(receipt.id);
			expect(completed.status).toBe('completed');
			expect(completed.runId).toBeTruthy();

			// Rewind persisted state to a crash during the safe task, before its checkpoint completed.
			const workflowStore = new FileWorkflowStore(workflowDirectory);
			const original = await workflowStore.load(completed.runId!);
			expect(original).not.toBeNull();
			const key = `spectra:workflow:${completed.runId}:recoverable-schedule:work`;
			const interrupted: WorkflowRun = {
				...original!,
				status: 'running',
				updatedAt: now + 1,
				checkpoints: {
					work: {
						stepId: 'work',
						status: 'running',
						attempt: 1,
						idempotencyKey: key,
						startedAt: now + 1,
					},
				},
			};
			delete interrupted.output;
			delete interrupted.finishedAt;
			await workflowStore.save(interrupted);
			const scheduleStore = new FileScheduleStore(scheduleDirectory);
			const stale = await scheduleStore.loadReceipt(completed.id);
			expect(stale).not.toBeNull();
			await scheduleStore.saveReceipt({
				...stale!,
				status: 'started',
				finishedAt: undefined,
			});

			let recoveredRuns = 0;
			const workflows2 = new WorkflowEngine({ store: new FileWorkflowStore(workflowDirectory) });
			workflows2.register({
				id: 'recoverable-schedule',
				steps: [{
					kind: 'task',
					id: 'work',
					idempotency: 'safe',
					run: context => {
						recoveredRuns += 1;
						return { key: context.idempotencyKey };
					},
				}],
			});
			const scheduler2 = new ScheduleEngine({
				workflows: workflows2,
				store: new FileScheduleStore(scheduleDirectory),
				now: () => now + 2,
			});
			await scheduler2.tick(now + 2);
			await waitFor(async () => {
				await scheduler2.tick(now + 2);
				return (await scheduler2.getReceipt(completed.id))?.status === 'completed';
			});
			expect(recoveredRuns).toBe(1);
			expect((await scheduler2.getReceipt(completed.id))?.status).toBe('completed');
			const recoveredRun = await workflows2.get(completed.runId!);
			expect(recoveredRun?.status).toBe('completed');
			expect(recoveredRun?.output).toEqual({ key });
			expect((await workflows2.list()).filter(run => run.id === completed.runId)).toHaveLength(1);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('pauses and resumes schedules and runs its background timer until stopped', async () => {
		let now = utc(5, 9, 59);
		const workflows = new WorkflowEngine();
		workflows.register({
			id: 'pause-flow',
			steps: [{ kind: 'task', id: 'work', idempotency: 'safe', run: () => 'ok' }],
		});
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => now,
		});
		await scheduler.add({
			id: 'pausable',
			workflowId: 'pause-flow',
			cron: '* * * * *',
			missedRuns: 'run_once',
		});
		await scheduler.pause('pausable');
		now = utc(5, 10);
		expect(await scheduler.tick(now)).toHaveLength(0);
		expect((await scheduler.get('pausable'))?.nextFireAt).toBe(utc(5, 10));
		await scheduler.resume('pausable');
		now = utc(5, 10, 0, 30);
		const resumed = await scheduler.tick(now);
		const receipt = resumed.find(entry => entry.trigger.kind === 'cron');
		expect(receipt?.status).toBe('started');
		expect((await scheduler.wait(receipt!.id)).status).toBe('completed');

		let timerRuns = 0;
		const timerWorkflows = new WorkflowEngine();
		timerWorkflows.register({
			id: 'timer-flow',
			steps: [{
				kind: 'task',
				id: 'work',
				idempotency: 'safe',
				run: () => {
					timerRuns += 1;
					return 'ok';
				},
			}],
		});
		const timerStore = new InMemoryScheduleStore();
		const timerScheduler = new ScheduleEngine({
			workflows: timerWorkflows,
			store: timerStore,
			pollIntervalMs: 10,
			latenessToleranceMs: 60_000,
		});
		const timerSchedule = await timerScheduler.add({
			id: 'timer-once',
			workflowId: 'timer-flow',
			cron: '0 0 1 1 *',
		});
		timerSchedule.nextFireAt = Date.now() + 50;
		await timerStore.saveSchedule(timerSchedule);
		await timerScheduler.start();
		await waitFor(async () => {
			const receipts = await timerScheduler.listReceipts({ scheduleId: 'timer-once' });
			return receipts.some(entry => entry.status === 'started' || entry.status === 'completed');
		});
		const timerReceipt = (await timerScheduler.listReceipts({ scheduleId: 'timer-once' }))[0]!;
		expect((await timerScheduler.wait(timerReceipt.id)).status).toBe('completed');
		expect(timerRuns).toBe(1);
		await timerScheduler.stop();

		const stoppedSchedule = await timerScheduler.get('timer-once');
		await timerStore.saveSchedule({
			...stoppedSchedule!,
			nextFireAt: Date.now() + 30,
		});
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(timerRuns).toBe(1);
	});

	it('accepts in-memory workflow stores without opening SQLite', async () => {
		const workflows = new WorkflowEngine({ store: new InMemoryWorkflowStore() });
		workflows.register({
			id: 'memory-flow',
			steps: [{ kind: 'task', id: 'work', idempotency: 'safe', run: () => 1 }],
		});
		const scheduler = new ScheduleEngine({
			workflows,
			store: new InMemoryScheduleStore(),
			now: () => utc(5, 10),
		});
		await scheduler.add({ id: 'memory-schedule', workflowId: 'memory-flow', events: ['go'] });
		const receipts = await scheduler.emit({ id: 'memory-event', type: 'go', occurredAt: utc(5, 10) });
		expect(receipts).toHaveLength(1);
		expect((await scheduler.wait(receipts[0]!.id)).status).toBe('completed');
	});
});
