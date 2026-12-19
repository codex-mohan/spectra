import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type WorkflowIdempotency = 'none' | 'safe' | 'keyed';

export interface WorkflowTaskContext {
	readonly runId: string;
	readonly definitionId: string;
	readonly stepId: string;
	readonly attempt: number;
	readonly idempotencyKey: string;
	readonly input: unknown;
	readonly results: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
}

export interface WorkflowPlanContext {
	readonly runId: string;
	readonly definitionId: string;
	readonly input: unknown;
	readonly results: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
}

export interface WorkflowTaskStep {
	kind: 'task';
	id: string;
	run(context: WorkflowTaskContext): Promise<unknown> | unknown;
	/** Additional attempts after the first. Requires idempotency "safe" or "keyed". */
	retries?: number;
	retryDelayMs?: number;
	/** "none" pauses recovery for review after an interrupted run. Default: "none". */
	idempotency?: WorkflowIdempotency;
}

export interface WorkflowParallelStep {
	kind: 'parallel';
	branches: readonly (readonly WorkflowStep[])[];
}

export interface WorkflowBranchStep {
	kind: 'branch';
	id: string;
	choose(context: WorkflowPlanContext): string | Promise<string>;
	branches: Readonly<Record<string, readonly WorkflowStep[]>>;
}

export interface WorkflowHumanStep {
	kind: 'human';
	id: string;
	prompt: string | ((context: WorkflowPlanContext) => string | Promise<string>);
	validate?: (input: unknown, context: WorkflowPlanContext) => void | Promise<void>;
}

export type WorkflowStep =
	| WorkflowTaskStep
	| WorkflowParallelStep
	| WorkflowBranchStep
	| WorkflowHumanStep;

export interface WorkflowDefinition {
	id: string;
	version?: number;
	steps: readonly WorkflowStep[];
}

export type WorkflowRunStatus =
	| 'pending'
	| 'running'
	| 'waiting'
	| 'needs_review'
	| 'completed'
	| 'failed'
	| 'cancelled';

export type WorkflowCheckpointStatus = 'running' | 'waiting' | 'completed' | 'failed';

export interface WorkflowCheckpoint {
	stepId: string;
	status: WorkflowCheckpointStatus;
	attempt: number;
	idempotencyKey: string;
	startedAt: number;
	finishedAt?: number;
	output?: unknown;
	branch?: string;
	error?: string;
}

export interface WorkflowWaiting {
	stepId: string;
	prompt: string;
	since: number;
}

export interface WorkflowRun {
	id: string;
	definitionId: string;
	definitionVersion: number;
	status: WorkflowRunStatus;
	input: unknown;
	output?: unknown;
	error?: string;
	checkpoints: Record<string, WorkflowCheckpoint>;
	waiting?: WorkflowWaiting;
	createdAt: number;
	updatedAt: number;
	finishedAt?: number;
}

export interface WorkflowStore {
	load(id: string): Promise<WorkflowRun | null>;
	save(run: WorkflowRun): Promise<void>;
	list(): Promise<WorkflowRun[]>;
}

export interface WorkflowHandle {
	readonly runId: string;
	wait(): Promise<WorkflowRun>;
	cancel(): Promise<WorkflowRun>;
}

export interface WorkflowStartOptions {
	id?: string;
	signal?: AbortSignal;
}

export interface WorkflowResumeOptions {
	input?: unknown;
	/** Explicitly allow these interrupted/failed steps to run again. */
	retryStepIds?: readonly string[];
	signal?: AbortSignal;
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

export class InMemoryWorkflowStore implements WorkflowStore {
	private readonly runs = new Map<string, WorkflowRun>();

	async load(id: string): Promise<WorkflowRun | null> {
		const run = this.runs.get(id);
		return run ? cloneJson(run, 'workflow run') : null;
	}

	async save(run: WorkflowRun): Promise<void> {
		this.runs.set(run.id, cloneJson(run, 'workflow run'));
	}

	async list(): Promise<WorkflowRun[]> {
		return [...this.runs.values()]
			.map(run => cloneJson(run, 'workflow run'))
			.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}
}

const digest = (id: string) => createHash('sha256').update(id).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Atomic per-run JSON storage. Use a trusted private directory and run one engine per store. */
export class FileWorkflowStore implements WorkflowStore {
	private readonly root: string;

	constructor(directory: string) {
		if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('Workflow directory is required');
		this.root = resolve(directory);
	}

	private path(id: string): string {
		return join(this.root, digest(id) + '.json');
	}

	private async checkRoot(create = false): Promise<boolean> {
		if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
		try {
			const stat = await lstat(this.root);
			if (!stat.isDirectory()) throw new Error('Unsafe workflow store directory');
			return true;
		} catch (error) {
			if (!create && missing(error)) return false;
			throw error;
		}
	}

	async load(id: string): Promise<WorkflowRun | null> {
		if (!await this.checkRoot()) return null;
		const path = this.path(id);
		try {
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workflow run file');
			const run = JSON.parse(await readFile(path, 'utf8')) as WorkflowRun;
			if (run.id !== id) throw new Error('Workflow run identity mismatch');
			return run;
		} catch (error) {
			if (missing(error)) return null;
			throw error;
		}
	}

	async save(run: WorkflowRun): Promise<void> {
		await this.checkRoot(true);
		const path = this.path(run.id);
		const temp = path + '.' + randomUUID() + '.tmp';
		try {
			await writeFile(temp, JSON.stringify(run), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
			await rename(temp, path);
		} finally {
			await unlink(temp).catch(error => {
				if (!missing(error)) throw error;
			});
		}
	}

	async list(): Promise<WorkflowRun[]> {
		if (!await this.checkRoot()) return [];
		const runs: WorkflowRun[] = [];
		for (const name of await readdir(this.root)) {
			if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
			const path = join(this.root, name);
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workflow run file');
			const raw = await readFile(path, 'utf8');
			const run = JSON.parse(raw) as WorkflowRun;
			if (digest(run.id) + '.json' !== name) throw new Error('Workflow run file identity mismatch');
			runs.push(run);
		}
		return runs.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}
}

class WorkflowPause extends Error {}
class WorkflowFailure extends Error {}

interface RegisteredDefinition {
	definition: WorkflowDefinition;
	version: number;
	steps: Map<string, WorkflowStep>;
}

interface ActiveRun {
	promise: Promise<WorkflowRun>;
	controller: AbortController;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	if (!ms) return Promise.resolve();
	signal?.throwIfAborted();
	return new Promise<void>((resolveDelay, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolveDelay();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function idempotencyKey(run: WorkflowRun, stepId: string): string {
	return `spectra:workflow:${run.id}:${run.definitionId}:${stepId}`;
}

function validateDefinition(definition: WorkflowDefinition): Map<string, WorkflowStep> {
	if (typeof definition.id !== 'string' || !definition.id.trim()) throw new TypeError('Workflow id is required');
	if (definition.version !== undefined && (!Number.isSafeInteger(definition.version) || definition.version < 1)) {
		throw new RangeError('Workflow version must be a positive integer');
	}
	const steps = new Map<string, WorkflowStep>();
	const visit = (items: readonly WorkflowStep[], inParallel: boolean): void => {
		for (const step of items) {
			if (step.kind === 'parallel') {
				if (!Array.isArray(step.branches) || step.branches.length === 0) {
					throw new TypeError('Parallel steps require at least one branch');
				}
				for (const branch of step.branches) visit(branch, true);
				continue;
			}
			if (typeof step.id !== 'string' || !step.id.trim()) throw new TypeError('Workflow step ids must be nonempty');
			if (steps.has(step.id)) throw new Error(`Duplicate workflow step id: ${step.id}`);
			if (step.kind === 'human') {
				if (inParallel) throw new Error(`Human step "${step.id}" cannot run inside a parallel branch`);
				steps.set(step.id, step);
				continue;
			}
			if (step.kind === 'branch') {
				steps.set(step.id, step);
				for (const branch of Object.values(step.branches)) visit(branch, inParallel);
				continue;
			}
			const idempotency = step.idempotency ?? 'none';
			if (!['none', 'safe', 'keyed'].includes(idempotency)) {
				throw new TypeError(`Invalid idempotency mode for step "${step.id}"`);
			}
			if (step.retries !== undefined && (!Number.isSafeInteger(step.retries) || step.retries < 0)) {
				throw new RangeError(`Invalid retry count for step "${step.id}"`);
			}
			if (step.retryDelayMs !== undefined && (!Number.isFinite(step.retryDelayMs) || step.retryDelayMs < 0)) {
				throw new RangeError(`Invalid retry delay for step "${step.id}"`);
			}
			if ((step.retries ?? 0) > 0 && idempotency === 'none') {
				throw new Error(`Task "${step.id}" retries require idempotency "safe" or "keyed"`);
			}
			steps.set(step.id, step);
		}
	};
	if (!Array.isArray(definition.steps)) throw new TypeError('Workflow steps must be an array');
	visit(definition.steps, false);
	return steps;
}

interface ExecutionState {
	run: WorkflowRun;
	definition: RegisteredDefinition;
	store: WorkflowStore;
	now: () => number;
	signal: AbortSignal;
	results: Record<string, unknown>;
	queue: { tail: Promise<void> };
}

async function persist(state: ExecutionState): Promise<void> {
	state.run.updatedAt = state.now();
	const snapshot = cloneJson(state.run, 'workflow run');
	const write = state.queue.tail.catch(() => {}).then(() => state.store.save(snapshot));
	state.queue.tail = write;
	await write;
}

function planContext(state: ExecutionState): WorkflowPlanContext {
	return {
		runId: state.run.id,
		definitionId: state.run.definitionId,
		input: cloneJson(state.run.input, 'Workflow input'),
		results: cloneJson(state.results, 'Workflow results'),
		signal: state.signal,
	};
}

async function executeSteps(steps: readonly WorkflowStep[], state: ExecutionState): Promise<unknown> {
	let last: unknown;
	for (const step of steps) last = await executeStep(step, state);
	return last;
}

async function executeStep(step: WorkflowStep, state: ExecutionState): Promise<unknown> {
	if (step.kind === 'parallel') {
		const settled = await Promise.allSettled(step.branches.map(async branch => {
			const branchState: ExecutionState = { ...state, results: { ...state.results } };
			const output = await executeSteps(branch, branchState);
			Object.assign(state.results, branchState.results);
			return output;
		}));
		const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
		if (failed) throw failed.reason;
		return settled.map(entry => (entry as PromiseFulfilledResult<unknown>).value);
	}
	if (step.kind === 'branch') return executeBranch(step, state);
	if (step.kind === 'human') return executeHuman(step, state);
	return executeTask(step, state);
}

async function executeTask(step: WorkflowTaskStep, state: ExecutionState): Promise<unknown> {
	const existing = state.run.checkpoints[step.id];
	if (existing?.status === 'completed') {
		state.results[step.id] = existing.output;
		return existing.output;
	}
	if (existing?.status === 'failed') {
		throw new WorkflowFailure(existing.error ?? `Workflow step "${step.id}" failed`);
	}
	state.signal.throwIfAborted();
	const key = existing?.idempotencyKey ?? idempotencyKey(state.run, step.id);
	const maxAttempts = (step.retries ?? 0) + 1;
	const startedAt = existing?.startedAt ?? state.now();
	let lastError: unknown;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		state.signal.throwIfAborted();
		state.run.checkpoints[step.id] = {
			stepId: step.id,
			status: 'running',
			attempt,
			idempotencyKey: key,
			startedAt,
		};
		await persist(state);
		try {
			const output = cloneJson(await step.run({
				runId: state.run.id,
				definitionId: state.run.definitionId,
				stepId: step.id,
				attempt,
				idempotencyKey: key,
				input: cloneJson(state.run.input, 'Workflow input'),
				results: cloneJson(state.results, 'Workflow results'),
				signal: state.signal,
			}), `Output of workflow step "${step.id}"`);
			state.signal.throwIfAborted();
			state.run.checkpoints[step.id] = {
				stepId: step.id,
				status: 'completed',
				attempt,
				idempotencyKey: key,
				startedAt,
				finishedAt: state.now(),
				output,
			};
			await persist(state);
			state.results[step.id] = output;
			return output;
		} catch (error) {
			lastError = error;
			if (state.signal.aborted) throw state.signal.reason ?? error;
			if (attempt < maxAttempts) {
				await abortableDelay(step.retryDelayMs ?? 0, state.signal);
				continue;
			}
		}
	}

	const message = errorMessage(lastError);
	state.run.checkpoints[step.id] = {
		stepId: step.id,
		status: 'failed',
		attempt: maxAttempts,
		idempotencyKey: key,
		startedAt,
		finishedAt: state.now(),
		error: message,
	};
	await persist(state);
	throw new WorkflowFailure(`Workflow step "${step.id}" failed: ${message}`);
}

async function executeBranch(step: WorkflowBranchStep, state: ExecutionState): Promise<unknown> {
	const existing = state.run.checkpoints[step.id];
	let selected = existing?.status === 'completed' ? existing.branch : undefined;
	if (selected === undefined) {
		state.signal.throwIfAborted();
		const startedAt = existing?.startedAt ?? state.now();
		const key = existing?.idempotencyKey ?? idempotencyKey(state.run, step.id);
		try {
			selected = await step.choose(planContext(state));
			if (typeof selected !== 'string' || !Object.prototype.hasOwnProperty.call(step.branches, selected)) {
				throw new WorkflowFailure(`Workflow branch "${step.id}" selected unknown branch "${String(selected)}"`);
			}
		} catch (error) {
			if (state.signal.aborted) throw state.signal.reason ?? error;
			const message = errorMessage(error);
			state.run.checkpoints[step.id] = {
				stepId: step.id,
				status: 'failed',
				attempt: existing?.attempt ?? 1,
				idempotencyKey: key,
				startedAt,
				finishedAt: state.now(),
				error: message,
			};
			await persist(state);
			throw error instanceof WorkflowFailure
				? error
				: new WorkflowFailure(`Workflow branch "${step.id}" failed: ${message}`);
		}
		state.run.checkpoints[step.id] = {
			stepId: step.id,
			status: 'completed',
			attempt: existing?.attempt ?? 1,
			idempotencyKey: key,
			startedAt,
			finishedAt: state.now(),
			branch: selected,
			output: selected,
		};
		await persist(state);
		state.results[step.id] = selected;
	} else {
		state.results[step.id] = selected;
	}
	const output = await executeSteps(step.branches[selected], state);
	return output === undefined ? selected : output;
}

async function executeHuman(step: WorkflowHumanStep, state: ExecutionState): Promise<unknown> {
	const existing = state.run.checkpoints[step.id];
	if (existing?.status === 'completed') {
		state.results[step.id] = existing.output;
		return existing.output;
	}
	const startedAt = existing?.startedAt ?? state.now();
	const key = existing?.idempotencyKey ?? idempotencyKey(state.run, step.id);
	let prompt: string;
	try {
		prompt = typeof step.prompt === 'function' ? await step.prompt(planContext(state)) : step.prompt;
		if (typeof prompt !== 'string') throw new TypeError('Workflow human prompt must be a string');
	} catch (error) {
		if (state.signal.aborted) throw state.signal.reason ?? error;
		const message = errorMessage(error);
		state.run.checkpoints[step.id] = {
			stepId: step.id,
			status: 'failed',
			attempt: existing?.attempt ?? 1,
			idempotencyKey: key,
			startedAt,
			finishedAt: state.now(),
			error: message,
		};
		await persist(state);
		throw new WorkflowFailure(`Workflow human step "${step.id}" failed: ${message}`);
	}
	state.signal.throwIfAborted();
	state.run.checkpoints[step.id] = {
		stepId: step.id,
		status: 'waiting',
		attempt: existing?.attempt ?? 1,
		idempotencyKey: key,
		startedAt,
	};
	state.run.status = 'waiting';
	state.run.waiting = { stepId: step.id, prompt, since: state.now() };
	await persist(state);
	throw new WorkflowPause();
}

export class WorkflowEngine {
	private readonly definitions = new Map<string, RegisteredDefinition>();
	private readonly active = new Map<string, ActiveRun>();
	private readonly store: WorkflowStore;
	private readonly now: () => number;
	private readonly nextId: () => string;

	constructor(options: { store?: WorkflowStore; now?: () => number; id?: () => string } = {}) {
		this.store = options.store ?? new InMemoryWorkflowStore();
		this.now = options.now ?? Date.now;
		this.nextId = options.id ?? randomUUID;
	}

	register(definition: WorkflowDefinition): this {
		if (this.definitions.has(definition.id)) throw new Error(`Workflow definition already registered: ${definition.id}`);
		const steps = validateDefinition(definition);
		this.definitions.set(definition.id, {
			definition,
			version: definition.version ?? 1,
			steps,
		});
		return this;
	}

	async start(definitionId: string, input: unknown, options: WorkflowStartOptions = {}): Promise<WorkflowHandle> {
		const registered = this.definitions.get(definitionId);
		if (!registered) throw new Error(`Unknown workflow definition: ${definitionId}`);
		const runId = options.id ?? this.nextId();
		if (!runId.trim()) throw new TypeError('Workflow run id must be nonempty');
		if (await this.store.load(runId)) throw new Error(`Workflow run already exists: ${runId}`);
		const timestamp = this.now();
		const run: WorkflowRun = {
			id: runId,
			definitionId,
			definitionVersion: registered.version,
			status: 'pending',
			input: cloneJson(input, 'Workflow input'),
			checkpoints: {},
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		await this.store.save(run);
		const active = this.launch(runId, options.signal);
		return {
			runId,
			wait: () => active.promise,
			cancel: () => this.cancel(runId),
		};
	}

	async run(definitionId: string, input: unknown, options: WorkflowStartOptions = {}): Promise<WorkflowRun> {
		const handle = await this.start(definitionId, input, options);
		return handle.wait();
	}

	async get(runId: string): Promise<WorkflowRun | null> {
		return this.store.load(runId);
	}

	async list(): Promise<WorkflowRun[]> {
		return this.store.list();
	}

	async wait(runId: string): Promise<WorkflowRun> {
		const active = this.active.get(runId);
		if (active) return active.promise;
		const run = await this.store.load(runId);
		if (!run) throw new Error(`Workflow run not found: ${runId}`);
		return run;
	}

	async cancel(runId: string): Promise<WorkflowRun> {
		const active = this.active.get(runId);
		if (active) {
			active.controller.abort(new DOMException('Workflow cancelled', 'AbortError'));
			return active.promise;
		}
		const run = await this.store.load(runId);
		if (!run) throw new Error(`Workflow run not found: ${runId}`);
		if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
		return this.markCancelled(run);
	}

	async recover(options: { signal?: AbortSignal } = {}): Promise<WorkflowRun[]> {
		const runs = await this.store.list();
		const recovered: WorkflowRun[] = [];
		for (const run of runs) {
			if (run.status !== 'pending' && run.status !== 'running') continue;
			const active = this.active.get(run.id) ?? this.launch(run.id, options.signal);
			recovered.push(await active.promise);
		}
		return recovered;
	}

	async resume(runId: string, options: WorkflowResumeOptions = {}): Promise<WorkflowRun> {
		if (this.active.has(runId)) throw new Error(`Workflow run is already active: ${runId}`);
		const run = await this.store.load(runId);
		if (!run) throw new Error(`Workflow run not found: ${runId}`);
		const registered = this.definitionFor(run);
		if (run.status === 'completed') return run;
		if (run.status === 'cancelled') throw new Error(`Workflow run is cancelled: ${runId}`);

		if (run.status === 'waiting' && run.waiting) {
			const waiting = run.waiting;
			const step = registered.steps.get(waiting.stepId);
			if (!step || step.kind !== 'human') throw new Error(`Unknown waiting step: ${waiting.stepId}`);
			const context = this.planContextFor(run, options.signal);
			if (step.validate) await step.validate(options.input, context);
			const existing = run.checkpoints[waiting.stepId];
			const timestamp = this.now();
			run.checkpoints[waiting.stepId] = {
				stepId: waiting.stepId,
				status: 'completed',
				attempt: existing?.attempt ?? 1,
				idempotencyKey: existing?.idempotencyKey ?? idempotencyKey(run, waiting.stepId),
				startedAt: existing?.startedAt ?? timestamp,
				finishedAt: timestamp,
				output: cloneJson(options.input, 'Human resume input'),
			};
			delete run.waiting;
			run.status = 'running';
			run.updatedAt = timestamp;
			await this.store.save(run);
			return this.launch(runId, options.signal).promise;
		}

		if (run.status === 'needs_review' || run.status === 'failed') {
			const retry = [...new Set(options.retryStepIds ?? [])];
			if (!retry.length) throw new Error('retryStepIds is required to resume a needs_review or failed workflow');
			for (const stepId of retry) {
				const checkpoint = run.checkpoints[stepId];
				if (!checkpoint) throw new Error(`Workflow checkpoint not found: ${stepId}`);
				if (run.status === 'needs_review' && checkpoint.status !== 'running') {
					throw new Error(`Only interrupted checkpoints can be retried from needs_review: ${stepId}`);
				}
				if (run.status === 'failed' && checkpoint.status !== 'failed') {
					throw new Error(`Only failed checkpoints can be retried from failed: ${stepId}`);
				}
				delete run.checkpoints[stepId];
			}
			run.status = 'running';
			run.error = undefined;
			run.finishedAt = undefined;
			run.updatedAt = this.now();
			await this.store.save(run);
			return this.launch(runId, options.signal, new Set(retry)).promise;
		}

		if (run.status === 'pending' || run.status === 'running') {
			return this.launch(runId, options.signal, new Set(options.retryStepIds ?? [])).promise;
		}
		throw new Error(`Workflow run cannot be resumed from status ${run.status}`);
	}

	private definitionFor(run: WorkflowRun): RegisteredDefinition {
		const registered = this.definitions.get(run.definitionId);
		if (!registered) throw new Error(`Workflow definition not registered: ${run.definitionId}`);
		if (registered.version !== run.definitionVersion) {
			throw new Error(`Workflow definition version mismatch for ${run.definitionId}`);
		}
		return registered;
	}

	private planContextFor(run: WorkflowRun, signal?: AbortSignal): WorkflowPlanContext {
		const results: Record<string, unknown> = {};
		for (const checkpoint of Object.values(run.checkpoints)) {
			if (checkpoint.status === 'completed') results[checkpoint.stepId] = checkpoint.output;
		}
		return {
			runId: run.id,
			definitionId: run.definitionId,
			input: cloneJson(run.input, 'Workflow input'),
			results: cloneJson(results, 'Workflow results'),
			signal,
		};
	}

	private launch(runId: string, signal?: AbortSignal, approvedRecovery: ReadonlySet<string> = new Set()): ActiveRun {
		const existing = this.active.get(runId);
		if (existing) return existing;
		const controller = new AbortController();
		const forwardAbort = () => controller.abort(signal?.reason);
		if (signal?.aborted) forwardAbort();
		else signal?.addEventListener('abort', forwardAbort, { once: true });
		const promise = this.executeRun(runId, controller.signal, approvedRecovery).finally(() => {
			signal?.removeEventListener('abort', forwardAbort);
			if (this.active.get(runId)?.promise === promise) this.active.delete(runId);
		});
		const active = { promise, controller };
		this.active.set(runId, active);
		return active;
	}

	private async executeRun(
		runId: string,
		signal: AbortSignal,
		approvedRecovery: ReadonlySet<string>,
	): Promise<WorkflowRun> {
		const run = await this.store.load(runId);
		if (!run) throw new Error(`Workflow run not found: ${runId}`);
		const registered = this.definitionFor(run);
		if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') return run;
		if (run.status === 'waiting') return run;

		const interrupted = Object.values(run.checkpoints).filter(checkpoint => checkpoint.status === 'running');
		const blocked = interrupted.filter(checkpoint => {
			if (approvedRecovery.has(checkpoint.stepId)) return false;
			const step = registered.steps.get(checkpoint.stepId);
			return !step || step.kind !== 'task' || (step.idempotency ?? 'none') === 'none';
		});
		if (blocked.length > 0) {
			run.status = 'needs_review';
			run.error = `Interrupted step(s) may have applied side effects: ${blocked.map(entry => entry.stepId).join(', ')}. ` +
				'Resume with retryStepIds to explicitly allow another attempt.';
			run.updatedAt = this.now();
			await this.store.save(cloneJson(run, 'workflow run'));
			return run;
		}
		for (const checkpoint of interrupted) delete run.checkpoints[checkpoint.stepId];
		run.status = 'running';
		run.error = undefined;
		run.waiting = undefined;
		run.finishedAt = undefined;
		run.updatedAt = this.now();
		await this.store.save(cloneJson(run, 'workflow run'));

		const results: Record<string, unknown> = {};
		for (const checkpoint of Object.values(run.checkpoints)) {
			if (checkpoint.status === 'completed') results[checkpoint.stepId] = checkpoint.output;
		}
		const state: ExecutionState = {
			run,
			definition: registered,
			store: this.store,
			now: this.now,
			signal,
			results,
			queue: { tail: Promise.resolve() },
		};

		try {
			const output = cloneJson(await executeSteps(registered.definition.steps, state), 'Workflow output');
			signal.throwIfAborted();
			state.run.status = 'completed';
			state.run.output = output;
			state.run.finishedAt = state.now();
			delete state.run.waiting;
			delete state.run.error;
			await persist(state);
			return cloneJson(state.run, 'workflow run');
		} catch (error) {
			if (error instanceof WorkflowPause) return cloneJson(state.run, 'workflow run');
			if (signal.aborted) return this.markCancelled(state.run);
			state.run.status = 'failed';
			state.run.error = error instanceof WorkflowFailure ? error.message : errorMessage(error);
			state.run.finishedAt = state.now();
			await persist(state);
			return cloneJson(state.run, 'workflow run');
		}
	}

	private async markCancelled(run: WorkflowRun): Promise<WorkflowRun> {
		const current = await this.store.load(run.id) ?? run;
		if (current.status === 'completed') return current;
		current.status = 'cancelled';
		current.error = 'Workflow cancelled';
		current.finishedAt = this.now();
		current.updatedAt = current.finishedAt;
		delete current.waiting;
		await this.store.save(cloneJson(current, 'workflow run'));
		return cloneJson(current, 'workflow run');
	}
}
