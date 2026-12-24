import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BenchmarkManifest, DatasetPin, FailureClass, VerifierMode } from './types.js';

export const MAX_TURNS = 100;
export const MAX_TIME_MS = 3_600_000;
const VALID_VERIFIER_MODES: readonly VerifierMode[] = ['separate', 'shared'];
const VALID_FAILURE_CLASSES: readonly FailureClass[] = [
	'none',
	'task_failure',
	'verifier_failure',
	'timeout',
	'budget_exhausted',
	'policy_denied',
	'agent_error',
	'infrastructure_error',
	'cancelled',
];

export function sha256Hex(input: string | Uint8Array): string {
	return createHash('sha256').update(input).digest('hex');
}

export function hashFile(path: string): string {
	return sha256Hex(readFileSync(path));
}

function runGit(root: string, args: string[]): string {
	return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function readGitInfo(root: string): BenchmarkManifest['repo'] {
	const commit = runGit(root, ['rev-parse', 'HEAD']);
	const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
	const dirty = runGit(root, ['status', '--porcelain']).length > 0;
	return { commit, branch, dirty };
}

export function computeSourceDigest(root: string): string {
	const paths = [
		'benchmarks',
		'packages/code/src',
		'packages/agent/src',
		'packages/ai/src',
	];
	const files = runGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...paths])
		.split(/\r?\n/)
		.filter(Boolean)
		.filter((file) => !file.startsWith('benchmarks/results/'))
		.filter((file) => !file.startsWith('benchmarks/.cache/'))
		.filter((file) => !file.startsWith('benchmarks/harbor/bin/'))
		.filter((file) => !file.startsWith('benchmarks/node_modules/'))
		.sort();
	const hash = createHash('sha256');
	for (const file of files) {
		const absolute = join(root, file);
		if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
		hash.update(file);
		hash.update('\0');
		hash.update(readFileSync(absolute));
		hash.update('\0');
	}
	return hash.digest('hex');
}

export function defaultRunId(prefix = 'spectra'): string {
	const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
	return `${prefix}-${stamp.toLowerCase()}-${sha256Hex(`${process.hrtime.bigint()}:${Math.random()}`).slice(0, 8)}`;
}

export function validateManifest(value: unknown): BenchmarkManifest {
	if (!value || typeof value !== 'object') throw new Error('Manifest must be a JSON object.');
	const manifest = value as Partial<BenchmarkManifest>;
	if (manifest.schemaVersion !== 1) throw new Error('Manifest schemaVersion must be 1.');
	if (typeof manifest.runId !== 'string' || !/^[a-z0-9][a-z0-9._-]{2,100}$/i.test(manifest.runId)) {
		throw new Error('Manifest runId must be a stable ASCII identifier.');
	}
	if (typeof manifest.smoke !== 'boolean') throw new Error('Manifest smoke must be boolean.');
	validateDataset(manifest.dataset);
	if (!Array.isArray(manifest.taskSelection) || manifest.taskSelection.length === 0 ||
		manifest.taskSelection.some((task) => typeof task !== 'string' || !task.trim())) {
		throw new Error('Manifest taskSelection must contain at least one task id.');
	}
	const harness = manifest.harness;
	if (!harness || harness.name !== 'harbor' || typeof harness.version !== 'string' ||
		typeof harness.packageSpec !== 'string') {
		throw new Error('Manifest harness must pin Harbor name, version, and package spec.');
	}
	const repo = manifest.repo;
	if (!repo || typeof repo.commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(repo.commit) ||
		typeof repo.dirty !== 'boolean') {
		throw new Error('Manifest repo must pin a commit hash and dirty flag.');
	}
	const spectra = manifest.spectra;
	if (!spectra || typeof spectra.version !== 'string' || typeof spectra.buildCommand !== 'string' ||
		typeof spectra.binaryRelativePath !== 'string') {
		throw new Error('Manifest spectra must pin version, build command, and binary path.');
	}
	const model = manifest.model;
	if (!model || typeof model.id !== 'string' || typeof model.provider !== 'string' ||
		typeof model.reasoningEffort !== 'string' || model.reference !== `${model.provider}/${model.id}`) {
		throw new Error('Manifest model must pin provider, id, reference, and reasoning effort.');
	}
	const budgets = manifest.budgets;
	if (!budgets || !Number.isInteger(budgets.maxTurns) || budgets.maxTurns < 1 || budgets.maxTurns > MAX_TURNS ||
		!Number.isFinite(budgets.maxTimeMs) || budgets.maxTimeMs < 1000 || budgets.maxTimeMs > MAX_TIME_MS ||
		(budgets.maxCostUsd !== null && (!Number.isFinite(budgets.maxCostUsd) || budgets.maxCostUsd < 0))) {
		throw new Error('Manifest budgets contain invalid maxTurns, maxTimeMs, or maxCostUsd.');
	}
	const conditions = manifest.conditions;
	if (!conditions || !Array.isArray(conditions.tools) || conditions.tools.length === 0 ||
		typeof conditions.toolset !== 'string' || !conditions.toolset ||
		!['public', 'no-network', 'allowlist'].includes(conditions.networkMode) ||
		!Array.isArray(conditions.allowedHosts) ||
		!VALID_VERIFIER_MODES.includes(conditions.verifierMode as VerifierMode) ||
		typeof conditions.unattended !== 'boolean') {
		throw new Error('Manifest conditions must pin tools, network mode, verifier mode, and unattended mode.');
	}
	const trialsPerTask = manifest.trialsPerTask;
	if (typeof trialsPerTask !== 'number' || !Number.isInteger(trialsPerTask) || trialsPerTask < 1 || trialsPerTask > 20) {
		throw new Error('Manifest trialsPerTask must be an integer from 1 to 20.');
	}
	const provenance = manifest.provenance;
	if (!provenance || !Array.isArray(provenance.argv) || typeof provenance.cwd !== 'string' ||
		typeof provenance.platform !== 'string') {
		throw new Error('Manifest provenance must include argv, cwd, and platform.');
	}
	return manifest as BenchmarkManifest;
}

function validateDataset(dataset: DatasetPin | undefined): void {
	if (!dataset || typeof dataset !== 'object') throw new Error('Manifest dataset is required.');
	if (!['harbor-package', 'local'].includes(dataset.kind)) throw new Error('Manifest dataset kind is invalid.');
	if (typeof dataset.name !== 'string' || !dataset.name.trim() ||
		typeof dataset.version !== 'string' || !dataset.version.trim()) {
		throw new Error('Manifest dataset must pin name and version.');
	}
	if (dataset.kind === 'local' && (typeof dataset.path !== 'string' || !dataset.path.trim())) {
		throw new Error('Local dataset manifests require dataset.path.');
	}
}

export function readManifest(path: string): BenchmarkManifest {
	const absolute = resolve(path);
	return validateManifest(JSON.parse(readFileSync(absolute, 'utf8')));
}

export function validateFailureClass(value: string): FailureClass {
	if (!VALID_FAILURE_CLASSES.includes(value as FailureClass)) {
		throw new Error(`Unknown failure class: ${value}`);
	}
	return value as FailureClass;
}

export function sanitizeTaskId(name: string): string {
	return name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'task';
}

export function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
