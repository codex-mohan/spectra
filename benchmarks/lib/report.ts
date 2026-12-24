import { classifyFailure } from './classify.js';
import { sha256Hex } from './manifest.js';
import type {
	BenchmarkManifest,
	BenchmarkReport,
	FailureClass,
	TrialRecord,
} from './types.js';
import { isExcludedFailure } from './types.js';

const Z_95 = 1.959963984540054;

export function wilsonInterval(successes: number, total: number): [number, number] {
	if (total <= 0) return [0, 1];
	const p = successes / total;
	const denominator = 1 + (Z_95 * Z_95) / total;
	const center = (p + (Z_95 * Z_95) / (2 * total)) / denominator;
	const margin = (Z_95 * Math.sqrt((p * (1 - p) + (Z_95 * Z_95) / (4 * total)) / total)) / denominator;
	return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

function recomputedFailureClass(trial: TrialRecord, manifest: BenchmarkManifest): FailureClass {
	return classifyFailure({
		agent: {
			...trial.agent,
			failureHint: trial.agent.failureHint,
		},
		verifier: trial.verifier,
		raw: trial.raw,
		budgets: manifest.budgets,
	});
}

function isPass(trial: TrialRecord, failureClass: FailureClass): boolean {
	return failureClass === 'none' && trial.verifier.passed === true;
}

function blankFailureBreakdown(): Record<FailureClass, number> {
	return {
		none: 0,
		task_failure: 0,
		verifier_failure: 0,
		timeout: 0,
		budget_exhausted: 0,
		policy_denied: 0,
		agent_error: 0,
		infrastructure_error: 0,
		cancelled: 0,
	};
}

export function computeReport(
	manifest: BenchmarkManifest,
	trials: readonly TrialRecord[],
	now = new Date(),
): BenchmarkReport {
	const selectedTasks = [...new Set(manifest.taskSelection)];
	const observedTasks = [...new Set(trials.map((trial) => trial.taskId))].sort();
	const missingTasks = selectedTasks.filter((task) => !observedTasks.includes(task));
	const expectedAttempts = selectedTasks.length * manifest.trialsPerTask;
	const failureBreakdown = blankFailureBreakdown();
	const exclusions: BenchmarkReport['exclusions'] = [];
	const validTrials: Array<{ trial: TrialRecord; failureClass: FailureClass }> = [];

	for (const trial of trials) {
		const failureClass = recomputedFailureClass(trial, manifest);
		failureBreakdown[failureClass]++;
		if (isExcludedFailure(failureClass)) {
			exclusions.push({
				id: trial.id,
				taskId: trial.taskId,
				failureClass,
				reason: trial.exclusionReason ?? `Excluded ${failureClass} trial.`,
			});
			continue;
		}
		validTrials.push({ trial, failureClass });
	}

	const validAttempts = validTrials.length;
	const successes = validTrials.filter(({ trial, failureClass }) => isPass(trial, failureClass)).length;
	const passAt1Interval = wilsonInterval(successes, validAttempts);

	const byTask = new Map<string, Array<{ trial: TrialRecord; failureClass: FailureClass }>>();
	for (const entry of validTrials) {
		const entries = byTask.get(entry.trial.taskId) ?? [];
		entries.push(entry);
		byTask.set(entry.trial.taskId, entries);
	}

	let eligibleTasks = 0;
	let solvedTasks = 0;
	const completeTasks: string[] = [];
	const incompleteTasks: string[] = [];
	for (const task of selectedTasks) {
		const observedForTask = trials.filter((trial) => trial.taskId === task).length;
		if (observedForTask === manifest.trialsPerTask) completeTasks.push(task);
		else incompleteTasks.push(task);

		const ordered = [...(byTask.get(task) ?? [])]
			.sort((left, right) => left.trial.attempt - right.trial.attempt)
			.slice(0, 3);
		if (ordered.length < 3) continue;
		eligibleTasks++;
		if (ordered.some(({ trial, failureClass }) => isPass(trial, failureClass))) solvedTasks++;
	}

	const passAt3Interval = wilsonInterval(solvedTasks, eligibleTasks);
	const totalTokens = validTrials.reduce((sum, { trial }) => sum + trial.metrics.totalTokens, 0);
	const totalCalls = validTrials.reduce((sum, { trial }) => sum + trial.agent.calls, 0);
	const totalTurns = validTrials.reduce((sum, { trial }) => sum + trial.agent.turns, 0);
	const hasCompleteCost = validTrials.every(
		({ trial }) => trial.metrics.costUsd !== null && Number.isFinite(trial.metrics.costUsd),
	);
	const totalCostUsd = hasCompleteCost
		? validTrials.reduce((sum, { trial }) => sum + (trial.metrics.costUsd ?? 0), 0)
		: null;
	const costPerSolveUsd = totalCostUsd !== null && successes > 0 ? totalCostUsd / successes : null;

	const notes: string[] = [];
	if (manifest.smoke) notes.push('SMOKE SET: results are not ranking eligible.');
	if (validAttempts < 30) notes.push('Small sample: confidence intervals are wide and unstable.');
	if (eligibleTasks < selectedTasks.length) {
		notes.push('Pass@3 requires three valid attempts for a task.');
	}
	if (!hasCompleteCost && validTrials.length > 0) {
		notes.push('Cost coverage is incomplete; cost per solve is reported as null.');
	}
	if (missingTasks.length > 0 || incompleteTasks.length > 0) {
		notes.push('Coverage is incomplete for the selected task set.');
	}

	let rankingEligible = true;
	let rankingReason: string | null = null;
	if (manifest.smoke) {
		rankingEligible = false;
		rankingReason = 'Smoke set; ranking claims are prohibited.';
	} else if (missingTasks.length > 0 || incompleteTasks.length > 0) {
		rankingEligible = false;
		rankingReason = 'Incomplete coverage for the selected task set.';
	} else if (eligibleTasks < selectedTasks.length) {
		rankingEligible = false;
		rankingReason = 'Pass@3 requires three valid attempts for every selected task.';
	} else if (eligibleTasks === 0) {
		rankingEligible = false;
		rankingReason = 'No task has three valid attempts.';
	}

	const rawTrialDigests: Record<string, string> = {};
	for (const trial of trials) {
		rawTrialDigests[trial.id] = sha256Hex(`${JSON.stringify(trial, null, 2)}\n`);
	}
	const commands = [manifest.provenance.argv.join(' ')];
	if (manifest.provenance.harborCommand) commands.push(manifest.provenance.harborCommand.join(' '));

	return {
		schemaVersion: 1,
		runId: manifest.runId,
		generatedAt: now.toISOString(),
		smoke: manifest.smoke,
		rankingEligible,
		rankingReason,
		coverage: {
			selectedTasks,
			observedTasks,
			missingTasks,
			expectedAttempts,
			observedAttempts: trials.length,
			validAttempts,
			excludedAttempts: exclusions.length,
			completeTasks,
			incompleteTasks,
		},
		sampleSize: {
			trials: trials.length,
			validTaskAttempts: validAttempts,
			eligibleTasksForPassAt3: eligibleTasks,
		},
		metrics: {
			passAt1: {
				successes,
				attempts: validAttempts,
				rate: validAttempts > 0 ? successes / validAttempts : 0,
				confidenceInterval95: passAt1Interval,
				method: 'wilson-score',
			},
			passAt3: {
				solvedTasks,
				eligibleTasks,
				rate: eligibleTasks > 0 ? solvedTasks / eligibleTasks : 0,
				confidenceInterval95: passAt3Interval,
				method: 'wilson-score',
				definition: 'at least one pass in three valid attempts',
			},
			costPerSolveUsd,
			totalCostUsd,
			totalTokens,
			totalCalls,
			totalTurns,
		},
		exclusions,
		failureBreakdown,
		provenance: {
			manifestRunId: manifest.runId,
			repo: manifest.repo,
			harness: manifest.harness,
			spectra: manifest.spectra,
			dataset: manifest.dataset,
			model: manifest.model,
			budgets: manifest.budgets,
			conditions: manifest.conditions,
			commands,
			rawTrialDigests,
		},
		notes,
	};
}

function pct(rate: number): string {
	return `${(rate * 100).toFixed(1)}%`;
}

function ci(interval: [number, number]): string {
	return `${pct(interval[0])} to ${pct(interval[1])}`;
}

function usd(value: number | null): string {
	return value === null ? 'n/a' : `$${value.toFixed(4)}`;
}

export function renderReportMarkdown(report: BenchmarkReport, manifest: BenchmarkManifest): string {
	const title = report.smoke
		? 'SMOKE BASELINE (NOT RANKING ELIGIBLE)'
		: 'Spectra benchmark report';
	const lines: string[] = [
		`# ${title}`,
		'',
		`Run: \`${report.runId}\``,
		`Generated: \`${report.generatedAt}\``,
		'',
	];

	if (report.smoke) {
		lines.push('> Smoke set. These numbers validate the harness and must not be used for ranking claims.', '');
	}

	lines.push(
		'## Summary',
		'',
		'| Metric | Value | Notes |',
		'| --- | --- | --- |',
		`| Pass@1 | ${pct(report.metrics.passAt1.rate)} | ${report.metrics.passAt1.successes}/${report.metrics.passAt1.attempts} valid attempts; 95% Wilson CI ${ci(report.metrics.passAt1.confidenceInterval95)} |`,
		`| Pass@3 / three-attempt reliability | ${pct(report.metrics.passAt3.rate)} | ${report.metrics.passAt3.solvedTasks}/${report.metrics.passAt3.eligibleTasks} tasks; 95% Wilson CI ${ci(report.metrics.passAt3.confidenceInterval95)} |`,
		`| Cost per solve | ${usd(report.metrics.costPerSolveUsd)} | Total cost ${usd(report.metrics.totalCostUsd)} |`,
		`| Tokens | ${report.metrics.totalTokens} | Across valid attempts |`,
		`| Tool calls / turns | ${report.metrics.totalCalls} / ${report.metrics.totalTurns} | Across valid attempts |`,
		'',
		'## Coverage',
		'',
		`- Selected tasks: ${report.coverage.selectedTasks.map((task) => `\`${task}\``).join(', ') || 'none'}`,
		`- Observed tasks: ${report.coverage.observedTasks.length}`,
		`- Expected / observed attempts: ${report.coverage.expectedAttempts} / ${report.coverage.observedAttempts} (${report.coverage.validAttempts} valid, ${report.coverage.excludedAttempts} excluded)`,
		`- Complete tasks: ${report.coverage.completeTasks.length}; incomplete: ${report.coverage.incompleteTasks.length}`,
		`- Sample size for Pass@3: ${report.sampleSize.eligibleTasksForPassAt3} task(s) with three valid attempts`,
		'',
		'## Failure Classes',
		'',
		'| Class | Count |',
		'| --- | ---: |',
	);
	for (const [failureClass, count] of Object.entries(report.failureBreakdown)) {
		lines.push(`| \`${failureClass}\` | ${count} |`);
	}
	lines.push('', '## Exclusions', '');
	if (report.exclusions.length === 0) {
		lines.push('No trials were excluded.');
	} else {
		for (const exclusion of report.exclusions) {
			lines.push(`- \`${exclusion.id}\` (${exclusion.taskId}): ${exclusion.failureClass}; ${exclusion.reason}`);
		}
	}
	lines.push('', '## Provenance', '');
	lines.push(`- Repository commit: \`${manifest.repo.commit}\`${manifest.repo.dirty ? ' (dirty working tree)' : ''}`);
	if (manifest.repo.sourceDigest) lines.push(`- Source digest: \`${manifest.repo.sourceDigest}\``);
	lines.push(`- Spectra: \`${manifest.spectra.version}\`; build command \`${manifest.spectra.buildCommand}\`; binary \`${manifest.spectra.binaryRelativePath}\`${manifest.spectra.binarySha256 ? `; SHA-256 \`${manifest.spectra.binarySha256}\`` : ''}`);
	if (manifest.spectra.branchcutBinaryRelativePath) {
		lines.push(`- Branchcut binary: \`${manifest.spectra.branchcutBinaryRelativePath}\`${manifest.spectra.branchcutSha256 ? `; SHA-256 \`${manifest.spectra.branchcutSha256}\`` : ''}`);
	}
	lines.push(`- Harness: Harbor \`${manifest.harness.version}\` (\`${manifest.harness.packageSpec}\`)`);
	lines.push(`- Dataset: \`${manifest.dataset.name}@${manifest.dataset.version}\``);
	lines.push(`- Model: \`${manifest.model.reference}\`, effort \`${manifest.model.reasoningEffort}\``);
	lines.push(`- Budgets: turns ${manifest.budgets.maxTurns}, time ${manifest.budgets.maxTimeMs} ms, cost ${usd(manifest.budgets.maxCostUsd)}`);
	lines.push(`- Conditions: ${manifest.conditions.toolset}; tools ${manifest.conditions.tools.join(', ')}; network ${manifest.conditions.networkMode}; verifier ${manifest.conditions.verifierMode}; unattended ${manifest.conditions.unattended}`);
	for (const command of report.provenance.commands) lines.push(`- Command: \`${command}\``);
	for (const note of report.notes) lines.push(`- Note: ${note}`);
	lines.push('', '## Raw Evidence', '');
	for (const [trialId, digest] of Object.entries(report.provenance.rawTrialDigests)) {
		lines.push(`- \`${trialId}\`: \`${digest}\``);
	}
	lines.push('');
	return lines.join('\n');
}
