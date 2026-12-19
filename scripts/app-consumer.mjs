// Copied into a clean npm consumer by test-import.mjs after the app tarball is installed.
import assert from 'node:assert/strict';
import { InMemoryWorkflowStore, WorkflowEngine } from '@mohanscodex/spectra-app';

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
console.log('Installed workflow consumer passed');
