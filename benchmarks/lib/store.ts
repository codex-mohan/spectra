import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sanitizeTaskId, sha256Hex, writeJson } from './manifest.js';
import type { BenchmarkReport, TrialRecord } from './types.js';

function assertSafeSegment(value: string, label: string): string {
	if (!value || value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
		throw new Error(`${label} must be a single path segment.`);
	}
	return value;
}

function atomicWrite(path: string, content: string): void {
	const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(temp, content, 'utf8');
	renameSync(temp, path);
}

export function createRunDirectory(outputRoot: string, runId: string): string {
	const safeRunId = assertSafeSegment(runId, 'runId');
	const runDir = resolve(outputRoot, safeRunId);
	const root = resolve(outputRoot);
	if (!runDir.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`)) {
		throw new Error('Run directory escapes output root.');
	}
	if (existsSync(runDir)) {
		throw new Error(`Run directory already exists: ${runDir}`);
	}
	mkdirSync(join(runDir, 'trials'), { recursive: true });
	mkdirSync(join(runDir, 'trajectories'), { recursive: true });
	return runDir;
}

export function writeManifest(runDir: string, manifest: unknown): void {
	writeJson(join(runDir, 'manifest.json'), manifest);
}

export function writeTrial(
	runDir: string,
	record: TrialRecord,
	sanitizedTrajectory: string | null,
): TrialRecord {
	const slug = sanitizeTaskId(record.id);
	const trialPath = join(runDir, 'trials', `${slug}.json`);
	let updated: TrialRecord = { ...record, trajectoryPath: null, trajectorySha256: null };

	if (sanitizedTrajectory !== null) {
		const relative = `trajectories/${slug}.jsonl`;
		const absolute = join(runDir, relative);
		atomicWrite(absolute, sanitizedTrajectory);
		updated = {
			...updated,
			trajectoryPath: relative,
			trajectorySha256: sha256Hex(sanitizedTrajectory),
		};
	}

	atomicWrite(trialPath, `${JSON.stringify(updated, null, 2)}\n`);
	return updated;
}

export function writeRawHarborResult(runDir: string, trialId: string, sanitizedResult: unknown): string {
	const slug = sanitizeTaskId(trialId);
	const relative = `trials/${slug}.harbor-result.json`;
	atomicWrite(join(runDir, relative), `${JSON.stringify(sanitizedResult, null, 2)}\n`);
	return relative;
}

export function readTrials(runDir: string): TrialRecord[] {
	const dir = join(runDir, 'trials');
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith('.json') && !name.endsWith('.harbor-result.json'))
		.sort()
		.map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as TrialRecord);
}

export function writeReport(runDir: string, report: BenchmarkReport, markdown: string): void {
	atomicWrite(join(runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
	atomicWrite(join(runDir, 'report.md'), markdown.endsWith('\n') ? markdown : `${markdown}\n`);
}
