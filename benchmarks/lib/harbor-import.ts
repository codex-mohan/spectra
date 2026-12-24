import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { classifyFailure } from './classify.js';
import { redactText, redactValue } from './redact.js';
import { sanitizeTaskId, validateFailureClass } from './manifest.js';
import { writeRawHarborResult, writeTrial } from './store.js';
import { parseSpectraJsonl, type ParsedSpectraOutput } from './trajectory.js';
import type {
	AgentOutcome,
	BenchmarkManifest,
	FailureClass,
	RawHarborVerdict,
	TokenUsage,
	TrialRecord,
	VerifierOutcome,
} from './types.js';
import { isExcludedFailure } from './types.js';

type UnknownRecord = Record<string, unknown>;

export interface HarborImportOptions {
	knownSecrets?: readonly string[];
}

export interface HarborImportSummary {
	jobDir: string;
	imported: number;
	trials: TrialRecord[];
}

function isRecord(value: unknown): value is UnknownRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function integerValue(value: unknown): number | undefined {
	const number = finiteNumber(value);
	return number === undefined ? undefined : Math.max(0, Math.trunc(number));
}

function numericRewards(value: unknown): Record<string, number> | null {
	if (!isRecord(value)) return null;
	const rewards: Record<string, number> = {};
	for (const [key, reward] of Object.entries(value)) {
		const number = finiteNumber(reward);
		if (number !== undefined) rewards[key] = number;
	}
	return Object.keys(rewards).length > 0 ? rewards : null;
}

export function canonicalHarborTaskId(raw: UnknownRecord): string {
	const taskId = raw.task_id;
	if (isRecord(taskId)) {
		const org = stringValue(taskId.org) ?? stringValue(taskId.organization_name);
		const name = stringValue(taskId.name) ?? stringValue(taskId.task_name);
		if (org && name) return `${org}/${name}`;
		if (name) return name;
	}
	if (typeof taskId === 'string' && taskId.trim()) return taskId.trim();
	const taskName = stringValue(raw.task_name);
	if (taskName?.includes('/')) return taskName;
	const source = stringValue(raw.source);
	if (source && taskName) return `${source}/${taskName}`;
	return taskName ?? 'unknown';
}

export function readHarborJob(jobDir: string): UnknownRecord[] {
	const jobResultPath = join(jobDir, 'result.json');
	if (existsSync(jobResultPath)) {
		const parsed = JSON.parse(readFileSync(jobResultPath, 'utf8')) as unknown;
		if (isRecord(parsed) && Array.isArray(parsed.trial_results)) {
			const trials = parsed.trial_results.filter(isRecord);
			if (trials.length > 0) return trials;
		}
	}

	const trials: UnknownRecord[] = [];
	for (const entry of readdirSync(jobDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const path = join(jobDir, entry.name, 'result.json');
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
			if (isRecord(parsed)) trials.push(parsed);
		} catch {
			// Ignore a partial trial directory; the job result remains authoritative.
		}
	}
	return trials;
}

function contextsFor(raw: UnknownRecord): UnknownRecord[] {
	if (isRecord(raw.agent_result)) return [raw.agent_result];
	if (!Array.isArray(raw.step_results)) return [];
	return raw.step_results.filter(isRecord).map((step) => step.agent_result).filter(isRecord);
}

function verifierFor(raw: UnknownRecord): UnknownRecord | null {
	if (isRecord(raw.verifier_result)) return raw.verifier_result;
	if (!Array.isArray(raw.step_results)) return null;
	return (
		raw.step_results
			.filter(isRecord)
			.map((step) => step.verifier_result)
			.find(isRecord) ?? null
	);
}

function exceptionInfoFor(raw: UnknownRecord): UnknownRecord | null {
	if (isRecord(raw.exception_info)) return raw.exception_info;
	if (!Array.isArray(raw.step_results)) return null;
	return (
		raw.step_results
			.filter(isRecord)
			.map((step) => step.exception_info)
			.find(isRecord) ?? null
	);
}

function spectraMetadata(raw: UnknownRecord): UnknownRecord {
	for (const context of [...contextsFor(raw)].reverse()) {
		if (!isRecord(context.metadata)) continue;
		if (isRecord(context.metadata.spectra)) return context.metadata.spectra;
	}
	return {};
}

function emptyMetrics(): TokenUsage {
	return {
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		costUsd: null,
	};
}

function metricsFromSpectra(metadata: UnknownRecord): TokenUsage | null {
	if (!isRecord(metadata.metrics)) return null;
	const raw = metadata.metrics;
	return {
		inputTokens: integerValue(raw.inputTokens) ?? 0,
		cacheReadTokens: integerValue(raw.cacheReadTokens) ?? 0,
		cacheWriteTokens: integerValue(raw.cacheWriteTokens) ?? 0,
		outputTokens: integerValue(raw.outputTokens) ?? 0,
		totalTokens: integerValue(raw.totalTokens) ?? 0,
		costUsd: finiteNumber(raw.costUsd) ?? null,
	};
}

function metricsFromContexts(contexts: UnknownRecord[]): TokenUsage | null {
	if (contexts.length === 0) return null;
	const metrics = emptyMetrics();
	let sawUsage = false;
	let completeCost = true;
	let totalCost = 0;
	for (const context of contexts) {
		const input = integerValue(context.n_input_tokens);
		const cache = integerValue(context.n_cache_tokens);
		const output = integerValue(context.n_output_tokens);
		if (input === undefined && cache === undefined && output === undefined) continue;
		sawUsage = true;
		const cacheRead = cache ?? 0;
		metrics.inputTokens += Math.max(0, (input ?? 0) - cacheRead);
		metrics.cacheReadTokens += cacheRead;
		metrics.outputTokens += output ?? 0;
		metrics.totalTokens += (input ?? 0) + (output ?? 0);
		const cost = finiteNumber(context.cost_usd);
		if (cost === undefined) completeCost = false;
		else totalCost += cost;
	}
	if (!sawUsage) return null;
	metrics.costUsd = completeCost ? totalCost : null;
	return metrics;
}

function readTrajectory(
	jobDir: string,
	trialName: string,
	knownSecrets: readonly string[],
): { text: string | null; parsed: ParsedSpectraOutput | null } {
	for (const relative of [
		join('agent', 'spectra.jsonl'),
		join('steps', 'spectra.jsonl'),
		join('spectra.jsonl'),
	]) {
		const path = join(jobDir, trialName, relative);
		if (!existsSync(path)) continue;
		try {
			const parsed = parseSpectraJsonl(readFileSync(path, 'utf8'), knownSecrets);
			return { text: parsed.sanitizedText, parsed };
		} catch {
			// Try the next standard location.
		}
	}
	return { text: null, parsed: null };
}

function failureHint(value: unknown): FailureClass | undefined {
	if (typeof value !== 'string') return undefined;
	try {
		return validateFailureClass(value);
	} catch {
		return undefined;
	}
}

function elapsedFromTimes(raw: UnknownRecord): number {
	const started = typeof raw.started_at === 'string' ? Date.parse(raw.started_at) : Number.NaN;
	const finished = typeof raw.finished_at === 'string' ? Date.parse(raw.finished_at) : Number.NaN;
	if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) return 0;
	return Math.round(finished - started);
}

function exceptionText(exception: UnknownRecord | null): string {
	if (!exception) return '';
	return `${stringValue(exception.exception_type) ?? ''} ${stringValue(exception.exception_message) ?? ''}`.trim();
}

function verifierOutcome(
	raw: UnknownRecord,
	exception: UnknownRecord | null,
	manifest: BenchmarkManifest,
	knownSecrets: readonly string[],
): VerifierOutcome {
	const verifierRaw = verifierFor(raw);
	const rewards = numericRewards(verifierRaw?.rewards);
	const primaryReward = rewards?.reward ?? (rewards ? Object.values(rewards)[0] : undefined);
	const mode = raw.verifier_environment_mode === 'shared' || raw.verifier_environment_mode === 'separate'
		? raw.verifier_environment_mode
		: manifest.conditions.verifierMode;
	const text = exceptionText(exception);
	return {
		mode,
		ran: verifierRaw !== null,
		passed: primaryReward === undefined ? null : primaryReward >= 1,
		rewards,
		...(exception && /verifier/i.test(text)
			? { error: redactText(stringValue(exception.exception_message) ?? 'Verifier failed.', knownSecrets) }
			: {}),
	};
}

function buildTrial(input: {
	raw: UnknownRecord;
	runDir: string;
	jobDir: string;
	id: string;
	attempt: number;
	taskId: string;
	manifest: BenchmarkManifest;
	knownSecrets: readonly string[];
}): { record: TrialRecord; trajectory: string | null } {
	const { raw, runDir, jobDir, id, attempt, taskId, manifest, knownSecrets } = input;
	const trialName = stringValue(raw.trial_name) ?? id;
	const metadata = spectraMetadata(raw);
	const contexts = contextsFor(raw);
	const exception = exceptionInfoFor(raw);
	const trajectory = readTrajectory(jobDir, trialName, knownSecrets);
	const metrics = metricsFromSpectra(metadata)
		?? (trajectory.parsed && trajectory.parsed.eventCount > 0 ? trajectory.parsed.metrics : null)
		?? metricsFromContexts(contexts)
		?? emptyMetrics();
	const verifier = verifierOutcome(raw, exception, manifest, knownSecrets);
	const verifierRaw = verifierFor(raw);
	const exceptionMessage = stringValue(exception?.exception_message);
	const rawVerdict: RawHarborVerdict = {
		...(stringValue(exception?.exception_type) ? { exceptionType: stringValue(exception?.exception_type) } : {}),
		...(exceptionMessage ? { exceptionMessage: redactText(exceptionMessage, knownSecrets) } : {}),
		verifierResultPresent: verifierRaw !== null,
		rewards: verifier.rewards,
		agentResultPresent: contexts.length > 0,
	};

	const metadataStatus = stringValue(metadata.status);
	const metadataExitCode = finiteNumber(metadata.exitCode);
	const agent: AgentOutcome = {
		status: metadataStatus ?? (exception ? 'error' : contexts.length > 0 ? 'completed' : 'error'),
		exitCode: metadataExitCode ?? null,
		elapsedMs: finiteNumber(metadata.elapsedMs) ?? elapsedFromTimes(raw),
		turns: integerValue(metadata.turns) ?? trajectory.parsed?.turns ?? 0,
		calls: integerValue(metadata.calls) ?? trajectory.parsed?.calls ?? 0,
		...(stringValue(metadata.agentError)
			? { error: redactText(stringValue(metadata.agentError)!, knownSecrets) }
			: exceptionMessage
				? { error: redactText(exceptionMessage, knownSecrets) }
				: {}),
		...(failureHint(metadata.failureHint) ? { failureHint: failureHint(metadata.failureHint) } : {}),
	};
	const failureClass = classifyFailure({
		agent,
		verifier,
		raw: rawVerdict,
		budgets: manifest.budgets,
	});
	const excluded = isExcludedFailure(failureClass);
	const rawResultPath = writeRawHarborResult(runDir, id, redactValue(raw, knownSecrets));
	const record: TrialRecord = {
		schemaVersion: 1,
		id,
		runId: manifest.runId,
		smoke: manifest.smoke,
		taskId,
		taskRawName: stringValue(raw.task_name) ?? taskId,
		attempt,
		recordedAt: new Date().toISOString(),
		startedAt: stringValue(raw.started_at) ?? null,
		finishedAt: stringValue(raw.finished_at) ?? null,
		elapsedMs: agent.elapsedMs,
		agent,
		metrics,
		verifier,
		raw: rawVerdict,
		failureClass,
		excluded,
		exclusionReason: excluded ? `Excluded ${failureClass} trial.` : null,
		trajectoryPath: null,
		trajectorySha256: null,
		artifacts: { harborResultPath: rawResultPath },
	};
	return { record, trajectory: trajectory.text };
}

export function importHarborJob(
	runDir: string,
	jobDir: string,
	manifest: BenchmarkManifest,
	options: HarborImportOptions = {},
): HarborImportSummary {
	const rawTrials = readHarborJob(jobDir);
	if (rawTrials.length === 0) {
		throw new Error(`No Harbor trial results found in ${jobDir}.`);
	}
	const knownSecrets = options.knownSecrets ?? [];
	const grouped = new Map<string, UnknownRecord[]>();
	for (const raw of rawTrials) {
		const taskId = canonicalHarborTaskId(raw);
		const list = grouped.get(taskId) ?? [];
		list.push(raw);
		grouped.set(taskId, list);
	}

	const ordered: Array<{ raw: UnknownRecord; taskId: string; attempt: number }> = [];
	for (const [taskId, entries] of grouped) {
		const sorted = [...entries].sort((left, right) => {
			const leftTime = stringValue(left.started_at) ?? '';
			const rightTime = stringValue(right.started_at) ?? '';
			if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
			return (stringValue(left.trial_name) ?? '').localeCompare(stringValue(right.trial_name) ?? '');
		});
		sorted.forEach((raw, index) => ordered.push({ raw, taskId, attempt: index + 1 }));
	}

	const trials: TrialRecord[] = [];
	for (const { raw, taskId, attempt } of ordered) {
		const id = `${sanitizeTaskId(taskId)}__attempt-${String(attempt).padStart(2, '0')}`;
		const { record, trajectory } = buildTrial({
			raw,
			runDir,
			jobDir,
			id,
			attempt,
			taskId,
			manifest,
			knownSecrets,
		});
		trials.push(writeTrial(runDir, record, trajectory));
	}
	return { jobDir, imported: trials.length, trials };
}
