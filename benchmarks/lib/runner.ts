import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { collectSecretValues } from './redact.js';
import type { BenchmarkManifest, DatasetPin, ModelPin } from './types.js';

export interface DatasetSelection {
	pin: DatasetPin;
	reference: string;
	taskOrg: string;
}

export function parseDatasetReference(value: string): DatasetSelection {
	const trimmed = value.trim();
	const separator = trimmed.lastIndexOf('@');
	if (separator <= 0 || separator === trimmed.length - 1) {
		throw new Error('Dataset must be pinned as name@version, for example terminal-bench/terminal-bench-2-1@sha256:....');
	}
	const name = trimmed.slice(0, separator);
	const version = trimmed.slice(separator + 1);
	if (!name.includes('/')) throw new Error('Dataset name must include its organization.');
	return {
		pin: { kind: 'harbor-package', name, version },
		reference: `${name}@${version}`,
		taskOrg: name.split('/')[0]!,
	};
}

export function selectedTaskIds(tasks: readonly string[], taskOrg: string): string[] {
	const result: string[] = [];
	for (const task of tasks) {
		const trimmed = task.trim();
		if (!trimmed) continue;
		const id = trimmed.includes('/') ? trimmed : `${taskOrg}/${trimmed}`;
		if (!result.includes(id)) result.push(id);
	}
	return result;
}

export function parseModelReference(value: string, providerOverride?: string, reasoningEffort = 'none'): ModelPin {
	const trimmed = value.trim();
	if (!trimmed) throw new Error('Model reference must not be empty.');
	const separator = trimmed.indexOf('/');
	const provider = providerOverride?.trim() || (separator > 0 ? trimmed.slice(0, separator) : 'opencode-go');
	const id = separator > 0 ? trimmed.slice(separator + 1) : trimmed;
	if (!provider || !id) throw new Error('Model must be provider/model or use an explicit provider.');
	return { provider, id, reference: `${provider}/${id}`, reasoningEffort };
}

export function resolveHarborBinary(root: string, explicit?: string): string {
	if (explicit) return explicit;
	if (process.env.SPECTRA_HARBOR_BIN) return process.env.SPECTRA_HARBOR_BIN;
	const local = process.platform === 'win32'
		? join(root, 'benchmarks', '.cache', 'harbor-venv', 'Scripts', 'harbor.exe')
		: join(root, 'benchmarks', '.cache', 'harbor-venv', 'bin', 'harbor');
	if (existsSync(local)) return local;
	return process.platform === 'win32' ? 'harbor.exe' : 'harbor';
}

export function readHarborVersion(harborBinary: string): string {
	const output = execFileSync(harborBinary, ['--version'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
	const match = /\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?/.exec(output);
	if (!match) throw new Error(`Could not determine Harbor version from: ${output}`);
	return match[0];
}

export function relativePosix(root: string, path: string): string {
	const target = isAbsolute(path) ? path : resolve(root, path);
	return relative(root, target).replace(/\\/g, '/');
}

export function buildHarborArguments(input: {
	manifest: BenchmarkManifest;
	spectraBinary: string;
	branchcutBinary: string;
	authFile?: string;
	harborConfig?: string;
	jobsDir: string;
	nConcurrent: number;
	quiet?: boolean;
}): string[] {
	const { manifest, spectraBinary, branchcutBinary, authFile, harborConfig, jobsDir, nConcurrent } = input;
	const args = [
		'run',
		manifest.dataset.kind === 'harbor-package'
			? '--dataset'
			: '--path',
		manifest.dataset.kind === 'harbor-package'
			? `${manifest.dataset.name}@${manifest.dataset.version}`
			: manifest.dataset.path!,
	];
	if (harborConfig) args.push('--config', harborConfig);
	for (const task of manifest.taskSelection) args.push('--include-task-name', task);
	args.push(
		'--agent', 'spectra_agent:SpectraAgent',
		'--model', manifest.model.reference,
		'--effort', manifest.model.reasoningEffort,
		'--n-samples', String(manifest.trialsPerTask),
		'--jobs-dir', jobsDir,
		'--job-name', manifest.runId,
		'--n-concurrent', String(nConcurrent),
		'--yes',
		'--ak', `max_turns=${manifest.budgets.maxTurns}`,
		'--ak', `max_time_ms=${manifest.budgets.maxTimeMs}`,
		'--ak', `agent=${manifest.conditions.agent ?? 'build'}`,
		'--ak', `approval_mode=${manifest.conditions.unattended ? 'yolo' : 'write'}`,
		'--ak', `binary_path=${spectraBinary}`,
		'--ak', `branchcut_binary=${branchcutBinary}`,
	);
	if (manifest.budgets.maxCostUsd !== null) {
		args.push('--ak', `max_cost_usd=${manifest.budgets.maxCostUsd}`);
	}
	if (authFile) args.push('--ak', `auth_file=${authFile}`);
	if (manifest.conditions.networkMode !== 'public') {
		for (const host of manifest.conditions.allowedHosts) args.push('--allow-agent-host', host);
	}
	if (input.quiet) args.push('--quiet');
	return args;
}

export function readSecretValues(authFile: string): string[] {
	if (!existsSync(authFile)) return [];
	try {
		return collectSecretValues(JSON.parse(readFileSync(authFile, 'utf8')));
	} catch {
		return [];
	}
}

export function prependPythonPath(harborDir: string, existing = process.env.PYTHONPATH): string {
	const entries = existing ? existing.split(delimiter).filter(Boolean) : [];
	return [harborDir, ...entries.filter((entry) => entry !== harborDir)].join(delimiter);
}

export function defaultAuthFile(): string {
	return join(process.env.SPECTRA_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.spectra'), 'auth.json');
}

export function packageVersion(root: string, packagePath: string): string {
	const parsed = JSON.parse(readFileSync(join(root, packagePath, 'package.json'), 'utf8')) as { version?: unknown };
	if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
		throw new Error(`Package version is missing in ${packagePath}/package.json.`);
	}
	return parsed.version;
}

export function assertFile(path: string, label: string): void {
	if (!existsSync(path)) {
		throw new Error(`${label} not found at ${path}.`);
	}
}

export function resolveMaybeRelative(root: string, value: string): string {
	return isAbsolute(value) ? value : resolve(root, value);
}

export function harborJobDirectory(runDir: string, runId: string): string {
	return join(runDir, 'harbor', runId);
}

export function harborEnvironment(harborDir: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		PYTHONPATH: prependPythonPath(harborDir),
	};
}

