#!/usr/bin/env bun
/**
 * Compare the legacy ripgrep path with Branchcut native discovery and the
 * Branchcut CLI on the same deterministic corpus.
 *
 * Usage:
 *   bun benchmarks/search-parity.ts <branchcut-cli> <branchcut-node-package-dir> [iterations]
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
	discoverFiles,
	searchContent,
	type SearchServiceOptions,
} from '../packages/code/src/services/search.js';

const QUERY = 'NEEDLE_[0-9]+';
const GLOB = '*.ts';
const ITERATIONS = Number(process.argv[4] ?? 8);
const CLI_PATH = process.argv[2];
const NATIVE_PACKAGE = process.argv[3];

if (!CLI_PATH || !NATIVE_PACKAGE) {
	console.error('Usage: bun benchmarks/search-parity.ts <branchcut-cli> <branchcut-node-package-dir> [iterations]');
	process.exit(2);
}

interface MatchResult {
	path: string;
	line: number;
	text: string;
}

interface BackendRun {
	files: string[];
	matches: MatchResult[];
	globText: string;
	grepText: string;
	calls: number;
}

interface TimingResult {
	globMs: number;
	grepMs: number;
	locateMs: number;
}

function normalizePath(value: string): string {
	return value.split(sep).join('/').split('\\').join('/');
}

function relativePath(root: string, value: string): string {
	return normalizePath(relative(root, resolve(value)) || '.');
}

function sortMatches(matches: MatchResult[]): MatchResult[] {
	return [...matches].sort((a, b) =>
		a.path.localeCompare(b.path) || a.line - b.line || a.text.localeCompare(b.text),
	);
}

function stripRoot(root: string, line: string): string {
	const forms = [root, root.split('\\').join('/')];
	for (const form of forms) {
		const slashForm = form.endsWith('/') ? form : form + '/';
		if (line.startsWith(slashForm)) return line.slice(slashForm.length);
		const windowsForm = form.endsWith('\\') ? form : form + '\\';
		if (line.startsWith(windowsForm)) return line.slice(windowsForm.length);
	}
	return line;
}

function runRg(root: string): BackendRun {
	const filesRun = spawnSync('rg', [
		'--no-config', '--files', '--hidden', '--glob=!.git/*', `--glob=${GLOB}`, root,
	], { encoding: 'utf8' });
	if (filesRun.error) throw filesRun.error;
	if (filesRun.status !== 0 && filesRun.status !== 1) {
		throw new Error(`rg --files failed: ${filesRun.stderr.trim()}`);
	}
	const rawFiles = filesRun.stdout.split(/\r?\n/).filter(Boolean);
	const files = rawFiles
		.map((line) => normalizePath(stripRoot(root, line)))
		.sort();

	const grepRun = spawnSync('rg', [
		'-n', '--no-heading', '--hidden', '--no-config', '--glob=!.git/*',
		'--max-count=50', `--glob=${GLOB}`, '--', QUERY, root,
	], { encoding: 'utf8' });
	if (grepRun.error) throw grepRun.error;
	if (grepRun.status !== 0 && grepRun.status !== 1) {
		throw new Error(`rg search failed: ${grepRun.stderr.trim()}`);
	}
	const matches: MatchResult[] = [];
	for (const line of grepRun.stdout.split(/\r?\n/).filter(Boolean)) {
		const match = /^(.+?):(\d+):(.*)$/.exec(stripRoot(root, line));
		if (!match) throw new Error(`Could not parse rg output line: ${line}`);
		matches.push({
			path: normalizePath(match[1]!),
			line: Number(match[2]),
			text: match[3]!,
		});
	}
	return {
		files,
		matches: sortMatches(matches),
		globText: rawFiles.join('\n'),
		grepText: grepRun.stdout.trim(),
		calls: 2,
	};
}

async function runBranchcut(
	root: string,
	options: SearchServiceOptions,
	expectedBackend: 'branchcut-native' | 'branchcut-cli',
): Promise<BackendRun> {
	const discovered = await discoverFiles(
		{ cwd: root, pattern: GLOB, maxResults: 5000 },
		options,
	);
	if (discovered.selection.backend !== expectedBackend) {
		throw new Error(`Expected ${expectedBackend}, got ${discovered.selection.backend}: ${discovered.selection.reason}`);
	}
	const content = await searchContent(
		{ cwd: root, pattern: QUERY, include: GLOB, maxResults: 50 },
		options,
	);
	const files = discovered.files
		.map((file) => relativePath(root, file))
		.sort();
	const matches = sortMatches(content.matches
		.filter((match) => match.kind === 'match')
		.map((match) => ({
			path: relativePath(root, match.path),
			line: match.line,
			text: match.text,
		})));
	return {
		files,
		matches,
		globText: discovered.files.join('\n'),
		grepText: matches.map((match) => `${match.path}:${match.line}:${match.text}`).join('\n'),
		calls: 2,
	};
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle]!;
	return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}

async function measure(fn: () => unknown | Promise<unknown>, iterations: number): Promise<number> {
	await fn();
	const samples: number[] = [];
	for (let index = 0; index < iterations; index++) {
		const start = performance.now();
		await fn();
		samples.push(performance.now() - start);
	}
	return round(median(samples));
}

async function createCorpus(root: string): Promise<void> {
	await mkdir(join(root, '.git', 'refs', 'heads'), { recursive: true });
	await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
	await writeFile(join(root, '.gitignore'), 'ignored/\n');
	await writeFile(join(root, '.ignore'), 'ignored-two/\n');
	await mkdir(join(root, 'ignored'));
	await mkdir(join(root, 'ignored-two'));
	await writeFile(join(root, 'ignored', 'secret.ts'), 'export const ignored = "NEEDLE_1";\n');
	await writeFile(join(root, 'ignored-two', 'secret.ts'), 'export const ignored = "NEEDLE_2";\n');
	await writeFile(join(root, '.hidden.ts'), 'export const hidden = "NEEDLE_7";\n');
	await writeFile(join(root, 'café.ts'), '// café\n// NEEDLE_3 café\nexport const value = 1;\n');
	await writeFile(join(root, 'notes.md'), '# NEEDLE_1\n');
	await writeFile(join(root, 'notes.tsx'), 'export const tsx = "NEEDLE_1";\n');

	const directories = 40;
	const filesPerDirectory = 30;
	for (let directory = 0; directory < directories; directory++) {
		const dirPath = join(root, 'src', `mod-${String(directory).padStart(2, '0')}`);
		await mkdir(dirPath, { recursive: true });
		const writes: Promise<void>[] = [];
		for (let fileIndex = 0; fileIndex < filesPerDirectory; fileIndex++) {
			const lines: string[] = [];
			for (let lineIndex = 1; lineIndex <= 14; lineIndex++) {
				if (directory === 7 && fileIndex === 12 && lineIndex === 8) {
					lines.push('export const core = "NEEDLE_42";');
				} else if (directory === 31 && fileIndex === 3 && lineIndex === 4) {
					lines.push('export const unicode = "NEEDLE_99";');
				} else if (directory === 31 && fileIndex === 3 && lineIndex === 10) {
					lines.push('export const second = "NEEDLE_100";');
				} else if (directory === 5 && fileIndex === 0 && lineIndex === 3) {
					lines.push('export const decoy = "NEEDLE";');
				} else {
					lines.push(`export const value_${directory}_${fileIndex}_${lineIndex} = ${directory * 1000 + fileIndex * 20 + lineIndex};`);
				}
			}
			const filePath = join(dirPath, `file-${String(fileIndex).padStart(2, '0')}.ts`);
			writes.push(writeFile(filePath, lines.join('\n') + '\n'));
		}
		await Promise.all(writes);
	}
}

function ensureParity(label: string, left: BackendRun, right: BackendRun): void {
	if (JSON.stringify(left.files) !== JSON.stringify(right.files)) {
		const onlyLeft = left.files.filter((file) => !right.files.includes(file)).slice(0, 5);
		const onlyRight = right.files.filter((file) => !left.files.includes(file)).slice(0, 5);
		throw new Error(
			`${label}: file discovery differs (${left.files.length} vs ${right.files.length}); `
			+ `left-only=[${onlyLeft.join(', ')}] right-only=[${onlyRight.join(', ')}]`,
		);
	}
	if (JSON.stringify(left.matches) !== JSON.stringify(right.matches)) {
		throw new Error(
			`${label}: content matches differ; left=${JSON.stringify(left.matches).slice(0, 400)} `
			+ `right=${JSON.stringify(right.matches).slice(0, 400)}`,
		);
	}
}

const root = await mkdtemp(join(tmpdir(), 'spectra-search-parity-'));
try {
	await createCorpus(root);
	const nativePackage = JSON.parse(await readFile(join(NATIVE_PACKAGE, 'package.json'), 'utf8')) as { version?: string };
	const cliVersion = spawnSync(CLI_PATH, ['--version'], { encoding: 'utf8' });
	if (cliVersion.error) throw cliVersion.error;
	if (cliVersion.status !== 0) throw new Error(`Could not run Branchcut CLI at ${CLI_PATH}`);
	const rgVersion = spawnSync('rg', ['--version'], { encoding: 'utf8' });
	if (rgVersion.error) throw rgVersion.error;

	const options: SearchServiceOptions = {
		binaryPath: CLI_PATH,
		env: {
			...process.env,
			SPECTRA_BRANCHCUT_NODE_PATH: NATIVE_PACKAGE,
		},
	};

	const rgResult = runRg(root);
	const nativeResult = await runBranchcut(root, options, 'branchcut-native');
	const cliResult = await runBranchcut(root, { ...options, preferNative: false }, 'branchcut-cli');
	ensureParity('rg vs branchcut-native', rgResult, nativeResult);
	ensureParity('rg vs branchcut-cli', rgResult, cliResult);
	ensureParity('branchcut-native vs branchcut-cli', nativeResult, cliResult);

	const rgGlob = () => spawnSync('rg', [
		'--no-config', '--files', '--hidden', '--glob=!.git/*', `--glob=${GLOB}`, root,
	], { encoding: 'utf8' });
	const rgGrep = () => spawnSync('rg', [
		'-n', '--no-heading', '--hidden', '--no-config', '--glob=!.git/*',
		'--max-count=50', `--glob=${GLOB}`, '--', QUERY, root,
	], { encoding: 'utf8' });
	const branchcutGlob = (native: boolean) => () => discoverFiles(
		{ cwd: root, pattern: GLOB, maxResults: 5000 },
		native ? options : { ...options, preferNative: false },
	);
	const branchcutGrep = () => searchContent(
		{ cwd: root, pattern: QUERY, include: GLOB, maxResults: 50 },
		options,
	);
	const repeats = Math.max(2, ITERATIONS);

	const measureBackend = async (
		glob: () => unknown | Promise<unknown>,
		grep: () => unknown | Promise<unknown>,
		locate: () => unknown | Promise<unknown>,
	): Promise<TimingResult> => ({
		globMs: await measure(glob, repeats),
		grepMs: await measure(grep, repeats),
		locateMs: await measure(locate, ITERATIONS),
	});

	const rgTiming = await measureBackend(rgGlob, rgGrep, () => runRg(root));
	const nativeTiming = await measureBackend(
		branchcutGlob(true),
		branchcutGrep,
		() => runBranchcut(root, options, 'branchcut-native'),
	);
	const cliTiming = await measureBackend(
		branchcutGlob(false),
		branchcutGrep,
		() => runBranchcut(root, { ...options, preferNative: false }, 'branchcut-cli'),
	);

	const estimatedTokens = (run: BackendRun): number => Math.ceil((run.globText.length + run.grepText.length) / 4);
	const summary = {
		corpus: {
			files: rgResult.files.length,
			glob: GLOB,
			query: QUERY,
			matches: rgResult.matches.length,
		},
		versions: {
			rg: rgVersion.stdout.split(/\r?\n/)[0]?.trim(),
			branchcutCli: cliVersion.stdout.trim(),
			branchcutNode: nativePackage.version,
		},
		parity: {
			files: true,
			matches: true,
		},
		iterations: ITERATIONS,
		backends: {
			rg: {
				backend: 'rg',
				calls: rgResult.calls,
				estimatedTokens: estimatedTokens(rgResult),
				...rgTiming,
			},
			branchcutNative: {
				backend: 'branchcut-native + branchcut-cli',
				calls: nativeResult.calls,
				estimatedTokens: estimatedTokens(nativeResult),
				...nativeTiming,
			},
			branchcutCli: {
				backend: 'branchcut-cli',
				calls: cliResult.calls,
				estimatedTokens: estimatedTokens(cliResult),
				...cliTiming,
			},
		},
	};
	process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} finally {
	await rm(root, { recursive: true, force: true });
}
