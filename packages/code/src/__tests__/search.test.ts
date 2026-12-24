import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
	BRANCHCUT_PATH_ENV,
	discoverFiles,
	normalizeSearchGlob,
	searchContent,
	selectionDetails,
	type SearchServiceOptions,
} from '../services/search.js';
import { createGlobTool } from '../tools/glob.js';
import { createGrepTool } from '../tools/grep.js';
import { DEFAULT_OUTPUT_TRUNCATE_BYTES } from '../security/output-guard.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'spectra-search-'));
	temporaryDirectories.push(directory);
	return directory;
}

async function temporaryExecutable(directory: string): Promise<string> {
	const executable = join(directory, 'branchcut');
	await writeFile(executable, 'fixture');
	await chmod(executable, 0o755);
	return executable;
}

function nativeQuery(yielded: string[], failAfter?: number) {
	const seen: {
		options?: Record<string, unknown>;
		cwd?: string;
		searchOptions?: Record<string, unknown>;
	} = {};
	class Query {
		constructor(options: Record<string, unknown>) {
			seen.options = options;
		}

		async *search(cwd: string, searchOptions: Record<string, unknown> = {}) {
			seen.cwd = cwd;
			seen.searchOptions = searchOptions;
			for (let index = 0; index < yielded.length; index++) {
				if (failAfter !== undefined && index === failAfter) throw new Error('native traversal failed');
				yield yielded[index]!;
			}
		}
	}
	return { module: { Query }, seen };
}

interface FakeSpawnOutcome {
	records?: Array<string | Record<string, unknown>>;
	code?: number;
	stderr?: string;
	error?: Error;
	hang?: boolean;
}

function fakeSpawn(outcome: FakeSpawnOutcome) {
	const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];
	let killed = false;
	const spawnProcess = ((command: string, args: readonly string[] = [], options?: unknown) => {
		calls.push({ command, args, options });
		const child = new EventEmitter() as unknown as ChildProcess;
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const stdin = new PassThrough();
		Object.assign(child, {
			stdout,
			stderr,
			stdin,
			kill: () => {
				killed = true;
				if (!outcome.hang) child.emit('close', null, 'SIGTERM');
				return true;
			},
		});
		if (!outcome.hang) {
			setTimeout(() => {
				if (outcome.error) {
					child.emit('error', outcome.error);
					return;
				}
				for (const record of outcome.records ?? []) {
					stdout.write(`${typeof record === 'string' ? record : JSON.stringify(record)}\n`);
				}
				if (outcome.stderr) stderr.write(outcome.stderr);
				stdout.end();
				stderr.end();
				child.emit('close', outcome.code ?? 0, null);
			}, 0);
		}
		return child;
	}) as unknown as typeof spawn;
	return { spawnProcess, calls, wasKilled: () => killed };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find((part) => part.type === 'text')?.text ?? '';
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('search service', () => {
	it('normalizes short globs while preserving explicit slash paths', () => {
		expect(normalizeSearchGlob('*.ts')).toBe('**/*.ts');
		expect(normalizeSearchGlob('*.{ts,js}')).toBe('**/*.{ts,js}');
		expect(normalizeSearchGlob('src/*.ts')).toBe('src/*.ts');
		expect(normalizeSearchGlob('')).toBe('');
	});

	it('uses the native Branchcut query and returns sorted, capped absolute paths', async () => {
		const cwd = await temporaryDirectory();
		const native = nativeQuery(['src/z.ts', 'src/a.ts', 'src/m.ts']);
		const result = await discoverFiles(
			{ cwd, pattern: '*.ts', maxResults: 2 },
			{ nativeLoader: () => native.module },
		);

		expect(native.seen.options).toEqual({
			globs: ['**/*.ts'],
			exclude: ['**/.git/**'],
			hidden: true,
			ignore: true,
		});
		expect(native.seen.cwd).toBe(cwd);
		expect(result.files).toEqual([resolve(cwd, 'src/a.ts'), resolve(cwd, 'src/m.ts')]);
		expect(result.total).toBe(3);
		expect(result.truncated).toBe(true);
		expect(result.selection).toMatchObject({
			backend: 'branchcut-native',
			nativeModule: 'injected-native-loader',
		});
	});

	it('selects the CLI fallback explicitly when native support is unavailable', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({
			records: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
		});
		const options: SearchServiceOptions = {
			binaryPath,
			nativeLoader: () => ({ Query: class {} }),
			spawnProcess: fake.spawnProcess,
		};

		const result = await discoverFiles({ cwd, pattern: '*.ts', maxResults: 1 }, options);

		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]?.args).toEqual([
			'find',
			'--json',
			'--hidden',
			'--ignore',
			'--exclude',
			'**/.git/**',
			'--glob',
			'**/*.ts',
			'--cwd',
			cwd,
		]);
		expect(result.files).toEqual([resolve(cwd, 'src/a.ts')]);
		expect(result.total).toBe(2);
		expect(result.selection).toMatchObject({
			backend: 'branchcut-cli',
			fallbackFrom: 'branchcut-native',
			binaryPath,
		});
		expect(result.selection.fallbackReason).toContain('native-unsupported');
	});

	it('can force the CLI and report that native support was disabled', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({ records: [{ path: 'result.ts' }] });
		let nativeCalled = false;
		const result = await discoverFiles(
			{ cwd, pattern: '*.ts' },
			{
				binaryPath,
				preferNative: false,
				nativeLoader: () => {
					nativeCalled = true;
					return nativeQuery(['wrong.ts']);
				},
				spawnProcess: fake.spawnProcess,
			},
		);

		expect(nativeCalled).toBe(false);
		expect(result.selection.backend).toBe('branchcut-cli');
		expect(result.selection.fallbackFrom).toBeUndefined();
		expect(result.selection.reason).toContain('native backend was disabled');
	});

	it('reports missing binaries with attempted paths and an actionable message', async () => {
		const cwd = await temporaryDirectory();
		const missing = join(cwd, 'missing-branchcut');
		await expect(
			discoverFiles(
				{ cwd, pattern: '*.ts' },
				{ preferNative: false, binaryPath: missing, ripgrepFallback: false },
			),
		).rejects.toMatchObject({
				code: 'SEARCH_BACKEND_MISSING',
				attemptedPaths: [missing],
				selection: { backend: 'branchcut-cli' },
			});
	});

	it('falls back to ripgrep when Branchcut is unavailable', async () => {
		const cwd = await temporaryDirectory();
		const missing = join(cwd, 'missing-branchcut');
		const ripgrep = fakeSpawn({ records: ['src/b.ts', 'src/a.ts'] });
		const result = await discoverFiles(
			{ cwd, pattern: '*.ts', maxResults: 1 },
			{
				preferNative: false,
				binaryPath: missing,
				ripgrepPath: 'rg-fixture',
				ripgrepSpawnProcess: ripgrep.spawnProcess,
			},
		);

		expect(ripgrep.calls).toEqual([
			{
				command: 'rg-fixture',
				args: ['--no-config', '--files', '--hidden', '--glob=!.git/*', '--glob=*.ts', cwd],
				options: { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
			},
		]);
		expect(result.files).toEqual([resolve(cwd, 'src/a.ts')]);
		expect(result.total).toBe(2);
		expect(result.truncated).toBe(true);
		expect(result.selection).toMatchObject({
			backend: 'ripgrep',
			binaryPath: 'rg-fixture',
			fallbackFrom: 'branchcut-cli',
		});
		expect(result.selection.fallbackReason).toContain('SEARCH_BACKEND_MISSING');
	});

	it('reports both backends when Branchcut and ripgrep are unavailable', async () => {
		const cwd = await temporaryDirectory();
		const missing = join(cwd, 'missing-branchcut');
		const ripgrep = fakeSpawn({
			error: Object.assign(new Error('spawn rg-fixture ENOENT'), { code: 'ENOENT' }),
		});
		await expect(
			discoverFiles(
				{ cwd, pattern: '*.ts' },
				{
					preferNative: false,
					binaryPath: missing,
					ripgrepPath: 'rg-fixture',
					ripgrepSpawnProcess: ripgrep.spawnProcess,
				},
			),
		).rejects.toMatchObject({
			code: 'SEARCH_BACKEND_MISSING',
			message: expect.stringContaining('Ripgrep fallback'),
		});
	});

	it('falls back after a native traversal error before any result is emitted', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({ records: [{ path: 'fallback.ts' }] });
		const result = await discoverFiles(
			{ cwd, pattern: '*.ts' },
			{
				binaryPath,
				nativeLoader: () => {
					const original = nativeQuery(['native.ts'], 0);
					return original.module;
				},
				spawnProcess: fake.spawnProcess,
			},
		);

		expect(result.files).toEqual([resolve(cwd, 'fallback.ts')]);
		expect(result.selection.fallbackReason).toContain('native-failed');
	});

	it('searches content through the JSONL CLI fallback and preserves match ordering', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({
			records: [
				{
					path: 'b.ts',
					schema_version: 1,
					kind: 'match',
					line: 3,
					column: 2,
					byte_offset: 12,
					text_start: 0,
					text: 'const TODO = 2',
					spans: [{ start: 6, end: 10, pattern: 0 }],
				},
				{
					path: 'a.ts',
					schema_version: 1,
					kind: 'context',
					line: 1,
					column: 1,
					byte_offset: 0,
					text_start: 0,
					text: 'before',
					spans: [],
				},
				{
					path: 'a.ts',
					schema_version: 1,
					kind: 'match',
					line: 2,
					column: 7,
					byte_offset: 8,
					text_start: 0,
					text: '// TODO here',
					spans: [{ start: 3, end: 7, pattern: 0 }],
				},
			],
		});

		const result = await searchContent(
			{ cwd, pattern: 'TODO', include: '*.ts', maxResults: 10 },
			{ binaryPath, spawnProcess: fake.spawnProcess },
		);

		expect(fake.calls[0]?.args).toEqual([
			'grep',
			'--json',
			'-E',
			'--hidden',
			'--ignore',
			'--exclude',
			'**/.git/**',
			'--glob',
			'**/*.ts',
			'--limit',
			'10',
			'--cwd',
			cwd,
			'-e',
			'TODO',
		]);
		expect(result.matches).toEqual([
			{ path: resolve(cwd, 'a.ts'), line: 1, column: 1, text: 'before', kind: 'context', spans: [] },
			{
				path: resolve(cwd, 'a.ts'),
				line: 2,
				column: 7,
				text: '// TODO here',
				kind: 'match',
				spans: [{ start: 3, end: 7, pattern: 0 }],
			},
			{
				path: resolve(cwd, 'b.ts'),
				line: 3,
				column: 2,
				text: 'const TODO = 2',
				kind: 'match',
				spans: [{ start: 6, end: 10, pattern: 0 }],
			},
		]);
		expect(result.total).toBe(2);
		expect(result.selection).toMatchObject({
			backend: 'branchcut-cli',
			fallbackFrom: 'branchcut-native',
			binaryPath,
		});
		expect(result.selection.fallbackReason).toContain('native-unsupported');
	});

	it('falls back to ripgrep for content search when the Branchcut CLI fails', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const failed = fakeSpawn({ code: 2, stderr: 'cannot open root' });
		const ripgrep = fakeSpawn({
			records: ['b.ts:3:const TODO = 2', 'a.ts:2:// TODO here', 'a.ts:40:// another'],
		});
		const result = await searchContent(
			{ cwd, pattern: 'TODO', include: '*.ts', maxResults: 10 },
			{
				binaryPath,
				spawnProcess: failed.spawnProcess,
				ripgrepPath: 'rg-fixture',
				ripgrepSpawnProcess: ripgrep.spawnProcess,
			},
		);

		expect(ripgrep.calls[0]?.args).toEqual([
			'-n',
			'--no-heading',
			'--hidden',
			'--no-config',
			'--glob=!.git/*',
			'--max-count=10',
			'--glob=*.ts',
			'--',
			'TODO',
			cwd,
		]);
		expect(result.matches).toEqual([
			{ path: resolve(cwd, 'a.ts'), line: 2, column: 1, text: '// TODO here', kind: 'match' },
			{ path: resolve(cwd, 'a.ts'), line: 40, column: 1, text: '// another', kind: 'match' },
			{ path: resolve(cwd, 'b.ts'), line: 3, column: 1, text: 'const TODO = 2', kind: 'match' },
		]);
		expect(result.total).toBe(3);
		expect(result.truncated).toBe(false);
		expect(result.selection).toMatchObject({
			backend: 'ripgrep',
			fallbackFrom: 'branchcut-cli',
			binaryPath: 'rg-fixture',
		});
	});

	it('falls back to ripgrep after malformed Branchcut JSONL', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const malformed = fakeSpawn({ records: ['not json'] });
		const ripgrep = fakeSpawn({ records: ['fallback.ts'] });
		const result = await discoverFiles(
			{ cwd, pattern: '*.ts' },
			{
				preferNative: false,
				binaryPath,
				spawnProcess: malformed.spawnProcess,
				ripgrepPath: 'rg-fixture',
				ripgrepSpawnProcess: ripgrep.spawnProcess,
			},
		);
		expect(result.files).toEqual([resolve(cwd, 'fallback.ts')]);
		expect(result.selection).toMatchObject({ backend: 'ripgrep', fallbackFrom: 'branchcut-cli' });
		expect(result.selection.fallbackReason).toContain('SEARCH_PROTOCOL_ERROR');
	});

	it('preserves context lines through the ripgrep fallback', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const failed = fakeSpawn({ code: 2, stderr: 'cannot open root' });
		const ripgrep = fakeSpawn({
			records: ['a.ts-1-before', 'a.ts:2:TODO match', 'a.ts-3-after'],
		});
		const result = await searchContent(
			{ cwd, pattern: 'TODO', context: 1 },
			{
				binaryPath,
				spawnProcess: failed.spawnProcess,
				ripgrepPath: 'rg-fixture',
				ripgrepSpawnProcess: ripgrep.spawnProcess,
			},
		);

		expect(ripgrep.calls[0]?.args).toContain('-C');
		expect(ripgrep.calls[0]?.args).toContain('1');
		expect(result.matches).toEqual([
			{ path: resolve(cwd, 'a.ts'), line: 1, column: 1, text: 'before', kind: 'context' },
			{ path: resolve(cwd, 'a.ts'), line: 2, column: 1, text: 'TODO match', kind: 'match' },
			{ path: resolve(cwd, 'a.ts'), line: 3, column: 1, text: 'after', kind: 'context' },
		]);
		expect(result.total).toBe(1);
		expect(result.truncated).toBe(false);
	});

	it('translates include exclusions and accepts no-match exit code one', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({ code: 1 });
		const result = await searchContent(
			{ cwd, pattern: 'missing', include: '!*.md', maxResults: 5 },
			{ binaryPath, spawnProcess: fake.spawnProcess },
		);

		expect(fake.calls[0]?.args).toEqual([
			'grep',
			'--json',
			'-E',
			'--hidden',
			'--ignore',
			'--exclude',
			'**/.git/**',
			'--exclude',
			'**/*.md',
			'--limit',
			'5',
			'--cwd',
			cwd,
			'-e',
			'missing',
		]);
		expect(result.matches).toEqual([]);
		expect(result.total).toBe(0);
	});

	it('rejects malformed JSONL and protocol-invalid records', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const malformed = fakeSpawn({ records: ['not json'] });
		await expect(
			discoverFiles(
				{ cwd, pattern: '*.ts' },
				{ binaryPath, spawnProcess: malformed.spawnProcess, ripgrepFallback: false },
			),
		).rejects.toMatchObject({ code: 'SEARCH_PROTOCOL_ERROR' });

		const missingFields = fakeSpawn({ records: [{ kind: 'match', path: 'a.ts' }] });
		await expect(
			searchContent(
				{ cwd, pattern: 'x' },
				{ binaryPath, spawnProcess: missingFields.spawnProcess, ripgrepFallback: false },
			),
		).rejects.toMatchObject({ code: 'SEARCH_PROTOCOL_ERROR' });
	});

	it('surfaces CLI error records and non-success exit codes as traversal errors', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const recorded = fakeSpawn({
			records: [{ schema_version: 1, kind: 'error', error: 'permission denied', error_kind: 'PermissionDenied' }],
		});
		await expect(
			discoverFiles(
				{ cwd, pattern: '*.ts' },
				{ binaryPath, spawnProcess: recorded.spawnProcess, ripgrepFallback: false },
			),
		).rejects.toMatchObject({
			code: 'SEARCH_TRAVERSAL_ERROR',
			message: 'permission denied',
		});

		const failed = fakeSpawn({ code: 2, stderr: 'cannot open root' });
		await expect(
			searchContent(
				{ cwd, pattern: 'x' },
				{ binaryPath, spawnProcess: failed.spawnProcess, ripgrepFallback: false },
			),
		).rejects.toMatchObject({
			code: 'SEARCH_TRAVERSAL_ERROR',
			message: 'cannot open root',
		});
	});

	it('kills the child process and rejects when the signal is aborted', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({ hang: true });
		const controller = new AbortController();
		const pending = searchContent(
			{ cwd, pattern: 'TODO', signal: controller.signal },
			{ binaryPath, spawnProcess: fake.spawnProcess },
		);
		controller.abort();

		await expect(pending).rejects.toMatchObject({ code: 'SEARCH_CANCELLED' });
		expect(fake.wasKilled()).toBe(true);
	});

	it('rejects null bytes before starting a process', async () => {
		const cwd = await temporaryDirectory();
		await expect(
			searchContent({ cwd, pattern: 'bad\0pattern' }, { preferNative: false }),
		).rejects.toMatchObject({ code: 'SEARCH_INVALID_REQUEST' });
		await expect(
			discoverFiles({ cwd, pattern: '*.ts', path: 'bad\0path' }, { preferNative: false }),
		).rejects.toMatchObject({ code: 'SEARCH_INVALID_REQUEST' });
	});

	it('honors the binary path environment override', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({ records: [{ path: 'env.ts' }] });
		const result = await discoverFiles(
			{ cwd, pattern: '*.ts' },
			{
				preferNative: false,
				env: { [BRANCHCUT_PATH_ENV]: binaryPath },
				spawnProcess: fake.spawnProcess,
			},
		);
		expect(result.files).toEqual([resolve(cwd, 'env.ts')]);
		expect(fake.calls[0]?.command).toBe(binaryPath);
	});

	it('exposes stable backend details for tool results', () => {
		expect(selectionDetails({
			backend: 'branchcut-cli',
			reason: 'fallback',
			binaryPath: '/bin/branchcut',
			fallbackFrom: 'branchcut-native',
			fallbackReason: 'native-unsupported',
		})).toEqual({
			backend: 'branchcut-cli',
			backendReason: 'fallback',
			binaryPath: '/bin/branchcut',
			fallbackFrom: 'branchcut-native',
			fallbackReason: 'native-unsupported',
		});
	});
});

describe('glob and grep tools', () => {
	it('formats glob output and returns structured backend details', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({
			records: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
		});
		const tool = createGlobTool(cwd, {
			binaryPath,
			preferNative: false,
			spawnProcess: fake.spawnProcess,
		});
		const result = await tool.execute({ pattern: '*.ts', maxResults: 1 }, { toolCallId: 'glob' });

		expect(result.isError).toBeUndefined();
		expect(text(result)).toBe(`${resolve(cwd, 'src/a.ts')}\n... (2 results, truncated at 1)`);
		expect(result.details).toMatchObject({
			backend: 'branchcut-cli',
			truncated: true,
			total: 2,
		});
	});

	it('formats grep output, no-match text and cancellation details', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const matchFake = fakeSpawn({
			records: [
				{ path: 'a.ts', kind: 'match', line: 2, column: 3, text: 'const TODO = 1' },
			],
		});
		const tool = createGrepTool(cwd, {
			binaryPath,
			spawnProcess: matchFake.spawnProcess,
		});
		const result = await tool.execute({ pattern: 'TODO' }, { toolCallId: 'grep' });
		expect(result.isError).toBeUndefined();
		expect(text(result)).toBe(`${resolve(cwd, 'a.ts')}:2:const TODO = 1`);
		expect(result.details).toMatchObject({
			backend: 'branchcut-cli',
			fallbackFrom: 'branchcut-native',
		});

		const emptyTool = createGrepTool(cwd, {
			binaryPath,
			spawnProcess: fakeSpawn({ code: 1 }).spawnProcess,
		});
		const empty = await emptyTool.execute({ pattern: 'missing' }, { toolCallId: 'empty' });
		expect(text(empty)).toBe('No matches found.');

		const controller = new AbortController();
		controller.abort();
		const cancelled = await tool.execute(
			{ pattern: 'TODO' },
			{ toolCallId: 'cancel', signal: controller.signal },
		);
		expect(cancelled.isError).toBe(true);
		expect(text(cancelled)).toBe('Search cancelled.');
		expect(cancelled.details).toMatchObject({ error: 'SEARCH_CANCELLED' });
	});

	it('returns actionable missing-backend errors for both tools', async () => {
		const cwd = await temporaryDirectory();
		const missing = join(cwd, 'missing-branchcut');
		const options: SearchServiceOptions = { preferNative: false, binaryPath: missing, ripgrepFallback: false };
		for (const tool of [createGlobTool(cwd, options), createGrepTool(cwd, options)]) {
			const result = await tool.execute(
				tool.name === 'glob' ? { pattern: '*.ts' } : { pattern: 'TODO' },
				{ toolCallId: tool.name },
			);
			expect(result.isError).toBe(true);
			expect(text(result)).toContain('Search backend unavailable:');
			expect(result.details).toMatchObject({
				error: 'SEARCH_BACKEND_MISSING',
				attemptedPaths: [missing],
			});
		}
	});

	it('lets both tools complete through ripgrep when Branchcut is unavailable', async () => {
		const cwd = await temporaryDirectory();
		const missing = join(cwd, 'missing-branchcut');
		const globRipgrep = fakeSpawn({ records: ['src/a.ts'] });
		const glob = await createGlobTool(cwd, {
			preferNative: false,
			binaryPath: missing,
			ripgrepPath: 'rg-fixture',
			ripgrepSpawnProcess: globRipgrep.spawnProcess,
		}).execute({ pattern: '*.ts' }, { toolCallId: 'glob' });
		expect(glob.isError).toBeUndefined();
		expect(text(glob)).toBe(resolve(cwd, 'src/a.ts'));
		expect(glob.details).toMatchObject({ backend: 'ripgrep' });

		const grepRipgrep = fakeSpawn({ records: ['src/a.ts:4:const TODO = 1'] });
		const grep = await createGrepTool(cwd, {
			preferNative: false,
			binaryPath: missing,
			ripgrepPath: 'rg-fixture',
			ripgrepSpawnProcess: grepRipgrep.spawnProcess,
		}).execute({ pattern: 'TODO' }, { toolCallId: 'grep' });
		expect(grep.isError).toBeUndefined();
		expect(text(grep)).toBe(`${resolve(cwd, 'src/a.ts')}:4:const TODO = 1`);
		expect(grep.details).toMatchObject({ backend: 'ripgrep' });
	});

	it('spills oversized grep output to an artifact instead of returning it inline', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const fake = fakeSpawn({
			records: [{
				path: 'large.txt',
				kind: 'match',
				line: 1,
				column: 1,
				text: 'x'.repeat(120_000),
			}],
		});
		const result = await createGrepTool(cwd, {
			binaryPath,
			spawnProcess: fake.spawnProcess,
		}).execute({ pattern: 'x' }, { toolCallId: 'grep-large' });

		expect(result.isError).toBeUndefined();
		expect(text(result)).toContain('artifact://');
		expect(Buffer.byteLength(text(result), 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_TRUNCATE_BYTES);
		expect(result.details).toMatchObject({ outputGuard: { truncated: true } });
	});

	it('spills oversized glob output to an artifact instead of returning it inline', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const records = Array.from({ length: 200 }, (_, index) => ({
			path: `${'d'.repeat(300)}-${index}.ts`,
		}));
		const fake = fakeSpawn({ records });
		const result = await createGlobTool(cwd, {
			binaryPath,
			preferNative: false,
			spawnProcess: fake.spawnProcess,
		}).execute({ pattern: '*.ts', maxResults: 200 }, { toolCallId: 'glob-large' });

		expect(result.isError).toBeUndefined();
		expect(text(result)).toContain('artifact://');
		expect(Buffer.byteLength(text(result), 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_TRUNCATE_BYTES);
		expect(result.details).toMatchObject({ outputGuard: { truncated: true } });
	});

	it('clamps extreme result limits to bounded ceilings', async () => {
		const cwd = await temporaryDirectory();
		const binaryPath = await temporaryExecutable(cwd);
		const grepFake = fakeSpawn({ code: 1 });
		await createGrepTool(cwd, {
			binaryPath,
			spawnProcess: grepFake.spawnProcess,
		}).execute({ pattern: 'missing', maxResults: 99_999 }, { toolCallId: 'grep-clamp' });
		expect(grepFake.calls[0]?.args).toContain('2000');

		const globFake = fakeSpawn({
			records: Array.from({ length: 201 }, (_, index) => ({ path: `file-${index}.ts` })),
		});
		const glob = await createGlobTool(cwd, {
			binaryPath,
			preferNative: false,
			spawnProcess: globFake.spawnProcess,
		}).execute({ pattern: '*.ts', maxResults: 99_999 }, { toolCallId: 'glob-clamp' });
		expect(text(glob)).toContain('truncated at 200');
		expect(text(glob)).toContain('limit capped at 200');
	});
});
