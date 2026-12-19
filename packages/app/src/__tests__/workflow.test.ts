import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	FileWorkflowStore,
	InMemoryWorkflowStore,
	WorkflowEngine,
	type WorkflowDefinition,
	type WorkflowRun,
} from '../workflow.js';

describe('durable workflows', () => {
	it('runs in the background with persisted branching and parallel checkpoints', async () => {
		let releaseA!: () => void;
		let markStarted!: () => void;
		const gate = new Promise<void>(resolve => { releaseA = resolve; });
		const started = new Promise<void>(resolve => { markStarted = resolve; });
		const executions: string[] = [];
		const keys: Record<string, string[]> = {};
		let selections = 0;
		const definition: WorkflowDefinition = {
			id: 'branch-parallel',
			version: 1,
			steps: [
				{
					kind: 'task', id: 'seed', idempotency: 'safe',
					run: () => {
						executions.push('seed');
						return { side: 'left' };
					},
				},
				{
					kind: 'branch', id: 'route',
					choose: context => {
						selections += 1;
						return (context.results.seed as { side: string }).side;
					},
					branches: {
						left: [{
							kind: 'parallel',
							branches: [
								[{
									kind: 'task', id: 'left_a', idempotency: 'safe',
									run: async context => {
										executions.push('left_a');
										(keys.left_a ??= []).push(context.idempotencyKey);
										markStarted();
										await gate;
										return 10;
									},
								}],
								[{
									kind: 'task', id: 'left_b', idempotency: 'safe',
									run: context => {
										executions.push('left_b');
										(keys.left_b ??= []).push(context.idempotencyKey);
										return 20;
									},
								}],
							],
						}],
						right: [{
							kind: 'task', id: 'right_only', idempotency: 'safe',
							run: () => {
								executions.push('right_only');
								return 99;
							},
						}],
					},
				},
				{
					kind: 'task', id: 'combine', idempotency: 'keyed',
					run: context => {
						executions.push('combine');
						return { total: (context.results.left_a as number) + (context.results.left_b as number) };
					},
				},
			],
		};
		const engine = new WorkflowEngine().register(definition);
		const handle = await engine.start(definition.id, { request: 7 }, { id: 'parallel-run' });
		await started;
		expect((await engine.get(handle.runId))?.status).toBe('running');
		releaseA();
		const completed = await handle.wait();

		expect(completed.status).toBe('completed');
		expect(completed.output).toEqual({ total: 30 });
		expect(selections).toBe(1);
		expect(executions).toEqual(expect.arrayContaining(['seed', 'left_a', 'left_b', 'combine']));
		expect(executions).not.toContain('right_only');
		expect(keys.left_a).toEqual(['spectra:workflow:parallel-run:branch-parallel:left_a']);
		expect(keys.left_b).toEqual(['spectra:workflow:parallel-run:branch-parallel:left_b']);
		expect(completed.checkpoints.route).toMatchObject({ status: 'completed', branch: 'left' });
	});

	it('requires explicit idempotency before automatic retries and reuses the step key', async () => {
		expect(() => new WorkflowEngine().register({
			id: 'unsafe-retry',
			steps: [{ kind: 'task', id: 'write', retries: 1, run: () => 'x' }],
		})).toThrow(/idempotency/);
		expect(() => new WorkflowEngine().register({
			id: 'parallel-human',
			steps: [{
				kind: 'parallel',
				branches: [[{ kind: 'human', id: 'approve', prompt: 'Approve?' }]],
			}],
		})).toThrow(/parallel/);

		const keys: string[] = [];
		let attempts = 0;
		const engine = new WorkflowEngine();
		engine.register({
			id: 'retry-flow',
			steps: [{
				kind: 'task',
				id: 'flaky',
				retries: 1,
				retryDelayMs: 0,
				idempotency: 'keyed',
				run: context => {
					attempts += 1;
					keys.push(context.idempotencyKey);
					if (attempts === 1) throw new Error('temporary');
					return `ok-${context.attempt}`;
				},
			}],
		});

		const completed = await engine.run('retry-flow', null, { id: 'retry-run' });
		expect(completed.status).toBe('completed');
		expect(completed.output).toBe('ok-2');
		expect(attempts).toBe(2);
		expect(new Set(keys).size).toBe(1);
		expect(completed.checkpoints.flaky).toMatchObject({
			status: 'completed',
			attempt: 2,
			idempotencyKey: 'spectra:workflow:retry-run:retry-flow:flaky',
		});
	});

	it('suspends for validated human input and resumes from disk in a new engine', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'spectra-workflow-'));
		let preparations = 0;
		let branchDecisions = 0;
		const definition: WorkflowDefinition = {
			id: 'approval-flow',
			version: 2,
			steps: [
				{
					kind: 'task', id: 'prepare', idempotency: 'keyed',
					run: context => {
						preparations += 1;
						return { key: context.idempotencyKey };
					},
				},
				{
					kind: 'branch',
					id: 'route',
					choose: () => {
						branchDecisions += 1;
						return 'review';
					},
					branches: {
						review: [
							{
								kind: 'human', id: 'approve',
								prompt: context => `Approve request ${(context.input as { request: number }).request} for ${context.runId}`,
								validate: input => {
									if (!(input as { ok?: boolean } | undefined)?.ok) throw new Error('approval denied');
								},
							},
							{
								kind: 'task', id: 'finish', idempotency: 'safe',
								run: context => ({
									prepared: context.results.prepare,
									approval: context.results.approve,
								}),
							},
						],
					},
				},
			],
		};
		try {
			const firstEngine = new WorkflowEngine({ store: new FileWorkflowStore(directory) }).register(definition);
			const handle = await firstEngine.start(definition.id, { request: 42 }, { id: 'approval-run' });
			const waiting = await handle.wait();
			expect(waiting.status).toBe('waiting');
			expect(waiting.waiting).toMatchObject({
				stepId: 'approve',
				prompt: 'Approve request 42 for approval-run',
			});
			expect(preparations).toBe(1);

			const restarted = new WorkflowEngine({ store: new FileWorkflowStore(directory) }).register(definition);
			await expect(restarted.resume('approval-run', { input: { ok: false } })).rejects.toThrow('approval denied');
			expect((await restarted.get('approval-run'))?.status).toBe('waiting');

			const completed = await restarted.resume('approval-run', { input: { ok: true, by: 'alice' } });
			expect(completed.status).toBe('completed');
			expect(completed.output).toEqual({
				prepared: { key: 'spectra:workflow:approval-run:approval-flow:prepare' },
				approval: { ok: true, by: 'alice' },
			});
			expect(preparations).toBe(1);
			expect(branchDecisions).toBe(1);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('recovers safe in-flight work and gates unsafe interrupted work for review', async () => {
		const store = new InMemoryWorkflowStore();
		const key = (runId: string, stepId: string) => `spectra:workflow:${runId}:recovery-flow:${stepId}`;
		let unsafeCalls = 0;
		let safeCalls = 0;
		let finalCalls = 0;
		const definition: WorkflowDefinition = {
			id: 'recovery-flow',
			steps: [
				{
					kind: 'task', id: 'unsafe', idempotency: 'none',
					run: context => {
						unsafeCalls += 1;
						return { key: context.idempotencyKey };
					},
				},
				{
					kind: 'task', id: 'safe', idempotency: 'safe',
					run: () => {
						safeCalls += 1;
						return 'safe-result';
					},
				},
				{
					kind: 'task', id: 'finish', idempotency: 'safe',
					run: () => {
						finalCalls += 1;
						return 'finished';
					},
				},
			],
		};
		const base = (id: string, createdAt: number): WorkflowRun => ({
			id,
			definitionId: definition.id,
			definitionVersion: 1,
			status: 'running',
			input: null,
			checkpoints: {},
			createdAt,
			updatedAt: createdAt,
		});
		const unsafe = base('run-unsafe', 1);
		unsafe.checkpoints.unsafe = {
			stepId: 'unsafe', status: 'running', attempt: 1,
			idempotencyKey: key(unsafe.id, 'unsafe'), startedAt: 1,
		};
		const safe = base('run-safe', 2);
		safe.checkpoints.unsafe = {
			stepId: 'unsafe', status: 'completed', attempt: 1,
			idempotencyKey: key(safe.id, 'unsafe'), startedAt: 2, finishedAt: 2, output: { key: 'from-checkpoint' },
		};
		safe.checkpoints.safe = {
			stepId: 'safe', status: 'running', attempt: 1,
			idempotencyKey: key(safe.id, 'safe'), startedAt: 2,
		};
		await store.save(unsafe);
		await store.save(safe);

		const engine = new WorkflowEngine({ store }).register(definition);
		const recovered = await engine.recover();
		const paused = recovered.find(run => run.id === 'run-unsafe')!;
		const completed = recovered.find(run => run.id === 'run-safe')!;
		expect(paused.status).toBe('needs_review');
		expect(paused.error).toContain('unsafe');
		expect(completed.status).toBe('completed');
		expect(completed.output).toBe('finished');
		expect(unsafeCalls).toBe(0);
		expect(safeCalls).toBe(1);
		expect(finalCalls).toBe(1);

		await expect(engine.resume('run-unsafe', { input: null })).rejects.toThrow(/retryStepIds/);
		const resumed = await engine.resume('run-unsafe', { retryStepIds: ['unsafe'] });
		expect(resumed.status).toBe('completed');
		expect(resumed.output).toBe('finished');
		expect(unsafeCalls).toBe(1);
		expect(safeCalls).toBe(2);
		expect(finalCalls).toBe(2);
		expect(resumed.checkpoints.unsafe.idempotencyKey).toBe(key('run-unsafe', 'unsafe'));
	});

	it('cancels active background execution and observes the abort signal', async () => {
		let markStarted!: () => void;
		const started = new Promise<void>(resolve => { markStarted = resolve; });
		let observedAbort = false;
		const engine = new WorkflowEngine().register({
			id: 'cancel-flow',
			steps: [{
				kind: 'task', id: 'wait', idempotency: 'safe',
				run: context => new Promise<string>((_resolve, reject) => {
					markStarted();
					if (context.signal?.aborted) {
						observedAbort = true;
						reject(context.signal.reason);
						return;
					}
					context.signal?.addEventListener('abort', () => {
						observedAbort = true;
						reject(context.signal?.reason);
					}, { once: true });
				}),
			}],
		});
		const handle = await engine.start('cancel-flow', null, { id: 'cancel-run' });
		await started;
		const cancelled = await engine.cancel(handle.runId);
		expect(cancelled.status).toBe('cancelled');
		expect(observedAbort).toBe(true);
	});

	it('isolates stored input and results from callback mutation', async () => {
		const engine = new WorkflowEngine().register({
			id: 'isolated-context',
			steps: [
				{
					kind: 'task', id: 'first', idempotency: 'safe',
					run: context => {
						(context.input as { changed?: boolean }).changed = true;
						return { nested: { value: 1 } };
					},
				},
				{
					kind: 'task', id: 'mutate', idempotency: 'safe',
					run: context => {
						(context.results.first as { nested: { value: number } }).nested.value = 99;
						(context.results as Record<string, unknown>).extra = 'not persisted';
						return context.results.first;
					},
				},
				{
					kind: 'task', id: 'observe', idempotency: 'safe',
					run: context => ({
						first: context.results.first,
						extra: (context.results as Record<string, unknown>).extra ?? null,
					}),
				},
			],
		});
		const completed = await engine.run('isolated-context', { original: true }, { id: 'isolated-run' });
		expect(completed.status).toBe('completed');
		expect(completed.input).toEqual({ original: true });
		expect(completed.checkpoints.first.output).toEqual({ nested: { value: 1 } });
		expect(completed.output).toEqual({ first: { nested: { value: 1 } }, extra: null });
	});

	it('persists branch failures for explicit retry and cancels needs_review runs', async () => {
		let decisions = 0;
		const engine = new WorkflowEngine().register({
			id: 'retry-branch',
			steps: [{
				kind: 'branch',
				id: 'route',
				choose: () => {
					decisions += 1;
					if (decisions === 1) throw new Error('temporary decision failure');
					return 'ready';
				},
				branches: {
					ready: [{ kind: 'task', id: 'finish', idempotency: 'safe', run: () => 'done' }],
				},
			}],
		});
		const failed = await engine.run('retry-branch', null, { id: 'branch-run' });
		expect(failed.status).toBe('failed');
		expect(failed.checkpoints.route).toMatchObject({
			status: 'failed',
			error: 'temporary decision failure',
		});
		expect(failed.error).toBe('Workflow branch "route" failed: temporary decision failure');
		const resumed = await engine.resume('branch-run', { retryStepIds: ['route'] });
		expect(resumed.status).toBe('completed');
		expect(resumed.output).toBe('done');
		expect(decisions).toBe(2);

		const store = new InMemoryWorkflowStore();
		await store.save({
			id: 'needs-review-cancel',
			definitionId: 'retry-branch',
			definitionVersion: 1,
			status: 'running',
			input: null,
			checkpoints: {
				finish: {
					stepId: 'finish',
					status: 'running',
					attempt: 1,
					idempotencyKey: 'spectra:workflow:needs-review-cancel:retry-branch:finish',
					startedAt: 1,
				},
			},
			createdAt: 1,
			updatedAt: 1,
		});
		const recoveryEngine = new WorkflowEngine({ store }).register({
			id: 'retry-branch',
			steps: [{ kind: 'task', id: 'finish', idempotency: 'none', run: () => 'done' }],
		});
		const paused = await recoveryEngine.recover();
		expect(paused[0]?.status).toBe('needs_review');
		const cancelled = await recoveryEngine.cancel('needs-review-cancel');
		expect(cancelled.status).toBe('cancelled');
		expect((await recoveryEngine.get('needs-review-cancel'))?.status).toBe('cancelled');
	});
});
