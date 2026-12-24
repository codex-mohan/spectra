#!/usr/bin/env bun
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	computeSourceDigest,
	defaultRunId,
	hashFile,
	readGitInfo,
	validateManifest,
} from './lib/manifest.js';
import { importHarborJob } from './lib/harbor-import.js';
import { computeReport, renderReportMarkdown } from './lib/report.js';
import {
	assertFile,
	buildHarborArguments,
	harborEnvironment,
	harborJobDirectory,
	parseDatasetReference,
	parseModelReference,
	packageVersion,
	readHarborVersion,
	readSecretValues,
	relativePosix,
	resolveHarborBinary,
	resolveMaybeRelative,
	selectedTaskIds,
} from './lib/runner.js';
import { createRunDirectory, writeManifest, writeReport } from './lib/store.js';
import type {
	ApprovalMode,
	BenchmarkManifest,
	ConditionPin,
	VerifierMode,
} from './lib/types.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const benchmarksDir = join(root, 'benchmarks');
const harborAdapterDir = join(benchmarksDir, 'harbor');

const DEFAULT_TOOLS = [
	'read',
	'write',
	'edit',
	'glob',
	'grep',
	'bash',
	'web_fetch',
	'web_search',
	'lsp',
	'memory',
	'task',
	'job',
	'todo',
];

interface CliOptions {
	dataset?: string;
	tasks: string[];
	trials: number;
	model: string;
	effort: string;
	maxTurns: number;
	maxTimeMs: number;
	maxCostUsd: number | null;
	agentName: string;
	approvalMode: ApprovalMode;
	provider?: string;
	binary?: string;
	branchcut?: string;
	harbor?: string;
	harborConfig?: string;
	authFile: string;
	runId?: string;
	output: string;
	networkMode: ConditionPin['networkMode'];
	allowedHosts: string[];
	verifierMode: VerifierMode;
	tools: string[];
	concurrency: number;
	smoke: boolean;
	build: boolean;
	dryRun: boolean;
	quiet: boolean;
	help: boolean;
}

function usage(exitCode = 2): never {
	process.stderr.write(
		'Usage: bun benchmarks/run.ts --dataset <org/name@sha256:...> --task <task> [options]\n' +
		'Options: --trials 3 --model opencode-go/deepseek-v4.1-flash --effort none\n' +
		'         --max-turns 12 --max-time-ms 180000 [--max-cost USD]\n' +
		'         --network-mode allowlist --allow-host opencode.ai\n' +
		'         --verifier-mode shared|separate --binary <spectra-linux> --branchcut <linux>\n' +
		'         --harbor <harbor-cli> [--harbor-config <job.json>] --output benchmarks/results --smoke|--full --build --dry-run\n',
	);
	process.exit(exitCode);
}

function positiveInteger(value: string, label: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${label} must be a positive integer.`);
	return parsed;
}

function parseArgs(argv: string[]): CliOptions {
	const options: CliOptions = {
		tasks: [],
		trials: 3,
		model: 'opencode-go/deepseek-v4.1-flash',
		effort: 'none',
		maxTurns: 12,
		maxTimeMs: 180_000,
		maxCostUsd: null,
		agentName: 'build',
		approvalMode: 'yolo',
		authFile: join(process.env.SPECTRA_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.spectra'), 'auth.json'),
		output: join(benchmarksDir, 'results'),
		networkMode: 'allowlist',
		allowedHosts: [],
		verifierMode: 'shared',
		tools: [...DEFAULT_TOOLS],
		concurrency: 1,
		smoke: true,
		build: false,
		dryRun: false,
		quiet: false,
		help: false,
	};

	const next = (index: number, label: string): [string, number] => {
		const value = argv[index + 1];
		if (value === undefined) throw new Error(`Missing value for ${label}.`);
		return [value, index + 1];
	};

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		switch (arg) {
			case '--help': case '-h': options.help = true; break;
			case '--dataset': { const [value, nextIndex] = next(index, arg); options.dataset = value; index = nextIndex; break; }
			case '--task': case '--include-task-name': { const [value, nextIndex] = next(index, arg); options.tasks.push(value); index = nextIndex; break; }
			case '--trials': case '--n-samples': { const [value, nextIndex] = next(index, arg); options.trials = positiveInteger(value, arg); index = nextIndex; break; }
			case '--model': { const [value, nextIndex] = next(index, arg); options.model = value; index = nextIndex; break; }
			case '--effort': { const [value, nextIndex] = next(index, arg); options.effort = value; index = nextIndex; break; }
			case '--max-turns': { const [value, nextIndex] = next(index, arg); options.maxTurns = positiveInteger(value, arg); index = nextIndex; break; }
			case '--max-time-ms': { const [value, nextIndex] = next(index, arg); options.maxTimeMs = positiveInteger(value, arg); index = nextIndex; break; }
			case '--max-cost': {
				const [value, nextIndex] = next(index, arg);
				const parsed = Number(value);
				if (!Number.isFinite(parsed) || parsed < 0) throw new Error('--max-cost must be a non-negative number.');
				options.maxCostUsd = parsed;
				index = nextIndex;
				break;
			}
			case '--agent': { const [value, nextIndex] = next(index, arg); options.agentName = value; index = nextIndex; break; }
			case '--approval-mode': {
				const [value, nextIndex] = next(index, arg);
				if (value !== 'always-ask' && value !== 'write' && value !== 'yolo') throw new Error('Invalid approval mode.');
				options.approvalMode = value;
				index = nextIndex;
				break;
			}
			case '--provider': { const [value, nextIndex] = next(index, arg); options.provider = value; index = nextIndex; break; }
			case '--binary': { const [value, nextIndex] = next(index, arg); options.binary = value; index = nextIndex; break; }
			case '--branchcut': { const [value, nextIndex] = next(index, arg); options.branchcut = value; index = nextIndex; break; }
			case '--harbor': { const [value, nextIndex] = next(index, arg); options.harbor = value; index = nextIndex; break; }
			case '--harbor-config': { const [value, nextIndex] = next(index, arg); options.harborConfig = value; index = nextIndex; break; }
			case '--auth-file': { const [value, nextIndex] = next(index, arg); options.authFile = value; index = nextIndex; break; }
			case '--run-id': { const [value, nextIndex] = next(index, arg); options.runId = value; index = nextIndex; break; }
			case '--output': { const [value, nextIndex] = next(index, arg); options.output = value; index = nextIndex; break; }
			case '--network-mode': {
				const [value, nextIndex] = next(index, arg);
				if (value !== 'public' && value !== 'no-network' && value !== 'allowlist') throw new Error('Invalid network mode.');
				options.networkMode = value;
				index = nextIndex;
				break;
			}
			case '--allow-host': { const [value, nextIndex] = next(index, arg); options.allowedHosts.push(value); index = nextIndex; break; }
			case '--verifier-mode': {
				const [value, nextIndex] = next(index, arg);
				if (value !== 'shared' && value !== 'separate') throw new Error('Invalid verifier mode.');
				options.verifierMode = value;
				index = nextIndex;
				break;
			}
			case '--tools': {
				const [value, nextIndex] = next(index, arg);
				options.tools = [...new Set(value.split(',').map((tool) => tool.trim()).filter(Boolean))];
				if (options.tools.length === 0) throw new Error('--tools must contain at least one tool.');
				index = nextIndex;
				break;
			}
			case '--concurrency': case '-n': { const [value, nextIndex] = next(index, arg); options.concurrency = positiveInteger(value, arg); index = nextIndex; break; }
			case '--smoke': options.smoke = true; break;
			case '--full': options.smoke = false; break;
			case '--build': options.build = true; break;
			case '--dry-run': options.dryRun = true; break;
			case '--quiet': case '-q': options.quiet = true; break;
			default: throw new Error(`Unknown option: ${arg}`);
		}
	}
	return options;
}

async function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
	return await new Promise<number>((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd: root,
			env,
			stdio: 'inherit',
			windowsHide: true,
		});
		child.once('error', reject);
		child.once('close', (code) => resolvePromise(code ?? 1));
	});
}

async function buildLinuxBinaries(): Promise<void> {
	const code = await runProcess(process.platform === 'win32' ? 'bun.exe' : 'bun', [
		'run', '--cwd', benchmarksDir, 'build:linux',
	], process.env);
	if (code !== 0) throw new Error(`Linux benchmark binary build failed with exit code ${code}.`);
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
	usage(0);
}
if (!options.dataset) throw new Error('--dataset is required.');
if (options.tasks.length === 0) throw new Error('At least one --task is required.');

const dataset = parseDatasetReference(options.dataset);
const selectedTasks = selectedTaskIds(options.tasks, dataset.taskOrg);
const model = parseModelReference(options.model, options.provider, options.effort);
const runId = options.runId ?? defaultRunId('spectra');
const binaryPath = resolveMaybeRelative(root, options.binary ?? join(benchmarksDir, 'harbor', 'bin', 'spectra-linux-x64'));
const branchcutPath = resolveMaybeRelative(
	root,
	options.branchcut
		?? process.env.SPECTRA_BENCH_BRANCHCUT_BINARY
		?? join(benchmarksDir, 'harbor', 'bin', 'branchcut-linux-x64'),
);
const harborBinary = resolveHarborBinary(root, options.harbor);
const authFile = resolveMaybeRelative(root, options.authFile);
const harborConfig = options.harborConfig ? resolveMaybeRelative(root, options.harborConfig) : undefined;

if (options.build) await buildLinuxBinaries();
assertFile(binaryPath, 'Spectra Linux benchmark binary');
assertFile(branchcutPath, 'Branchcut Linux binary');
if (harborConfig) assertFile(harborConfig, 'Harbor job config');
const harborVersion = readHarborVersion(harborBinary);
const repo = { ...readGitInfo(root), sourceDigest: computeSourceDigest(root) };
const allowedHosts = options.allowedHosts.length > 0
	? options.allowedHosts
	: options.networkMode === 'allowlist' && model.provider === 'opencode-go'
		? ['opencode.ai']
		: [];

const manifestBase: BenchmarkManifest = validateManifest({
	schemaVersion: 1,
	runId,
	smoke: options.smoke,
	dataset: dataset.pin,
	taskSelection: selectedTasks,
	harness: { name: 'harbor', version: harborVersion, packageSpec: `harbor==${harborVersion}` },
	repo,
	spectra: {
		version: packageVersion(root, 'packages/code'),
		buildCommand: 'bun run --cwd benchmarks build:linux',
		binaryRelativePath: relativePosix(root, binaryPath),
		binarySha256: hashFile(binaryPath),
		branchcutBinaryRelativePath: relativePosix(root, branchcutPath),
		branchcutSha256: hashFile(branchcutPath),
	},
	model,
	budgets: {
		maxTurns: options.maxTurns,
		maxTimeMs: options.maxTimeMs,
		maxCostUsd: options.maxCostUsd,
	},
	conditions: {
		tools: options.tools,
		toolset: 'spectra-code-builtins',
		agent: options.agentName,
		networkMode: options.networkMode,
		allowedHosts: options.networkMode === 'public' ? [] : allowedHosts,
		verifierMode: options.verifierMode,
		unattended: options.approvalMode === 'yolo',
	},
	trialsPerTask: options.trials,
	provenance: {
		argv: process.argv,
		cwd: root,
		platform: `${process.platform}-${process.arch}`,
		startedAt: new Date().toISOString(),
		operator: process.env.USERNAME || process.env.USER || undefined,
	},
});

const previewCommand = [
	harborBinary,
	...buildHarborArguments({
		manifest: manifestBase,
		spectraBinary: binaryPath,
		branchcutBinary: branchcutPath,
		authFile,
		harborConfig,
		jobsDir: '<run-dir>/harbor',
		nConcurrent: options.concurrency,
		quiet: options.quiet,
	}),
];
manifestBase.provenance.harborCommand = previewCommand;

if (options.dryRun) {
	process.stdout.write(`${JSON.stringify({ manifest: manifestBase, command: previewCommand }, null, 2)}\n`);
	process.exit(0);
}

const runDir = createRunDirectory(options.output, runId);
const jobsDir = join(runDir, 'harbor');
const harborArgs = buildHarborArguments({
	manifest: manifestBase,
	spectraBinary: binaryPath,
	branchcutBinary: branchcutPath,
	authFile,
	harborConfig,
	jobsDir,
	nConcurrent: options.concurrency,
	quiet: options.quiet,
});
manifestBase.provenance.harborCommand = [harborBinary, ...harborArgs];
writeManifest(runDir, manifestBase);

const harborCode = await runProcess(
	harborBinary,
	harborArgs,
	harborEnvironment(harborAdapterDir),
);
manifestBase.provenance.finishedAt = new Date().toISOString();
writeManifest(runDir, manifestBase);

const jobDir = harborJobDirectory(runDir, runId);
if (!existsSync(jobDir)) {
	process.stderr.write(`Harbor exited with code ${harborCode} before creating ${jobDir}.\n`);
	process.exit(harborCode === 0 ? 1 : harborCode);
}
const knownSecrets = readSecretValues(authFile);
const summary = importHarborJob(runDir, jobDir, manifestBase, { knownSecrets });
const report = computeReport(manifestBase, summary.trials);
const markdown = renderReportMarkdown(report, manifestBase);
writeReport(runDir, report, markdown);

process.stdout.write(`${JSON.stringify({
	runDir,
	jobDir,
	harborExitCode: harborCode,
	importedTrials: summary.imported,
	sampleSize: report.sampleSize,
	passAt1: report.metrics.passAt1,
	passAt3: report.metrics.passAt3,
	costPerSolveUsd: report.metrics.costPerSolveUsd,
	rankingEligible: report.rankingEligible,
	report: join(runDir, 'report.md'),
}, null, 2)}\n`);
process.exitCode = harborCode === 0 ? 0 : 1;
