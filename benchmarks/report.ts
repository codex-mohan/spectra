#!/usr/bin/env bun
import { resolve } from 'node:path';
import { readManifest } from './lib/manifest.js';
import { computeReport, renderReportMarkdown } from './lib/report.js';
import { readTrials, writeReport } from './lib/store.js';

function usage(): never {
	process.stderr.write('Usage: bun benchmarks/report.ts --run-dir <benchmarks/results/run-id>\n');
	process.exit(2);
}

function parseRunDir(argv: string[]): string {
	if (argv.length === 1 && !argv[0]!.startsWith('-')) return argv[0]!;
	const index = argv.indexOf('--run-dir');
	if (index >= 0 && argv[index + 1]) return argv[index + 1]!;
	return usage();
}

const argv = process.argv.slice(2);
const runDir = resolve(parseRunDir(argv));
const manifest = readManifest(resolve(runDir, 'manifest.json'));
const trials = readTrials(runDir);
const report = computeReport(manifest, trials);
const markdown = renderReportMarkdown(report, manifest);
writeReport(runDir, report, markdown);

process.stdout.write(`${JSON.stringify({
	runDir,
	sampleSize: report.sampleSize,
	passAt1: report.metrics.passAt1,
	passAt3: report.metrics.passAt3,
	costPerSolveUsd: report.metrics.costPerSolveUsd,
	rankingEligible: report.rankingEligible,
}, null, 2)}\n`);
