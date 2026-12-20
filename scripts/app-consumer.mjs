// Copied into a clean npm consumer by test-import.mjs after the app tarball is installed.
import assert from 'node:assert/strict';
import {
	InMemoryScheduleStore,
	InMemoryTraceStore,
	InMemoryWorkflowStore,
	ScheduleEngine,
	TraceRecorder,
	WorkflowEngine,
	createTraceReplay,
	nextCronOccurrence,
	replayTrace,
	runRegressionCheck,
	traceSecretRefs,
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

const consumerSecret = 'installed-consumer-secret-value';
const recorder = new TraceRecorder({
	id: 'installed-trace',
	name: 'installed-trace',
	version: 'v1',
	redaction: { secretRefs: { TOKEN: consumerSecret } },
});
recorder.begin(`use ${consumerSecret}`);
recorder.record('note', { token: consumerSecret, safe: 'visible' });
recorder.recordAgentEvent({
	type: 'message_end',
	message: {
		role: 'assistant',
		content: [{ type: 'text', text: `answer ${consumerSecret}` }],
		provider: 'fixture',
		model: 'fixture-model',
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
		stopReason: 'stop',
		timestamp: 1,
	},
});
const trace = recorder.complete({ ok: true });
assert.equal(JSON.stringify(trace).includes(consumerSecret), false);
assert.deepEqual(traceSecretRefs(trace), ['TOKEN']);
const traceStore = new InMemoryTraceStore();
await traceStore.save(trace);
assert.equal((await traceStore.load('installed-trace')).id, 'installed-trace');
const replayedEvents = [];
for await (const event of replayTrace(trace, { secretRefs: { TOKEN: consumerSecret } })) replayedEvents.push(event);
assert.equal(JSON.stringify(replayedEvents).includes(consumerSecret), true);
const replay = createTraceReplay(trace, { name: 'consumer-replay', secretRefs: { TOKEN: consumerSecret } });
const replayedMessage = await replay.provider.stream(replay.model, { messages: [] }).result();
assert.equal(replayedMessage.content[0].text, `answer ${consumerSecret}`);
const regression = await runRegressionCheck({
	id: 'installed-regression',
	dataset: {
		id: 'installed-suite',
		version: '1',
		cases: [{ id: 'case-1', input: { value: 1 }, expected: 2 }],
	},
	baseline: { version: 'v1', evaluate: () => ({ status: 'passed', score: 1, checks: { correct: true } }) },
	candidate: { version: 'v2', evaluate: () => ({ status: 'passed', score: 0.5, checks: { correct: false } }) },
});
assert.equal(regression.ok, false);
assert.equal(regression.cases[0].classification, 'regressed');
console.log('Installed workflow consumer passed');
console.log('Installed scheduler consumer passed');
console.log('Installed observability consumer passed');
