#!/usr/bin/env bun
import { join, resolve } from 'node:path';
import { importHarborJob } from './lib/harbor-import.js';
import { readManifest } from './lib/manifest.js';
import { computeReport, renderReportMarkdown } from './lib/report.js';
import { defaultAuthFile, harborJobDirectory, readSecretValues } from './lib/runner.js';
import { writeReport } from './lib/store.js';

function usage(): never {
	process.stderr.write(
		'Usage: bun benchmarks/import.ts --run-dir <run> [--job-dir <harbor-job>] [--auth-file <auth.json>]\n',
	);
	process.exit(2);
}

function parseArgs(argv: string[]): { runDir: string; jobDir?: string; authFile: string } {
	let runDir: string | undefined;
	let jobDir: string | undefined;
	let authFile = defaultAuthFile();
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		const value = argv[index + 1];
		if (arg === '--help' || arg === '-h') usage();
		if (arg === '--run-dir' && value) {
			runDir = value;
			index++;
		} else if (arg === '--job-dir' && value) {
			jobDir = value;
			index++;
		} else if (arg === '--auth-file' && value) {
			authFile = value;
			index++;
		} else if (arg === '--run-dir' || arg === '--job-dir' || arg === '--auth-file') {
			usage();
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	if (!runDir) usage();
	return {
		runDir: resolve(runDir),
		jobDir: jobDir ? resolve(jobDir) : undefined,
		authFile: resolve(authFile),
	};
}

const args = parseArgs(process.argv.slice(2));
const manifest = readManifest(join(args.runDir, 'manifest.json'));
const jobDir = args.jobDir ?? harborJobDirectory(args.runDir, manifest.runId);
const knownSecrets = readSecretValues(args.authFile);
const summary = importHarborJob(args.runDir, jobDir, manifest, { knownSecrets });
const report = computeReport(manifest, summary.trials);
writeReport(args.runDir, report, renderReportMarkdown(report, manifest));

process.stdout.write(`${JSON.stringify({
	runDir: args.runDir,
	jobDir,
	imported: summary.imported,
	sampleSize: report.sampleSize,
	passAt1: report.metrics.passAt1,
	passAt3: report.metrics.passAt3,
	costPerSolveUsd: report.metrics.costPerSolveUsd,
	rankingEligible: report.rankingEligible,
	rankingReason: report.rankingReason,
	report: join(args.runDir, 'report.md'),
}, null, 2)}\n`);
