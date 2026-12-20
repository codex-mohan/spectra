// Copied into a clean npm consumer by test-import.mjs after the app tarball is installed.
import assert from 'node:assert/strict';
import {
	InMemoryScheduleStore,
	InMemoryWorkflowStore,
	ScheduleEngine,
	WorkflowEngine,
	nextCronOccurrence,
} from '@mohanscodex/spectra-app';

const engine = new WorkflowEngine({ store: new InMemoryWorkflowStore() });
engine.register({
	id: 'installed-consumer',
	steps: [
		{
			kind: 'task',
			id: 'load',
			idempotency: 'safe',
			run: context => ({ request: context.input }),
		},
		{
			kind: 'task',
			id: 'finish',
			idempotency: 'safe',
			run: context => ({ loaded: context.results.load }),
		},
	],
});

const completed = await engine.run('installed-consumer', { ok: true });
assert.equal(completed.status, 'completed');
assert.deepEqual(completed.output, { loaded: { request: { ok: true } } });

const scheduledWorkflows = new WorkflowEngine({ store: new InMemoryWorkflowStore() });
scheduledWorkflows.register({
	id: 'installed-scheduled',
	steps: [{
		kind: 'task',
		id: 'record',
		idempotency: 'safe',
		run: context => ({ schedule: context.input.scheduleId, trigger: context.input.trigger.kind }),
	}],
});
let now = Date.UTC(2026, 0, 5, 9, 59);
const scheduler = new ScheduleEngine({
	workflows: scheduledWorkflows,
	store: new InMemoryScheduleStore(),
	now: () => now,
});
await scheduler.add({
	id: 'installed-schedule',
	workflowId: 'installed-scheduled',
	cron: '0 10 * * *',
	timezone: 'UTC',
});
now = Date.UTC(2026, 0, 5, 10, 0);
const scheduledReceipts = await scheduler.tick(now);
const scheduledReceipt = scheduledReceipts.find(entry => entry.trigger.kind === 'cron');
assert.ok(scheduledReceipt, 'Expected a cron receipt');
assert.equal(scheduledReceipt.status, 'started');
assert.equal((await scheduler.wait(scheduledReceipt.id)).status, 'completed');
const scheduledRun = await scheduledWorkflows.get(scheduledReceipt.runId);
assert.equal(scheduledRun.status, 'completed');
assert.deepEqual(scheduledRun.output, { schedule: 'installed-schedule', trigger: 'cron' });
assert.equal(nextCronOccurrence('0 10 * * *', now, 'UTC'), Date.UTC(2026, 0, 6, 10));
console.log('Installed workflow consumer passed');
console.log('Installed scheduler consumer passed');
