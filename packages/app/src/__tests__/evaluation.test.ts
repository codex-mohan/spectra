import { describe, expect, it } from 'vitest';
import {
	compareEvaluationObservations,
	runRegressionCheck,
	type EvaluationDataset,
	type EvaluationObservation,
} from '../index.js';

const secret = 'sk-live-evaluation-secret-123456';

const dataset: EvaluationDataset<{ value: number }, number> = {
	id: 'regression-suite',
	version: '1.0.0',
	cases: [
		{ id: 'stable', input: { value: 1 }, expected: 1 },
		{ id: 'worse', input: { value: 2 }, expected: 2 },
		{ id: 'better', input: { value: 3 }, expected: 3 },
	],
};

describe('evaluation regression checks', () => {
	it('compares versions by status, score, checks, and preserves dataset order', async () => {
		const baseline = async (testCase: Readonly<{ id: string }>): Promise<EvaluationObservation> => {
			if (testCase.id === 'better') {
				return { status: 'passed', score: 0.6, checks: { correct: false, latency: 200 }, metrics: { tokens: 100 } };
			}
			return { status: 'passed', score: 0.9, checks: { correct: true, latency: 100 }, metrics: { tokens: 100 } };
		};
		const candidate = async (testCase: Readonly<{ id: string }>): Promise<EvaluationObservation> => {
			if (testCase.id === 'worse') {
				return { status: 'passed', score: 0.7, checks: { correct: false, latency: 130 }, metrics: { tokens: 110 } };
			}
			if (testCase.id === 'better') {
				return { status: 'passed', score: 0.9, checks: { correct: true, latency: 80 }, metrics: { tokens: 90 } };
			}
			return { status: 'passed', score: 0.9, checks: { correct: true, latency: 100 }, metrics: { tokens: 100 } };
		};
		const report = await runRegressionCheck({
			id: 'report-1',
			dataset,
			baseline: { version: 'v1', evaluate: baseline },
			candidate: { version: 'v2', evaluate: candidate },
			maxScoreDrop: 0.05,
			lowerIsBetter: ['latency'],
			concurrency: 2,
		});

		expect(report.id).toBe('report-1');
		expect(report.baselineVersion).toBe('v1');
		expect(report.candidateVersion).toBe('v2');
		expect(report.ok).toBe(false);
		expect(report.cases.map(entry => entry.caseId)).toEqual(['stable', 'worse', 'better']);
		expect(report.cases.map(entry => entry.classification)).toEqual(['unchanged', 'regressed', 'improved']);
		expect(report.cases[1]?.scoreDelta).toBeCloseTo(-0.2);
		expect(report.cases[1]?.reasons.join(' ')).toContain('score dropped');
		expect(report.cases[1]?.reasons.join(' ')).toContain('check "correct" regressed');
		expect(report.cases[1]?.reasons.join(' ')).toContain('check "latency" regressed');
		expect(report.cases[2]?.scoreDelta).toBeCloseTo(0.3);
		expect(report.cases[2]?.reasons.join(' ')).toContain('score improved');
		expect(report.cases[2]?.reasons.join(' ')).toContain('check "correct" improved');
		expect(report.cases[2]?.reasons.join(' ')).toContain('check "latency" improved');
		expect(report.summary).toEqual({
			total: 3,
			baselinePassed: 3,
			candidatePassed: 3,
			improved: 1,
			unchanged: 1,
			regressed: 1,
			errors: 0,
		});
	});

	it('flags failed candidates and captures redacted evaluator errors', async () => {
		const failingDataset: EvaluationDataset = {
			id: 'failure-suite',
			version: '1',
			cases: [
				{ id: 'throws' },
				{ id: 'invalid' },
				{ id: 'failed' },
			],
		};
		const baseline = async (): Promise<EvaluationObservation> => ({ status: 'passed', score: 1 });
		const candidate = async (testCase: Readonly<{ id: string }>): Promise<EvaluationObservation> => {
			if (testCase.id === 'throws') throw new Error(`request failed with ${secret}`);
			if (testCase.id === 'invalid') return { status: 'unknown' } as unknown as EvaluationObservation;
			return { status: 'failed', error: 'assertion mismatch', score: 0.2 };
		};
		const report = await runRegressionCheck({
			id: 'failure-report',
			dataset: failingDataset,
			baseline: { version: 'v1', evaluate: baseline },
			candidate: { version: 'v2', evaluate: candidate },
			redaction: { secretRefs: { API_KEY: secret } },
		});

		expect(report.ok).toBe(false);
		expect(report.summary.errors).toBe(2);
		expect(report.summary.regressed).toBe(1);
		expect(report.cases[0]).toMatchObject({
			classification: 'error',
			candidate: { status: 'error' },
		});
		expect(report.cases[0]?.candidate.error).toContain('{{secret:API_KEY}}');
		expect(report.cases[0]?.candidate.error).not.toContain(secret);
		expect(report.cases[1]?.candidate.error).toContain('Evaluation status must be passed');
		expect(report.cases[2]?.classification).toBe('regressed');
		expect(report.cases[2]?.reasons.join(' ')).toContain('candidate status changed from passed to failed');
		expect(JSON.stringify(report)).not.toContain(secret);
	});

	it('supports custom comparators, secret redaction, cancellation, and option checks', async () => {
		expect(compareEvaluationObservations(
			{ status: 'passed', score: 0.8, checks: { pass: true } },
			{ status: 'passed', score: 0.75, checks: { pass: false } },
			{ maxScoreDrop: 0.1 },
		).classification).toBe('regressed');

		const custom = await runRegressionCheck({
			id: 'custom-report',
			dataset,
			baseline: { version: 'v1', evaluate: () => ({ status: 'passed', score: 1 }) },
			candidate: { version: 'v2', evaluate: () => ({ status: 'passed', score: 1 }) },
			redaction: { secretRefs: { API_KEY: secret } },
			compare: () => ({
				classification: 'regressed',
				reasons: [`requires ${secret}`],
			}),
		});
		expect(custom.ok).toBe(false);
		expect(custom.cases.every(entry => entry.classification === 'regressed')).toBe(true);
		expect(custom.cases[0]?.reasons[0]).toContain('{{secret:API_KEY}}');
		expect(custom.cases[0]?.reasons[0]).not.toContain(secret);

		const controller = new AbortController();
		controller.abort(new Error('cancelled by host'));
		await expect(runRegressionCheck({
			dataset,
			baseline: { version: 'v1', evaluate: () => ({ status: 'passed' }) },
			candidate: { version: 'v2', evaluate: () => ({ status: 'passed' }) },
			signal: controller.signal,
		})).rejects.toThrow('cancelled by host');

		await expect(runRegressionCheck({
			dataset: { ...dataset, cases: [] },
			baseline: { version: 'v1', evaluate: () => ({ status: 'passed' }) },
			candidate: { version: 'v2', evaluate: () => ({ status: 'passed' }) },
		})).rejects.toThrow(/at least one case/);
		await expect(runRegressionCheck({
			dataset: {
				...dataset,
				cases: [
					{ id: 'dup', input: 1 },
					{ id: 'dup', input: 1 },
				],
			},
			baseline: { version: 'v1', evaluate: () => ({ status: 'passed' }) },
			candidate: { version: 'v2', evaluate: () => ({ status: 'passed' }) },
		})).rejects.toThrow(/Duplicate evaluation case id/);
	});

	it('bounds concurrent case evaluation without changing result order', async () => {
		const manyCases: EvaluationDataset<number> = {
			id: 'concurrency-suite',
			version: '1',
			cases: [
				{ id: 'one', input: 1 },
				{ id: 'two', input: 2 },
				{ id: 'three', input: 3 },
				{ id: 'four', input: 4 },
			],
		};
		let active = 0;
		let maxActive = 0;
		const evaluate = async (testCase: Readonly<{ id: string; input: number }>): Promise<EvaluationObservation> => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			try {
				await new Promise(resolve => setTimeout(resolve, 10));
				return { status: 'passed', score: testCase.input / 4 };
			} finally {
				active -= 1;
			}
		};
		const report = await runRegressionCheck({
			dataset: manyCases,
			baseline: { version: 'v1', evaluate },
			candidate: { version: 'v2', evaluate },
			concurrency: 2,
		});
		expect(report.ok).toBe(true);
		expect(report.cases.map(entry => entry.caseId)).toEqual(['one', 'two', 'three', 'four']);
		expect(maxActive).toBeLessThanOrEqual(2);
	});
});
