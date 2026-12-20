import { randomUUID } from 'node:crypto';
import { Redactor, type RedactionOptions } from './redaction.js';
import type { TraceRecord } from './trace.js';

export type EvaluationStatus = 'passed' | 'failed' | 'error';

export interface EvaluationObservation {
	status: EvaluationStatus;
	output?: unknown;
	score?: number;
	checks?: Record<string, boolean | number>;
	metrics?: Record<string, number>;
	trace?: TraceRecord;
	error?: string;
	startedAt?: number;
	finishedAt?: number;
	durationMs?: number;
}

export interface EvaluationCase<TInput = unknown, TExpected = unknown> {
	id: string;
	input: TInput;
	expected?: TExpected;
	metadata?: Record<string, unknown>;
}

export interface EvaluationDataset<TInput = unknown, TExpected = unknown> {
	id: string;
	version: string;
	description?: string;
	cases: readonly EvaluationCase<TInput, TExpected>[];
}

export interface EvaluationContext {
	datasetId: string;
	datasetVersion: string;
	caseId: string;
	signal?: AbortSignal;
}

export type EvaluationEvaluator<TInput = unknown, TExpected = unknown> = (
	testCase: Readonly<EvaluationCase<TInput, TExpected>>,
	context: Readonly<EvaluationContext>,
) => EvaluationObservation | Promise<EvaluationObservation>;

export interface EvaluationTarget<TInput = unknown, TExpected = unknown> {
	version: string;
	evaluate: EvaluationEvaluator<TInput, TExpected>;
}

export type RegressionClassification = 'improved' | 'unchanged' | 'regressed' | 'error';

export interface RegressionComparison {
	classification: RegressionClassification;
	reasons: string[];
	scoreDelta?: number;
}

export interface RegressionCaseResult {
	caseId: string;
	baseline: EvaluationObservation;
	candidate: EvaluationObservation;
	classification: RegressionClassification;
	reasons: string[];
	scoreDelta?: number;
}

export interface RegressionSummary {
	total: number;
	baselinePassed: number;
	candidatePassed: number;
	improved: number;
	unchanged: number;
	regressed: number;
	errors: number;
}

export interface RegressionReport {
	id: string;
	datasetId: string;
	datasetVersion: string;
	baselineVersion: string;
	candidateVersion: string;
	startedAt: number;
	finishedAt: number;
	durationMs: number;
	ok: boolean;
	summary: RegressionSummary;
	cases: RegressionCaseResult[];
}

export interface RegressionCheckOptions<TInput = unknown, TExpected = unknown> {
	dataset: EvaluationDataset<TInput, TExpected>;
	baseline: EvaluationTarget<TInput, TExpected>;
	candidate: EvaluationTarget<TInput, TExpected>;
	/** Allowed score or numeric-check drop before a regression is recorded. Defaults to 0. */
	maxScoreDrop?: number;
	/** Number of dataset cases evaluated at once. Defaults to 4. */
	concurrency?: number;
	/** Numeric checks for which a lower value is better, such as latency or token count. */
	lowerIsBetter?: readonly string[];
	id?: string;
	now?: () => number;
	signal?: AbortSignal;
	redaction?: RedactionOptions;
	compare?: (
		testCase: Readonly<EvaluationCase<TInput, TExpected>>,
		baseline: EvaluationObservation,
		candidate: EvaluationObservation,
	) => RegressionComparison | Promise<RegressionComparison>;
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

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function assertNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a nonempty string`);
	return value.trim();
}

function assertTimestamp(value: number, label: string): number {
	if (!Number.isFinite(value)) throw new RangeError(`${label} must be finite`);
	return Math.trunc(value);
}

function duration(start: number, end: number): number {
	return Math.max(0, Math.round(end - start));
}

function validateDataset<TInput, TExpected>(
	dataset: EvaluationDataset<TInput, TExpected>,
): EvaluationDataset<TInput, TExpected> {
	if (!dataset || typeof dataset !== 'object') throw new TypeError('Evaluation dataset must be an object');
	const id = assertNonEmptyString(dataset.id, 'Evaluation dataset id');
	const version = assertNonEmptyString(dataset.version, 'Evaluation dataset version');
	if (!Array.isArray(dataset.cases) || dataset.cases.length === 0) {
		throw new TypeError('Evaluation dataset must contain at least one case');
	}
	const seen = new Set<string>();
	const cases = dataset.cases.map((testCase, index): EvaluationCase<TInput, TExpected> => {
		if (!testCase || typeof testCase !== 'object') throw new TypeError(`Evaluation case ${index} must be an object`);
		const caseId = assertNonEmptyString(testCase.id, `Evaluation case ${index} id`);
		if (seen.has(caseId)) throw new Error(`Duplicate evaluation case id: ${caseId}`);
		seen.add(caseId);
		const input = cloneJson(testCase.input, `Evaluation case "${caseId}" input`);
		const expected = cloneJson(testCase.expected, `Evaluation case "${caseId}" expected`);
		let metadata: Record<string, unknown> | undefined;
		if (testCase.metadata !== undefined) {
			if (!testCase.metadata || typeof testCase.metadata !== 'object' || Array.isArray(testCase.metadata)) {
				throw new TypeError(`Evaluation case "${caseId}" metadata must be an object`);
			}
			metadata = cloneJson(testCase.metadata, `Evaluation case "${caseId}" metadata`);
		}
		return {
			id: caseId,
			input,
			...(expected !== undefined ? { expected } : {}),
			...(metadata !== undefined ? { metadata } : {}),
		};
	});
	if (dataset.description !== undefined && typeof dataset.description !== 'string') {
		throw new TypeError('Evaluation dataset description must be a string');
	}
	return {
		id,
		version,
		...(dataset.description !== undefined ? { description: dataset.description } : {}),
		cases,
	};
}

function validateChecks(value: unknown, label: string): Record<string, boolean | number> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
	const checks: Record<string, boolean | number> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!key.trim()) throw new TypeError(`${label} keys must be nonempty`);
		if (typeof entry === 'boolean') checks[key] = entry;
		else if (typeof entry === 'number' && Number.isFinite(entry)) checks[key] = entry;
		else throw new TypeError(`${label}.${key} must be boolean or a finite number`);
	}
	return checks;
}

function validateMetrics(value: unknown, label: string): Record<string, number> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
	const metrics: Record<string, number> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!key.trim()) throw new TypeError(`${label} keys must be nonempty`);
		if (typeof entry !== 'number' || !Number.isFinite(entry)) {
			throw new TypeError(`${label}.${key} must be a finite number`);
		}
		metrics[key] = entry;
	}
	return metrics;
}

function validateTrace(value: unknown): TraceRecord {
	if (!value || typeof value !== 'object') throw new TypeError('Evaluation trace must be an object');
	const trace = value as Partial<TraceRecord>;
	if (trace.schemaVersion !== 1 || typeof trace.id !== 'string' || !trace.id.trim() || !Array.isArray(trace.events)) {
		throw new TypeError('Evaluation trace must be a schemaVersion 1 TraceRecord');
	}
	return cloneJson(trace as TraceRecord, 'Evaluation trace');
}

function normalizeObservation(
	raw: unknown,
	startedAt: number,
	finishedAt: number,
	redactor: Redactor,
): EvaluationObservation {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new TypeError('Evaluator must return an observation object');
	}
	const record = raw as Record<string, unknown>;
	if (record.status !== 'passed' && record.status !== 'failed' && record.status !== 'error') {
		throw new TypeError('Evaluation status must be passed, failed, or error');
	}
	const observation: EvaluationObservation = {
		status: record.status,
		startedAt,
		finishedAt,
		durationMs: duration(startedAt, finishedAt),
	};
	if (record.output !== undefined) observation.output = cloneJson(record.output, 'Evaluation output');
	if (record.score !== undefined) {
		if (typeof record.score !== 'number' || !Number.isFinite(record.score)) {
			throw new TypeError('Evaluation score must be a finite number');
		}
		observation.score = record.score;
	}
	if (record.checks !== undefined) observation.checks = validateChecks(record.checks, 'Evaluation checks');
	if (record.metrics !== undefined) observation.metrics = validateMetrics(record.metrics, 'Evaluation metrics');
	if (record.trace !== undefined) observation.trace = validateTrace(record.trace);
	if (record.error !== undefined) observation.error = redactor.redactString(String(record.error));
	return observation;
}

async function evaluateCase<TInput, TExpected>(
	evaluator: EvaluationEvaluator<TInput, TExpected>,
	testCase: EvaluationCase<TInput, TExpected>,
	datasetId: string,
	datasetVersion: string,
	now: () => number,
	signal: AbortSignal | undefined,
	redactor: Redactor,
): Promise<EvaluationObservation> {
	const startedAt = assertTimestamp(now(), 'Evaluation clock');
	if (signal?.aborted) {
		const reason = redactor.redactString(errorMessage(signal.reason ?? 'Evaluation aborted'));
		return { status: 'error', error: reason, startedAt, finishedAt: startedAt, durationMs: 0 };
	}
	try {
		const raw = await evaluator(cloneJson(testCase, 'Evaluation case'), {
			datasetId,
			datasetVersion,
			caseId: testCase.id,
			...(signal ? { signal } : {}),
		});
		const finishedAt = assertTimestamp(now(), 'Evaluation clock');
		if (signal?.aborted) {
			return {
				status: 'error',
				error: redactor.redactString(errorMessage(signal.reason ?? 'Evaluation aborted')),
				startedAt,
				finishedAt,
				durationMs: duration(startedAt, finishedAt),
			};
		}
		return normalizeObservation(raw, startedAt, finishedAt, redactor);
	} catch (error) {
		const finishedAt = assertTimestamp(now(), 'Evaluation clock');
		return {
			status: 'error',
			error: redactor.redactString(errorMessage(error)),
			startedAt,
			finishedAt,
			durationMs: duration(startedAt, finishedAt),
		};
	}
}

export function compareEvaluationObservations(
	baseline: EvaluationObservation,
	candidate: EvaluationObservation,
	options: { maxScoreDrop?: number; lowerIsBetter?: readonly string[] } = {},
): RegressionComparison {
	const maxDrop = options.maxScoreDrop ?? 0;
	const lowerIsBetter = new Set(options.lowerIsBetter ?? []);
	if ([...lowerIsBetter].some(key => typeof key !== 'string' || !key.trim())) {
		throw new TypeError('lowerIsBetter entries must be nonempty strings');
	}
	if (baseline.status === 'error' || candidate.status === 'error') {
		return {
			classification: 'error',
			reasons: [
				...(baseline.status === 'error' ? [`baseline error: ${baseline.error ?? 'unknown error'}`] : []),
				...(candidate.status === 'error' ? [`candidate error: ${candidate.error ?? 'unknown error'}`] : []),
			],
			...(baseline.score !== undefined && candidate.score !== undefined
				? { scoreDelta: candidate.score - baseline.score }
				: {}),
		};
	}
	const reasons: string[] = [];
	let regressed = false;
	let improved = false;
	if (baseline.status === 'passed' && candidate.status !== 'passed') {
		regressed = true;
		reasons.push(`candidate status changed from passed to ${candidate.status}`);
	} else if (baseline.status !== 'passed' && candidate.status === 'passed') {
		improved = true;
		reasons.push(`candidate status changed from ${baseline.status} to passed`);
	}
	let scoreDelta: number | undefined;
	if (baseline.score !== undefined && candidate.score !== undefined) {
		scoreDelta = candidate.score - baseline.score;
		if (scoreDelta < -maxDrop) {
			regressed = true;
			reasons.push(`score dropped by ${Math.abs(scoreDelta)}`);
		} else if (scoreDelta > maxDrop) {
			improved = true;
			reasons.push(`score improved by ${scoreDelta}`);
		}
	}
	if (baseline.checks && candidate.checks) {
		for (const [key, before] of Object.entries(baseline.checks)) {
			const after = candidate.checks[key];
			if (after === undefined || typeof before !== typeof after) continue;
			if (typeof before === 'boolean' && typeof after === 'boolean') {
				if (before && !after) {
					regressed = true;
					reasons.push(`check "${key}" regressed from true to false`);
				} else if (!before && after) {
					improved = true;
					reasons.push(`check "${key}" improved from false to true`);
				}
			} else if (typeof before === 'number' && typeof after === 'number') {
				const delta = lowerIsBetter.has(key) ? before - after : after - before;
				if (delta < -maxDrop) {
					regressed = true;
					reasons.push(`check "${key}" regressed by ${Math.abs(delta)}`);
				} else if (delta > maxDrop) {
					improved = true;
					reasons.push(`check "${key}" improved by ${Math.abs(delta)}`);
				}
			}
		}
	}
	return {
		classification: regressed ? 'regressed' : improved ? 'improved' : 'unchanged',
		reasons,
		...(scoreDelta !== undefined ? { scoreDelta } : {}),
	};
}

export async function runRegressionCheck<TInput = unknown, TExpected = unknown>(
	options: RegressionCheckOptions<TInput, TExpected>,
): Promise<RegressionReport> {
	if (!options || typeof options !== 'object') throw new TypeError('Regression check options are required');
	const dataset = validateDataset(options.dataset);
	if (!options.baseline || typeof options.baseline.evaluate !== 'function') {
		throw new TypeError('Regression check requires a baseline evaluator');
	}
	if (!options.candidate || typeof options.candidate.evaluate !== 'function') {
		throw new TypeError('Regression check requires a candidate evaluator');
	}
	const baselineVersion = assertNonEmptyString(options.baseline.version, 'Baseline version');
	const candidateVersion = assertNonEmptyString(options.candidate.version, 'Candidate version');
	const maxScoreDrop = options.maxScoreDrop ?? 0;
	if (!Number.isFinite(maxScoreDrop) || maxScoreDrop < 0) {
		throw new RangeError('maxScoreDrop must be a nonnegative finite number');
	}
	const lowerIsBetter = options.lowerIsBetter ?? [];
	if (
		!Array.isArray(lowerIsBetter) ||
		lowerIsBetter.some(key => typeof key !== 'string' || !key.trim())
	) {
		throw new TypeError('lowerIsBetter entries must be nonempty strings');
	}
	const concurrency = options.concurrency ?? 4;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 100) {
		throw new RangeError('Regression concurrency must be an integer between 1 and 100');
	}
	const now = options.now ?? Date.now;
	const redactor = new Redactor(options.redaction);
	const id = options.id ?? randomUUID();
	if (typeof id !== 'string' || !id.trim()) throw new TypeError('Regression report id must be nonempty');
	const startedAt = assertTimestamp(now(), 'Evaluation clock');
	const results = new Array<RegressionCaseResult>(dataset.cases.length);
	let nextIndex = 0;

	const worker = async (): Promise<void> => {
		while (true) {
			if (options.signal?.aborted) throw options.signal.reason ?? new Error('Regression check aborted');
			const index = nextIndex;
			nextIndex += 1;
			if (index >= dataset.cases.length) return;
			const testCase = dataset.cases[index];
			const baseline = await evaluateCase(
				options.baseline.evaluate,
				testCase,
				dataset.id,
				dataset.version,
				now,
				options.signal,
				redactor,
			);
			const candidate = await evaluateCase(
				options.candidate.evaluate,
				testCase,
				dataset.id,
				dataset.version,
				now,
				options.signal,
				redactor,
			);
			let comparison: RegressionComparison;
			try {
				comparison = options.compare
					? await options.compare(cloneJson(testCase, 'Evaluation case'), baseline, candidate)
					: compareEvaluationObservations(baseline, candidate, { maxScoreDrop, lowerIsBetter });
			} catch (error) {
				comparison = {
					classification: 'error',
					reasons: [`Comparator failed: ${errorMessage(error)}`],
				};
			}
			if (
				!comparison ||
				!['improved', 'unchanged', 'regressed', 'error'].includes(comparison.classification)
			) {
				comparison = { classification: 'error', reasons: ['Comparator returned an invalid classification'] };
			}
			results[index] = {
				caseId: testCase.id,
				baseline,
				candidate,
				classification: comparison.classification,
				reasons: (comparison.reasons ?? []).map(reason => redactor.redactString(String(reason))),
				...(comparison.scoreDelta !== undefined ? { scoreDelta: comparison.scoreDelta } : {}),
			};
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(concurrency, dataset.cases.length) }, () => worker()),
	);
	const finishedAt = assertTimestamp(now(), 'Evaluation clock');
	const summary: RegressionSummary = {
		total: results.length,
		baselinePassed: results.filter(result => result.baseline.status === 'passed').length,
		candidatePassed: results.filter(result => result.candidate.status === 'passed').length,
		improved: results.filter(result => result.classification === 'improved').length,
		unchanged: results.filter(result => result.classification === 'unchanged').length,
		regressed: results.filter(result => result.classification === 'regressed').length,
		errors: results.filter(result => result.classification === 'error').length,
	};
	return {
		id: id.trim(),
		datasetId: dataset.id,
		datasetVersion: dataset.version,
		baselineVersion,
		candidateVersion,
		startedAt,
		finishedAt,
		durationMs: duration(startedAt, finishedAt),
		ok: summary.regressed === 0 && summary.errors === 0,
		summary,
		cases: results,
	};
}
