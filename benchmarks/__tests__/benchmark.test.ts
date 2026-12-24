import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyFailure } from '../lib/classify.js';
import { importHarborJob, canonicalHarborTaskId, readHarborJob } from '../lib/harbor-import.js';
import { validateManifest } from '../lib/manifest.js';
import { collectSecretValues, redactJsonLine, redactText, redactValue } from '../lib/redact.js';
import { computeReport, renderReportMarkdown, wilsonInterval } from '../lib/report.js';
import {
	buildHarborArguments,
	parseDatasetReference,
	parseModelReference,
	readSecretValues,
	selectedTaskIds,
} from '../lib/runner.js';
import { createRunDirectory, readTrials, writeManifest, writeReport } from '../lib/store.js';
import { parseSpectraJsonl } from '../lib/trajectory.js';
import type {
	AgentOutcome,
	BenchmarkManifest,
	BudgetPin,
	ConditionPin,
	TokenUsage,
	TrialRecord,
	VerifierOutcome,
} from '../lib/types.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'spectra-benchmark-'));
	temporaryDirectories.push(directory);
	return directory;
}

function makeManifest(overrides: {
	runId?: string;
	smoke?: boolean;
	taskSelection?: string[];
	trialsPerTask?: number;
	budgets?: Partial<BudgetPin>;
	conditions?: Partial<ConditionPin>;
} = {}): BenchmarkManifest {
	const base: BenchmarkManifest = {
		schemaVersion: 1,
		runId: overrides.runId ?? 'smoke-run',
		smoke: overrides.smoke ?? true,
		dataset: {
			kind: 'harbor-package',
			name: 'terminal-bench/terminal-bench-2-1',
			version: 'sha256:abcdef',
		},
		taskSelection: overrides.taskSelection ?? ['terminal-bench/overfit'],
		harness: { name: 'harbor', version: '0.30.0', packageSpec: 'harbor==0.30.0' },
		repo: {
			commit: 'abcdef0123456789',
			branch: 'main',
			dirty: false,
			sourceDigest: 'source-digest',
		},
		spectra: {
			version: '0.6.2',
			buildCommand: 'bun run --cwd benchmarks build:linux',
			binaryRelativePath: 'benchmarks/harbor/bin/spectra-linux-x64',
			binarySha256: 'binary-digest',
			branchcutBinaryRelativePath: 'benchmarks/harbor/bin/branchcut-linux-x64',
			branchcutSha256: 'branchcut-digest',
		},
		model: {
			id: 'deepseek-v4.1-flash',
			provider: 'opencode-go',
			reference: 'opencode-go/deepseek-v4.1-flash',
			reasoningEffort: 'none',
		},
		budgets: {
			maxTurns: 12,
			maxTimeMs: 1_000,
			maxCostUsd: 0.5,
			...overrides.budgets,
		},
		conditions: {
			tools: ['read', 'write', 'edit', 'glob', 'grep', 'bash'],
			toolset: 'spectra-code-builtins',
			agent: 'build',
			networkMode: 'allowlist',
			allowedHosts: ['opencode.ai'],
			verifierMode: 'shared',
			unattended: true,
			...overrides.conditions,
		},
		trialsPerTask: overrides.trialsPerTask ?? 3,
		provenance: {
			argv: ['bun', 'benchmarks/run.ts'],
			cwd: 'C:/repo',
			platform: 'win32-x64',
			startedAt: '2026-12-19T10:00:00.000Z',
			harborCommand: ['harbor', 'run'],
		},
	};
	return validateManifest(base);
}

function metrics(costUsd: number | null = 0.001, totalTokens = 120): TokenUsage {
	return {
		inputTokens: 90,
		cacheReadTokens: 10,
		cacheWriteTokens: 0,
		outputTokens: 20,
		totalTokens,
		costUsd,
	};
}

function makeTrial(overrides: {
	id?: string;
	taskId?: string;
	attempt?: number;
	agent?: Partial<AgentOutcome>;
	verifier?: Partial<VerifierOutcome>;
	metrics?: TokenUsage;
	raw?: Partial<TrialRecord['raw']>;
} = {}): TrialRecord {
	const agent: AgentOutcome = {
		status: 'completed',
		exitCode: 0,
		elapsedMs: 500,
		turns: 1,
		calls: 1,
		...overrides.agent,
	};
	const verifier: VerifierOutcome = {
		mode: 'shared',
		ran: true,
		passed: true,
		rewards: { reward: 1 },
		...overrides.verifier,
	};
	const failureClass = classifyFailure({
		agent,
		verifier,
		raw: {
			verifierResultPresent: verifier.ran,
			rewards: verifier.rewards,
			agentResultPresent: true,
			...overrides.raw,
		},
		budgets: { maxTurns: 12, maxTimeMs: 1_000, maxCostUsd: 0.5 },
	});
	return {
		schemaVersion: 1,
		id: overrides.id ?? `${overrides.taskId ?? 'terminal-bench/overfit'}__attempt-${overrides.attempt ?? 1}`,
		runId: 'smoke-run',
		smoke: true,
		taskId: overrides.taskId ?? 'terminal-bench/overfit',
		taskRawName: overrides.taskId ?? 'terminal-bench/overfit',
		attempt: overrides.attempt ?? 1,
		recordedAt: '2026-12-19T10:00:00.000Z',
		startedAt: '2026-12-19T10:00:00.000Z',
		finishedAt: '2026-12-19T10:00:01.000Z',
		elapsedMs: agent.elapsedMs,
		agent,
		metrics: overrides.metrics ?? metrics(),
		verifier,
		raw: {
			verifierResultPresent: verifier.ran,
			rewards: verifier.rewards,
			agentResultPresent: true,
			...overrides.raw,
		},
		failureClass,
		excluded: failureClass === 'infrastructure_error' || failureClass === 'verifier_failure' || failureClass === 'cancelled',
		exclusionReason: null,
		trajectoryPath: null,
		trajectorySha256: null,
		artifacts: { harborResultPath: 'trials/raw.json' },
	};
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('benchmark manifest and runner', () => {
	it('requires pinned dataset and model references', () => {
		expect(() => parseDatasetReference('terminal-bench/terminal-bench-2-1')).toThrow('pinned');
		expect(parseDatasetReference('terminal-bench/terminal-bench-2-1@sha256:abc')).toMatchObject({
			pin: { name: 'terminal-bench/terminal-bench-2-1', version: 'sha256:abc' },
			reference: 'terminal-bench/terminal-bench-2-1@sha256:abc',
			taskOrg: 'terminal-bench',
		});
		expect(parseModelReference('opencode-go/deepseek-v4.1-flash', undefined, 'none')).toEqual({
			id: 'deepseek-v4.1-flash',
			provider: 'opencode-go',
			reference: 'opencode-go/deepseek-v4.1-flash',
			reasoningEffort: 'none',
		});
	});

	it('normalizes and deduplicates selected task names', () => {
		expect(selectedTaskIds(['overfit', 'terminal-bench/overfit', 'other'], 'terminal-bench')).toEqual([
			'terminal-bench/overfit',
			'terminal-bench/other',
		]);
	});

	it('rejects malformed manifests', () => {
		expect(() => validateManifest({ ...makeManifest(), trialsPerTask: 0 })).toThrow('trialsPerTask');
		expect(() => validateManifest({ ...makeManifest(), budgets: { ...makeManifest().budgets, maxTurns: 101 } })).toThrow('maxTurns');
		expect(() => validateManifest({ ...makeManifest(), dataset: { kind: 'local', name: 'x', version: '1' } })).toThrow('dataset.path');
	});

	it('builds a pinned Harbor command with agent, budget, and host controls', () => {
		const manifest = makeManifest();
		const args = buildHarborArguments({
			manifest,
			spectraBinary: '/tmp/spectra',
			branchcutBinary: '/tmp/branchcut',
			authFile: '/tmp/auth.json',
			harborConfig: '/tmp/harbor.json',
			jobsDir: '/tmp/run/harbor',
			nConcurrent: 2,
			quiet: true,
		});
		expect(args).toEqual(expect.arrayContaining([
			'run',
			'--dataset',
			'terminal-bench/terminal-bench-2-1@sha256:abcdef',
			'--include-task-name',
			'terminal-bench/overfit',
			'--agent',
			'spectra_agent:SpectraAgent',
			'--config',
			'/tmp/harbor.json',
			'--model',
			'opencode-go/deepseek-v4.1-flash',
			'--effort',
			'none',
			'--n-samples',
			'3',
			'--jobs-dir',
			'/tmp/run/harbor',
			'--job-name',
			'smoke-run',
			'--n-concurrent',
			'2',
			'--yes',
			'--quiet',
			'--allow-agent-host',
			'opencode.ai',
			'--ak',
			'max_turns=12',
			'--ak',
			'max_time_ms=1000',
			'--ak',
			'max_cost_usd=0.5',
		]));

		const publicManifest = makeManifest({
			conditions: {
				networkMode: 'public',
				allowedHosts: [],
				verifierMode: 'shared',
				unattended: true,
			},
			budgets: { maxCostUsd: null },
		});
		const publicArgs = buildHarborArguments({
			manifest: publicManifest,
			spectraBinary: '/tmp/spectra',
			branchcutBinary: '/tmp/branchcut',
			jobsDir: '/tmp/run/harbor',
			nConcurrent: 1,
		});
		expect(publicArgs).not.toContain('--allow-agent-host');
		expect(publicArgs.some((arg) => arg.startsWith('max_cost_usd='))).toBe(false);
	});
});

describe('classification and reports', () => {
	const budgets: BudgetPin = { maxTurns: 12, maxTimeMs: 1_000, maxCostUsd: 0.5 };

	function classify(input: {
		status?: string;
		elapsedMs?: number;
		exitCode?: number | null;
		error?: string;
		passed?: boolean | null;
		verifierRan?: boolean;
		verifierError?: string;
		rawException?: { exceptionType?: string; exceptionMessage?: string };
		rawVerifierPresent?: boolean;
	}) {
		return classifyFailure({
			agent: {
				status: input.status ?? 'completed',
				exitCode: input.exitCode ?? 0,
				elapsedMs: input.elapsedMs ?? 100,
				turns: 1,
				calls: 1,
				...(input.error ? { error: input.error } : {}),
			},
			verifier: {
				mode: 'shared',
				ran: input.verifierRan ?? true,
				passed: input.passed ?? true,
				rewards: input.passed === false ? { reward: 0 } : { reward: 1 },
				...(input.verifierError ? { error: input.verifierError } : {}),
			},
			raw: {
				...(input.rawException?.exceptionType ? { exceptionType: input.rawException.exceptionType } : {}),
				...(input.rawException?.exceptionMessage ? { exceptionMessage: input.rawException.exceptionMessage } : {}),
				verifierResultPresent: input.rawVerifierPresent ?? true,
				rewards: { reward: input.passed === false ? 0 : 1 },
				agentResultPresent: true,
			},
			budgets,
		});
	}

	it('distinguishes pass, task failure, timeout, verifier, infrastructure, policy, and budget outcomes', () => {
		expect(classify({})).toBe('none');
		expect(classify({ passed: false })).toBe('task_failure');
		expect(classify({ status: 'interrupted', elapsedMs: 950 })).toBe('timeout');
		expect(classify({ verifierRan: false, passed: null })).toBe('verifier_failure');
		expect(classify({ rawException: { exceptionType: 'ApiError', exceptionMessage: 'ECONNREFUSED' } })).toBe('infrastructure_error');
		expect(classify({ status: 'denied' })).toBe('policy_denied');
		expect(classify({ status: 'budget_exhausted' })).toBe('budget_exhausted');
		expect(classify({ status: 'interrupted', elapsedMs: 100 })).toBe('cancelled');
	});

	it('computes sample coverage, Wilson intervals, cost per solve, exclusions, and ranking eligibility', () => {
		const manifest = makeManifest({ smoke: false, taskSelection: ['terminal-bench/overfit', 'terminal-bench/slow'], trialsPerTask: 3 });
		const trials: TrialRecord[] = [
			makeTrial({ taskId: 'terminal-bench/overfit', attempt: 1, verifier: { passed: false, rewards: { reward: 0 } }, metrics: metrics(0.1) }),
			makeTrial({ taskId: 'terminal-bench/overfit', attempt: 2, metrics: metrics(0.2) }),
			makeTrial({ taskId: 'terminal-bench/overfit', attempt: 3, metrics: metrics(0.3) }),
			makeTrial({ taskId: 'terminal-bench/slow', attempt: 1, agent: { status: 'interrupted', elapsedMs: 950 }, verifier: { ran: false, passed: null, rewards: null }, metrics: metrics(0.4) }),
			makeTrial({ taskId: 'terminal-bench/slow', attempt: 2, verifier: { ran: false, passed: null, rewards: null, error: 'verifier crashed' }, metrics: metrics(0.5) }),
			makeTrial({ taskId: 'terminal-bench/slow', attempt: 3, agent: { status: 'error', error: 'ECONNREFUSED' }, verifier: { ran: false, passed: null, rewards: null }, raw: { exceptionType: 'ApiError', exceptionMessage: 'ECONNREFUSED' } }),
		];
		const report = computeReport(manifest, trials, new Date('2026-12-19T12:00:00.000Z'));

		expect(report.sampleSize).toEqual({ trials: 6, validTaskAttempts: 4, eligibleTasksForPassAt3: 1 });
		expect(report.metrics.passAt1.successes).toBe(2);
		expect(report.metrics.passAt1.attempts).toBe(4);
		expect(report.metrics.passAt1.rate).toBe(0.5);
		expect(report.metrics.passAt3.solvedTasks).toBe(1);
		expect(report.metrics.passAt3.eligibleTasks).toBe(1);
		expect(report.metrics.totalCostUsd).toBeCloseTo(1.0);
		expect(report.metrics.costPerSolveUsd).toBeCloseTo(0.5);
		expect(report.exclusions).toHaveLength(2);
		expect(report.rankingEligible).toBe(false);
		expect(report.rankingReason).toContain('Pass@3 requires three valid attempts');
		expect(report.coverage.completeTasks).toContain('terminal-bench/overfit');
		expect(report.coverage.completeTasks).toContain('terminal-bench/slow');
		expect(wilsonInterval(2, 4)[0]).toBeLessThan(0.5);
		expect(wilsonInterval(2, 4)[1]).toBeGreaterThan(0.5);
	});

	it('renders provenance, smoke warnings, coverage, and raw trial digests', () => {
		const manifest = makeManifest();
		const report = computeReport(manifest, [makeTrial()], new Date('2026-12-19T12:00:00.000Z'));
		const markdown = renderReportMarkdown(report, manifest);
		expect(markdown).toContain('SMOKE BASELINE (NOT RANKING ELIGIBLE)');
		expect(markdown).toContain('Branchcut binary');
		expect(markdown).toContain('opencode-go/deepseek-v4.1-flash');
		expect(markdown).toContain('Raw Evidence');
		expect(markdown).toContain('Pass@3 / three-attempt reliability');
	});
});

describe('redaction, trajectory parsing, storage, and Harbor import', () => {
	it('redacts known secrets, sensitive keys, headers, and secret-shaped values', () => {
		const secrets = collectSecretValues({
			auth: { apiKey: 'known-secret', nested: [{ token: 'nested-secret' }] },
		});
		expect(secrets).toEqual(expect.arrayContaining(['known-secret', 'nested-secret']));
		expect(redactText('known-secret sk-abcdefghijklmnop Authorization: Bearer abcdefghijklmnop', secrets))
			.not.toContain('abcdefghijklmnop');
		expect(redactValue({ api_key: 'known-secret', message: 'known-secret' }, secrets)).toEqual({
			api_key: '[REDACTED]',
			message: '[REDACTED]',
		});
		const line = redactJsonLine('{"api_key":"known-secret","value":1}', secrets);
		expect(line).toContain('[REDACTED]');
		expect(line).not.toContain('known-secret');
	});

	it('parses Spectra JSONL metrics and sanitizes trajectory lines', () => {
		const input = [
			JSON.stringify({ type: 'event', event: { type: 'turn_start' } }),
			JSON.stringify({
				type: 'event',
				event: {
					type: 'message_end',
					message: {
						role: 'assistant',
						content: [{ type: 'text', text: 'token=known-secret' }],
						usage: {
							input: 10,
							cacheRead: 5,
							cacheWrite: 0,
							output: 4,
							totalTokens: 19,
							cost: { total: 0.002 },
						},
					},
				},
			}),
			JSON.stringify({ type: 'event', event: { type: 'tool_execution_start' } }),
			JSON.stringify({ type: 'terminal', status: 'completed', turns: 1 }),
		].join('\n');
		const parsed = parseSpectraJsonl(input, ['known-secret']);
		expect(parsed.metrics).toEqual({
			inputTokens: 10,
			cacheReadTokens: 5,
			cacheWriteTokens: 0,
			outputTokens: 4,
			totalTokens: 19,
			costUsd: 0.002,
		});
		expect(parsed.turns).toBe(1);
		expect(parsed.calls).toBe(1);
		expect(parsed.sanitizedText).not.toContain('known-secret');
	});

	it('stores manifests, trials, trajectories, raw results, and reports deterministically', async () => {
		const root = await temporaryDirectory();
		const manifest = makeManifest({ runId: 'store-run' });
		const runDir = createRunDirectory(root, manifest.runId);
		writeManifest(runDir, manifest);
		const trial = makeTrial();
		const record = await importTrialForStore(runDir, trial);
		expect(record.trajectoryPath).toMatch(/trajectories\/.+\.jsonl$/);
		expect(await readFile(join(runDir, record.trajectoryPath!), 'utf8')).toContain('{"type":"event"}');
		expect(readTrials(runDir)).toHaveLength(1);
		const report = computeReport(manifest, readTrials(runDir));
		writeReport(runDir, report, renderReportMarkdown(report, manifest));
		expect(await readFile(join(runDir, 'report.json'), 'utf8')).toContain('"schemaVersion": 1');
		expect(await readFile(join(runDir, 'manifest.json'), 'utf8')).toContain('store-run');
	});

	it('imports Harbor trials, preserves coverage, isolates exclusions, and redacts raw evidence', async () => {
		const root = await temporaryDirectory();
		const manifest = makeManifest({
			runId: 'import-run',
			taskSelection: ['terminal-bench/overfit', 'terminal-bench/slow'],
			trialsPerTask: 3,
		});
		const runDir = createRunDirectory(root, manifest.runId);
		writeManifest(runDir, manifest);
		const jobDir = join(runDir, 'harbor', manifest.runId);
		await mkdir(jobDir, { recursive: true });
		const jobs = [
			harborTrial({
				name: 'overfit',
				trial: 'overfit-1',
				startedAt: '2026-12-19T10:00:00.000Z',
				status: 'completed',
				elapsedMs: 500,
				reward: 1,
			}),
			harborTrial({
				name: 'overfit',
				trial: 'overfit-2',
				startedAt: '2026-12-19T10:01:00.000Z',
				status: 'completed',
				elapsedMs: 600,
				reward: 0,
			}),
			harborTrial({
				name: 'overfit',
				trial: 'overfit-3',
				startedAt: '2026-12-19T10:02:00.000Z',
				status: 'interrupted',
				elapsedMs: 950,
				failureHint: 'timeout',
				reward: 0,
			}),
			{
				...harborTrial({
					name: 'slow',
					trial: 'slow-1',
					startedAt: '2026-12-19T10:03:00.000Z',
					status: 'error',
					elapsedMs: 10,
					reward: 0,
				}),
				agent_result: null,
				exception_info: { exception_type: 'ApiError', exception_message: 'ECONNREFUSED secret-value' },
				config: { agent: { env: { API_KEY: 'super-secret-key' } } },
			},
		];
		await writeFile(join(jobDir, 'result.json'), JSON.stringify({ trial_results: jobs }, null, 2));
		const trajectoryDir = join(jobDir, 'overfit-1', 'agent');
		await mkdir(trajectoryDir, { recursive: true });
		await writeFile(join(trajectoryDir, 'spectra.jsonl'), [
			JSON.stringify({ type: 'event', event: { type: 'turn_start' } }),
			JSON.stringify({
				type: 'event',
				event: {
					type: 'message_end',
					message: {
						role: 'assistant',
						content: [{ type: 'text', text: 'key=super-secret-key' }],
						usage: { input: 10, cacheRead: 2, cacheWrite: 0, output: 3, totalTokens: 15, cost: { total: 0.001 } },
					},
				},
			}),
			JSON.stringify({ type: 'terminal', status: 'completed', turns: 1 }),
		].join('\n'));

		const summary = importHarborJob(runDir, jobDir, manifest, {
			knownSecrets: ['super-secret-key', 'secret-value'],
		});
		expect(summary.imported).toBe(4);
		expect(readHarborJob(jobDir)).toHaveLength(4);
		expect(canonicalHarborTaskId(jobs[0])).toBe('terminal-bench/overfit');

		const records = readTrials(runDir);
		const overfit = records.filter((record) => record.taskId === 'terminal-bench/overfit');
		expect(overfit.map((record) => record.attempt)).toEqual([1, 2, 3]);
		expect(overfit.map((record) => record.failureClass)).toEqual(['none', 'task_failure', 'timeout']);
		const excluded = records.find((record) => record.taskId === 'terminal-bench/slow');
		expect(excluded?.failureClass).toBe('infrastructure_error');
		expect(excluded?.excluded).toBe(true);
		const pass = overfit[0]!;
		expect(pass.verifier.passed).toBe(true);
		expect(pass.metrics.totalTokens).toBe(120);
		expect(pass.trajectoryPath).toMatch(/\.jsonl$/);
		const trajectory = await readFile(join(runDir, pass.trajectoryPath!), 'utf8');
		expect(trajectory).not.toContain('super-secret-key');
		const rawResult = await readFile(join(runDir, pass.artifacts.harborResultPath), 'utf8');
		expect(rawResult).not.toContain('super-secret-key');
		const infraRaw = records.find((record) => record.id.includes('slow'))!;
		expect(JSON.stringify(infraRaw.raw)).not.toContain('secret-value');
	});
});

async function importTrialForStore(runDir: string, trial: TrialRecord): Promise<TrialRecord> {
	const { writeTrial } = await import('../lib/store.js');
	return writeTrial(runDir, trial, '{"type":"event"}\n');
}

function harborTrial(input: {
	name: string;
	trial: string;
	startedAt: string;
	status: string;
	elapsedMs: number;
	failureHint?: string;
	reward: number;
}): Record<string, unknown> {
	return {
		task_id: { org: 'terminal-bench', name: input.name, ref: 'sha256:abc' },
		task_name: `terminal-bench/${input.name}`,
		trial_name: input.trial,
		verifier_environment_mode: 'shared',
		started_at: input.startedAt,
		finished_at: new Date(Date.parse(input.startedAt) + input.elapsedMs).toISOString(),
		agent_result: {
			n_input_tokens: 100,
			n_cache_tokens: 10,
			n_output_tokens: 20,
			cost_usd: 0.001,
			metadata: {
				spectra: {
					status: input.status,
					exitCode: input.status === 'completed' ? 0 : 1,
					elapsedMs: input.elapsedMs,
					turns: 1,
					calls: 1,
					...(input.failureHint ? { failureHint: input.failureHint } : {}),
					metrics: {
						inputTokens: 90,
						cacheReadTokens: 10,
						cacheWriteTokens: 0,
						outputTokens: 20,
						totalTokens: 120,
						costUsd: 0.001,
					},
				},
			},
		},
		verifier_result: { rewards: { reward: input.reward } },
		exception_info: null,
	};
}
