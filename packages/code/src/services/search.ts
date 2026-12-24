import { spawn } from 'child_process';
import { accessSync, constants, existsSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { StringDecoder } from 'string_decoder';
import { fileURLToPath, pathToFileURL } from 'url';
import {
	RipgrepCancelledError,
	RipgrepNotFoundError,
	defaultRipgrepCommand,
	runRipgrep,
} from './ripgrep.js';

export const BRANCHCUT_PATH_ENV = 'SPECTRA_BRANCHCUT_PATH';
export const BRANCHCUT_NODE_PATH_ENV = 'SPECTRA_BRANCHCUT_NODE_PATH';

const GIT_EXCLUDE_GLOB = '**/.git/**';
const GIT_EXCLUDE_PATTERNS = [GIT_EXCLUDE_GLOB];
const MAX_STDERR_CHARS = 64_000;

export type SearchBackend = 'branchcut-native' | 'branchcut-cli' | 'ripgrep';

export type SearchErrorCode =
	| 'SEARCH_BACKEND_MISSING'
	| 'SEARCH_TRAVERSAL_ERROR'
	| 'SEARCH_PROTOCOL_ERROR'
	| 'SEARCH_NATIVE_ERROR'
	| 'SEARCH_CANCELLED'
	| 'SEARCH_INVALID_REQUEST';

export interface BackendSelection {
	backend: SearchBackend;
	reason: string;
	binaryPath?: string;
	nativeModule?: string;
	fallbackFrom?: SearchBackend;
	fallbackReason?: string;
}

export interface SearchServiceOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	arch?: string;
	/** Explicit CLI binary path. Takes precedence over SPECTRA_BRANCHCUT_PATH. */
	binaryPath?: string;
	/** Additional package roots searched for binaries and bundled native bindings. */
	packageRoots?: string[];
	/** Inject a native module loader in tests. */
	nativeLoader?: () => Promise<unknown> | unknown;
	/** Inject a child_process.spawn implementation in tests. */
	spawnProcess?: typeof spawn;
	/** Set false to use the Branchcut CLI even when @branchcut/node is available. */
	preferNative?: boolean;
	/** Explicit ripgrep executable path. Defaults to rg / rg.exe on PATH. */
	ripgrepPath?: string;
	/** Inject a ripgrep child_process.spawn implementation in tests. */
	ripgrepSpawnProcess?: typeof spawn;
	/** Set false to disable the ripgrep fallback after Branchcut failures. */
	ripgrepFallback?: boolean;
}

export interface FileDiscoveryRequest {
	cwd: string;
	pattern: string;
	path?: string;
	maxResults?: number;
	signal?: AbortSignal;
}

export interface FileDiscoveryResult {
	/** Absolute paths, sorted, capped to maxResults when provided. */
	files: string[];
	/** Total matches discovered before applying maxResults. */
	total: number;
	truncated: boolean;
	selection: BackendSelection;
}

export interface ContentSearchRequest {
	cwd: string;
	pattern: string;
	include?: string;
	path?: string;
	maxResults?: number;
	context?: number;
	signal?: AbortSignal;
}

export interface ContentMatch {
	/** Absolute path. */
	path: string;
	line: number;
	column: number;
	text: string;
	kind: 'match' | 'context';
	spans?: Array<{ start: number; end: number; pattern?: number }>;
}

export interface ContentSearchResult {
	matches: ContentMatch[];
	/** Number of matching lines (context lines excluded). */
	total: number;
	truncated: boolean;
	selection: BackendSelection;
}

export class SearchError extends Error {
	readonly code: SearchErrorCode;
	readonly backend?: SearchBackend;
	readonly selection?: BackendSelection;
	readonly attemptedPaths?: string[];
	readonly cause?: unknown;

	constructor(
		code: SearchErrorCode,
		message: string,
		options: {
			backend?: SearchBackend;
			selection?: BackendSelection;
			attemptedPaths?: string[];
			cause?: unknown;
		} = {},
	) {
		super(message);
		this.name = 'SearchError';
		this.code = code;
		this.backend = options.backend ?? options.selection?.backend;
		this.selection = options.selection;
		this.attemptedPaths = options.attemptedPaths;
		this.cause = options.cause;
	}
}

export function selectionDetails(selection: BackendSelection): Record<string, unknown> {
	const details: Record<string, unknown> = {
		backend: selection.backend,
		backendReason: selection.reason,
	};
	if (selection.binaryPath) details.binaryPath = selection.binaryPath;
	if (selection.nativeModule) details.nativeModule = selection.nativeModule;
	if (selection.fallbackFrom) details.fallbackFrom = selection.fallbackFrom;
	if (selection.fallbackReason) details.fallbackReason = selection.fallbackReason;
	return details;
}

/**
 * Branchcut treats globs without a slash separator as root-level matches, while
 * the previous ripgrep-backed tools matched them at any depth. Prefixing with
 * "**\/" keeps existing patterns such as "*.ts" and "*.{ts,js}" recursive.
 */
export function normalizeSearchGlob(pattern: string): string {
	if (!pattern) return pattern;
	if (!pattern.includes('/') && !pattern.includes('\\')) return `**/${pattern}`;
	return pattern;
}

type NativeQueryConstructor = new (options: {
	globs: string[];
	exclude: string[];
	hidden: boolean;
	ignore: boolean;
}) => {
	search(cwd: string, options?: { signal?: AbortSignal; threads?: number }): AsyncIterable<unknown>;
};

interface NativeQueryModule {
	Query?: unknown;
	default?: { Query?: unknown };
}

interface NativeResolution {
	ok: boolean;
	ctor?: NativeQueryConstructor;
	moduleId?: string;
	reason: string;
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === 'object' && error !== null && 'message' in error) {
		const message = (error as { message?: unknown }).message;
		if (typeof message === 'string') return message;
	}
	return String(error);
}

function conciseMessage(error: unknown, max = 300): string {
	const compact = errorMessage(error).replace(/\s+/g, ' ').trim();
	return compact.length > max ? `${compact.slice(0, max)}...` : compact;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
	try {
		const info = statSync(filePath);
		if (!info.isFile()) return false;
		if (platform !== 'win32') accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function platformFolderName(platform: NodeJS.Platform, arch: string): string {
	const os = platform === 'win32' ? 'windows' : platform;
	return `${os}-${arch}`;
}

function branchcutExecutableName(platform: NodeJS.Platform): string {
	return platform === 'win32' ? 'branchcut.exe' : 'branchcut';
}

function packageSearchRoots(options: SearchServiceOptions = {}): string[] {
	const roots: string[] = [];
	const add = (directory: string | undefined) => {
		if (!directory) return;
		const resolved = resolve(directory);
		if (!roots.includes(resolved)) roots.push(resolved);
	};
	for (const root of options.packageRoots ?? []) add(root);
	try {
		add(dirname(process.execPath));
	} catch {
		// process.execPath is not available in every runtime.
	}
	try {
		let directory = dirname(fileURLToPath(import.meta.url));
		for (let depth = 0; depth < 8; depth++) {
			add(directory);
			const parent = dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	} catch {
		// import.meta.url is unavailable in non-module runtimes.
	}
	return roots;
}

interface BranchcutBinaryResolution {
	path?: string;
	attemptedPaths: string[];
	platformTag: string;
	exeName: string;
	overrideUsed?: string;
}

function resolveBranchcutBinary(options: SearchServiceOptions = {}): BranchcutBinaryResolution {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const platformTag = platformFolderName(platform, arch);
	const exeName = branchcutExecutableName(platform);
	const candidates: string[] = [];
	const addCandidate = (candidate: string) => {
		const resolved = resolve(candidate);
		if (!candidates.includes(resolved)) candidates.push(resolved);
	};

	const override = options.binaryPath ?? env[BRANCHCUT_PATH_ENV];
	if (override !== undefined && override !== '') {
		const resolvedOverride = resolve(override);
		return {
			path: isExecutableFile(resolvedOverride, platform) ? resolvedOverride : undefined,
			attemptedPaths: [resolvedOverride],
			platformTag,
			exeName,
			overrideUsed: override,
		};
	}

	try {
		const execDir = dirname(process.execPath);
		addCandidate(join(execDir, exeName));
		addCandidate(join(execDir, 'assets', exeName));
		addCandidate(join(execDir, 'binaries', platformTag, exeName));
		addCandidate(join(execDir, 'binaries', platformTag, 'assets', exeName));
	} catch {
		// process.execPath is not available in every runtime.
	}
	for (const root of packageSearchRoots(options)) {
		addCandidate(join(root, 'binaries', platformTag, exeName));
		addCandidate(join(root, 'binaries', platformTag, 'assets', exeName));
	}

	for (const candidate of candidates) {
		if (isExecutableFile(candidate, platform)) {
			return { path: candidate, attemptedPaths: candidates, platformTag, exeName };
		}
	}
	return { attemptedPaths: candidates, platformTag, exeName };
}

function nativeModuleCandidates(options: SearchServiceOptions = {}): string[] {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const platformTag = platformFolderName(platform, arch);
	const entries: string[] = [];
	const addDirectory = (directory: string) => {
		for (const entry of ['index.mjs', 'index.cjs']) {
			const candidate = resolve(join(directory, entry));
			if (!entries.includes(candidate)) entries.push(candidate);
		}
	};
	try {
		const execDir = dirname(process.execPath);
		addDirectory(join(execDir, 'branchcut-node'));
		addDirectory(join(execDir, 'assets', 'branchcut-node'));
		addDirectory(join(execDir, 'binaries', platformTag, 'branchcut-node'));
		addDirectory(join(execDir, 'binaries', platformTag, 'assets', 'branchcut-node'));
	} catch {
		// process.execPath is not available in every runtime.
	}
	for (const root of packageSearchRoots(options)) {
		addDirectory(join(root, 'binaries', platformTag, 'branchcut-node'));
		addDirectory(join(root, 'binaries', platformTag, 'assets', 'branchcut-node'));
	}
	return entries;
}

function resolveNativeEntry(input: string): string | undefined {
	const resolved = resolve(input);
	try {
		const info = statSync(resolved);
		if (info.isFile()) return resolved;
		if (info.isDirectory()) {
			for (const entry of ['index.mjs', 'index.cjs', 'index.js', 'dist/index.mjs', 'dist/index.cjs']) {
				const candidate = join(resolved, entry);
				if (existsSync(candidate)) return candidate;
			}
		}
	} catch {
		// Missing path.
	}
	return undefined;
}

function extractQueryConstructor(module: unknown): NativeQueryConstructor | undefined {
	const record = module as NativeQueryModule | null | undefined;
	const candidate = record?.Query ?? record?.default?.Query;
	if (typeof candidate !== 'function') return undefined;
	if (typeof (candidate as { prototype?: { search?: unknown } }).prototype?.search !== 'function') return undefined;
	return candidate as NativeQueryConstructor;
}

interface NativeImportOutcome {
	ok: boolean;
	ctor?: NativeQueryConstructor;
	reason?: string;
	unsupported?: boolean;
}

async function importNativeModule(specifier: string): Promise<NativeImportOutcome> {
	try {
		const module: unknown = await import(/* @vite-ignore */ specifier);
		const ctor = extractQueryConstructor(module);
		if (!ctor) return { ok: false, unsupported: true, reason: 'module does not export Query with search()' };
		return { ok: true, ctor };
	} catch (error) {
		return { ok: false, reason: conciseMessage(error) };
	}
}

async function resolveNativeQuery(options: SearchServiceOptions = {}): Promise<NativeResolution> {
	if (options.nativeLoader) {
		try {
			const module = await options.nativeLoader();
			const ctor = extractQueryConstructor(module);
			if (!ctor) {
				return {
					ok: false,
					reason: 'native-unsupported: injected nativeLoader did not expose Query with search()',
				};
			}
			return { ok: true, ctor, moduleId: 'injected-native-loader', reason: 'loaded from injected nativeLoader' };
		} catch (error) {
			return { ok: false, reason: `native-unavailable: nativeLoader failed (${conciseMessage(error)})` };
		}
	}

	const env = options.env ?? process.env;
	const failures: string[] = [];
	let unsupported = false;

	const overrideInput = env[BRANCHCUT_NODE_PATH_ENV];
	if (overrideInput) {
		const entry = resolveNativeEntry(overrideInput);
		if (!entry) {
			failures.push(`native-unavailable: ${BRANCHCUT_NODE_PATH_ENV}=${overrideInput} was not found`);
		} else {
			const loaded = await importNativeModule(pathToFileURL(entry).href);
			if (loaded.ok && loaded.ctor) {
				return { ok: true, ctor: loaded.ctor, moduleId: entry, reason: `loaded from ${entry}` };
			}
			if (loaded.unsupported) unsupported = true;
			failures.push(
				`${loaded.unsupported ? 'native-unsupported' : 'native-unavailable'}: ${entry}: ${loaded.reason ?? 'load failed'}`,
			);
		}
	}

	const bare = await importNativeModule('@branchcut/node');
	if (bare.ok && bare.ctor) {
		return { ok: true, ctor: bare.ctor, moduleId: '@branchcut/node', reason: 'loaded from @branchcut/node' };
	}
	if (bare.unsupported) unsupported = true;
	failures.push(
		`${bare.unsupported ? 'native-unsupported' : 'native-unavailable'}: @branchcut/node: ${bare.reason ?? 'load failed'}`,
	);

	for (const candidate of nativeModuleCandidates(options)) {
		if (!existsSync(candidate)) continue;
		const loaded = await importNativeModule(pathToFileURL(candidate).href);
		if (loaded.ok && loaded.ctor) {
			return { ok: true, ctor: loaded.ctor, moduleId: candidate, reason: `loaded from ${candidate}` };
		}
		if (loaded.unsupported) unsupported = true;
		failures.push(
			`${loaded.unsupported ? 'native-unsupported' : 'native-unavailable'}: ${candidate}: ${loaded.reason ?? 'load failed'}`,
		);
	}

	if (failures.length === 0) {
		return {
			ok: false,
			reason: `${unsupported ? 'native-unsupported' : 'native-unavailable'}: @branchcut/node is not installed`,
		};
	}
	return { ok: false, reason: failures[0] };
}

function cancelledError(selection?: BackendSelection): SearchError {
	return new SearchError('SEARCH_CANCELLED', 'Search cancelled.', {
		backend: selection?.backend,
		selection,
	});
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw cancelledError();
}

function isAbortLikeError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

function assertNoNullBytes(label: string, value: string | undefined): void {
	if (value !== undefined && value.includes('\0')) {
		throw new SearchError('SEARCH_INVALID_REQUEST', `${label} contains a null byte.`);
	}
}

function resolveSearchDir(cwd: string, path?: string): string {
	assertNoNullBytes('Search path', path);
	const base = resolve(cwd);
	return path ? resolve(base, path) : base;
}

function normalizeLimit(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.max(1, Math.floor(value));
}

function normalizeContext(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
	return Math.max(0, Math.floor(value));
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function nativePathToString(value: unknown, platform: NodeJS.Platform): string | undefined {
	if (typeof value === 'string') return value;
	if (Buffer.isBuffer(value)) {
		return platform === 'win32' ? value.toString('utf16le') : value.toString('utf8');
	}
	return undefined;
}

function splitGlobFilter(value?: string): { include?: string; exclude?: string } {
	if (!value) return {};
	if (value.startsWith('!')) {
		const rest = value.slice(1);
		if (!rest) return {};
		return { exclude: normalizeSearchGlob(rest) };
	}
	return { include: normalizeSearchGlob(value) };
}

function finalizeFiles(files: string[], limit: number | undefined, selection: BackendSelection): FileDiscoveryResult {
	const sorted = [...files].sort(compareStrings);
	const total = sorted.length;
	const truncated = limit !== undefined && total > limit;
	return {
		files: truncated && limit !== undefined ? sorted.slice(0, limit) : sorted,
		total,
		truncated,
		selection,
	};
}

function nativeFailureSelection(preferNative: boolean, nativeReason: string | undefined): BackendSelection {
	if (!preferNative) {
		return { backend: 'branchcut-cli', reason: 'Branchcut CLI selected because the native backend was disabled by the caller' };
	}
	const fallbackReason = nativeReason ?? 'native-unavailable: @branchcut/node is not installed';
	return {
		backend: 'branchcut-cli',
		reason: `Branchcut CLI selected explicitly as fallback (${fallbackReason})`,
		fallbackFrom: 'branchcut-native',
		fallbackReason,
	};
}

function nativeSuccessSelection(moduleId: string | undefined, reason: string | undefined): BackendSelection {
	return {
		backend: 'branchcut-native',
		reason: `Branchcut native Query selected: ${reason ?? 'native binding available'}`,
		...(moduleId ? { nativeModule: moduleId } : {}),
	};
}

function canFallbackToRipgrep(error: unknown): boolean {
	if (!(error instanceof SearchError)) return true;
	return error.code !== 'SEARCH_CANCELLED' && error.code !== 'SEARCH_INVALID_REQUEST';
}

function resolveRipgrepCommand(options: SearchServiceOptions): string {
	const env = options.env ?? process.env;
	return options.ripgrepPath ?? env.SPECTRA_RIPGREP_PATH ?? defaultRipgrepCommand(options.platform ?? process.platform);
}

function branchcutFailureMessage(error: unknown): string {
	if (error instanceof SearchError) return `${error.code}: ${error.message}`;
	return conciseMessage(error);
}

function ripgrepSelection(command: string, branchcutError: unknown): BackendSelection {
	const fallbackFrom = branchcutError instanceof SearchError
		? branchcutError.backend
		: undefined;
	const fallbackReason = branchcutFailureMessage(branchcutError);
	return {
		backend: 'ripgrep',
		reason: `Ripgrep fallback selected after Branchcut failure (${fallbackReason})`,
		binaryPath: command,
		fallbackFrom: fallbackFrom ?? 'branchcut-cli',
		fallbackReason,
	};
}

function ripgrepFallbackError(
	error: unknown,
	command: string,
	selection: BackendSelection,
	branchcutError: unknown,
	signal?: AbortSignal,
): SearchError {
	if (signal?.aborted || error instanceof RipgrepCancelledError) return cancelledError(selection);
	const branchcutReason = branchcutFailureMessage(branchcutError);
	if (error instanceof RipgrepNotFoundError) {
		const attemptedPaths = [
			...(branchcutError instanceof SearchError ? branchcutError.attemptedPaths ?? [] : []),
			command,
		];
		return new SearchError(
			'SEARCH_BACKEND_MISSING',
			`Branchcut failed (${branchcutReason}). Ripgrep fallback "${command}" is unavailable. Install ripgrep or configure a working Branchcut backend.`,
			{ backend: 'ripgrep', selection, attemptedPaths, cause: error },
		);
	}
	if (error instanceof SearchError) return error;
	return new SearchError(
		'SEARCH_TRAVERSAL_ERROR',
		`Ripgrep fallback failed (${conciseMessage(error)}) after Branchcut failure (${branchcutReason}).`,
		{ backend: 'ripgrep', selection, cause: error },
	);
}

async function discoverFilesWithRipgrep(
	request: FileDiscoveryRequest,
	options: SearchServiceOptions,
	branchcutError: unknown,
): Promise<FileDiscoveryResult> {
	const searchDir = resolveSearchDir(request.cwd, request.path);
	const limit = normalizeLimit(request.maxResults);
	const command = resolveRipgrepCommand(options);
	const selection = ripgrepSelection(command, branchcutError);
	const args = [
		'--no-config',
		'--files',
		'--hidden',
		'--glob=!.git/*',
		`--glob=${request.pattern}`,
		searchDir,
	];
	try {
		const result = await runRipgrep(args, {
			command,
			signal: request.signal,
			spawnProcess: options.ripgrepSpawnProcess,
		});
		if (result.code > 1) {
			throw new SearchError(
				'SEARCH_TRAVERSAL_ERROR',
				`ripgrep exited with code ${result.code}${result.stderr ? `: ${result.stderr}` : ''}`,
				{ backend: 'ripgrep', selection },
			);
		}
		const files = result.stdout
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(Boolean)
			.map(file => resolve(searchDir, file));
		return finalizeFiles(files, limit, selection);
	} catch (error) {
		throw ripgrepFallbackError(error, command, selection, branchcutError, request.signal);
	}
}

async function searchContentWithRipgrep(
	request: ContentSearchRequest,
	options: SearchServiceOptions,
	branchcutError: unknown,
): Promise<ContentSearchResult> {
	const searchDir = resolveSearchDir(request.cwd, request.path);
	const limit = normalizeLimit(request.maxResults);
	const context = normalizeContext(request.context);
	const command = resolveRipgrepCommand(options);
	const selection = ripgrepSelection(command, branchcutError);
	const args = [
		'-n',
		'--no-heading',
		'--hidden',
		'--no-config',
		'--glob=!.git/*',
	];
	if (limit !== undefined) args.push(`--max-count=${limit}`);
	if (request.include) args.push(`--glob=${request.include}`);
	if (context > 0) args.push('-C', String(context));
	args.push('--', request.pattern, searchDir);

	try {
		const result = await runRipgrep(args, {
			command,
			signal: request.signal,
			spawnProcess: options.ripgrepSpawnProcess,
		});
		if (result.code > 1) {
			throw new SearchError(
				'SEARCH_TRAVERSAL_ERROR',
				`ripgrep exited with code ${result.code}${result.stderr ? `: ${result.stderr}` : ''}`,
				{ backend: 'ripgrep', selection },
			);
		}

		const matches: ContentMatch[] = [];
		for (const line of result.stdout.split(/\r?\n/)) {
			if (!line) continue;
			const parsed = /^(.+?)([:-])(\d+)\2(.*)$/.exec(line);
			if (!parsed) continue;
			matches.push({
				path: resolve(searchDir, parsed[1]!),
				line: Number(parsed[3]),
				column: 1,
				text: parsed[4]!,
				kind: parsed[2] === ':' ? 'match' : 'context',
			});
		}
		matches.sort((a, b) => {
			const byPath = compareStrings(a.path, b.path);
			if (byPath !== 0) return byPath;
			if (a.line !== b.line) return a.line - b.line;
			return a.column - b.column;
		});
		const total = matches.reduce((count, match) => count + (match.kind === 'match' ? 1 : 0), 0);
		const truncated = limit !== undefined && total > limit;
		let returned = matches;
		if (truncated && limit !== undefined) {
			let seenMatches = 0;
			let end = matches.length;
			for (let index = 0; index < matches.length; index++) {
				const match = matches[index]!;
				if (match.kind === 'match') {
					if (seenMatches === limit) {
						end = index;
						break;
					}
					seenMatches++;
				}
			}
			returned = matches.slice(0, end);
		}
		return {
			matches: returned,
			total,
			truncated,
			selection,
		};
	} catch (error) {
		throw ripgrepFallbackError(error, command, selection, branchcutError, request.signal);
	}
}

export async function discoverFiles(
	request: FileDiscoveryRequest,
	options: SearchServiceOptions = {},
): Promise<FileDiscoveryResult> {
	throwIfAborted(request.signal);
	const searchDir = resolveSearchDir(request.cwd, request.path);
	assertNoNullBytes('Glob pattern', request.pattern);
	const limit = normalizeLimit(request.maxResults);
	const normalizedPattern = normalizeSearchGlob(request.pattern);
	const preferNative = options.preferNative !== false;
	const platform = options.platform ?? process.platform;

	let branchcutError: unknown;
	try {
		let nativeReason: string | undefined;
		let nativeModuleId: string | undefined;

		if (preferNative) {
			const native = await resolveNativeQuery(options);
			if (native.ok && native.ctor) {
				const ctor = native.ctor;
				nativeModuleId = native.moduleId;
				let yielded = 0;
				try {
					const query = new ctor({
						globs: [normalizedPattern],
						exclude: GIT_EXCLUDE_PATTERNS,
						hidden: true,
						ignore: true,
					});
					const files: string[] = [];
					for await (const entry of query.search(searchDir, { signal: request.signal })) {
						if (request.signal?.aborted) throw cancelledError();
						const relativePath = nativePathToString(entry, platform);
						if (relativePath === undefined) {
							throw new Error('native Query yielded a non-path value');
						}
						yielded++;
						files.push(resolve(searchDir, relativePath));
					}
					const selection = nativeSuccessSelection(nativeModuleId, native.reason);
					return finalizeFiles(files, limit, selection);
				} catch (error) {
					if (error instanceof SearchError && error.code === 'SEARCH_CANCELLED') throw error;
					if (request.signal?.aborted || isAbortLikeError(error)) throw cancelledError();
					const message = conciseMessage(error);
					if (yielded === 0) {
						nativeReason = `native-failed: ${message}`;
					} else {
						const selection = nativeSuccessSelection(nativeModuleId, native.reason);
						throw new SearchError('SEARCH_TRAVERSAL_ERROR', `Branchcut native search failed: ${message}`, {
							backend: 'branchcut-native',
							selection,
							cause: error,
						});
					}
				}
			} else {
				nativeReason = native.reason;
			}
		}

		throwIfAborted(request.signal);
		const cliSelectionBase = nativeFailureSelection(preferNative, nativeReason);
		const binary = resolveBranchcutBinary(options);
		if (!binary.path) {
			const message = binary.overrideUsed
				? `Branchcut binary not found at ${binary.attemptedPaths[0]}. Set ${BRANCHCUT_PATH_ENV} to a valid executable or place the packaged binary at packages/code/binaries/${binary.platformTag}/${binary.exeName}.`
				: `Branchcut binary not found. Place the packaged binary at packages/code/binaries/${binary.platformTag}/${binary.exeName} (or next to the spectra executable) or set ${BRANCHCUT_PATH_ENV}.`;
			throw new SearchError('SEARCH_BACKEND_MISSING', message, {
				backend: 'branchcut-cli',
				selection: cliSelectionBase,
				attemptedPaths: binary.attemptedPaths,
			});
		}

		const selection: BackendSelection = {
			...cliSelectionBase,
			binaryPath: binary.path,
		};
		const args = [
			'find',
			'--json',
			'--hidden',
			'--ignore',
			'--exclude',
			GIT_EXCLUDE_GLOB,
			'--glob',
			normalizedPattern,
			'--cwd',
			searchDir,
		];
		const run = await runBranchcutJsonl(binary.path, args, request.signal, options, selection);
		const errorRecords = collectErrorRecords(run.records);
		if (errorRecords.length > 0) {
			throw new SearchError('SEARCH_TRAVERSAL_ERROR', errorRecords.join('; '), {
				backend: 'branchcut-cli',
				selection,
			});
		}
		const files: string[] = [];
		for (const record of run.records) {
			if (typeof record.path !== 'string') {
				throw new SearchError('SEARCH_PROTOCOL_ERROR', 'Branchcut find JSONL record is missing a string path.', {
					backend: 'branchcut-cli',
					selection,
				});
			}
			files.push(resolve(searchDir, record.path));
		}
		return finalizeFiles(files, limit, selection);
	} catch (error) {
		if (!canFallbackToRipgrep(error)) throw error;
		branchcutError = error;
	}

	if (options.ripgrepFallback === false) throw branchcutError;
	throwIfAborted(request.signal);
	return discoverFilesWithRipgrep(request, options, branchcutError);
}

export async function searchContent(
	request: ContentSearchRequest,
	options: SearchServiceOptions = {},
): Promise<ContentSearchResult> {
	throwIfAborted(request.signal);
	const searchDir = resolveSearchDir(request.cwd, request.path);
	assertNoNullBytes('Search pattern', request.pattern);
	assertNoNullBytes('Include glob', request.include);
	const limit = normalizeLimit(request.maxResults);
	const context = normalizeContext(request.context);

	let branchcutError: unknown;
	try {
		const contentReason =
			'native-unsupported: @branchcut/node Query lists file paths only and does not provide content search or line numbers';
		const selectionBase: BackendSelection = {
			backend: 'branchcut-cli',
			reason: `Branchcut CLI selected explicitly as fallback (${contentReason})`,
			fallbackFrom: 'branchcut-native',
			fallbackReason: contentReason,
		};
		const binary = resolveBranchcutBinary(options);
		if (!binary.path) {
			const message = binary.overrideUsed
				? `Branchcut binary not found at ${binary.attemptedPaths[0]}. Set ${BRANCHCUT_PATH_ENV} to a valid executable or place the packaged binary at packages/code/binaries/${binary.platformTag}/${binary.exeName}.`
				: `Branchcut binary not found. Place the packaged binary at packages/code/binaries/${binary.platformTag}/${binary.exeName} (or next to the spectra executable) or set ${BRANCHCUT_PATH_ENV}.`;
			throw new SearchError('SEARCH_BACKEND_MISSING', message, {
				backend: 'branchcut-cli',
				selection: selectionBase,
				attemptedPaths: binary.attemptedPaths,
			});
		}
		const selection: BackendSelection = { ...selectionBase, binaryPath: binary.path };

		const args = ['grep', '--json', '-E', '--hidden', '--ignore', '--exclude', GIT_EXCLUDE_GLOB];
		const filter = splitGlobFilter(request.include);
		if (filter.include) args.push('--glob', filter.include);
		if (filter.exclude) args.push('--exclude', filter.exclude);
		if (limit !== undefined) args.push('--limit', String(limit));
		if (context > 0) args.push('-C', String(context));
		args.push('--cwd', searchDir, '-e', request.pattern);

		const run = await runBranchcutJsonl(binary.path, args, request.signal, options, selection);
		const errorRecords = collectErrorRecords(run.records);
		if (errorRecords.length > 0) {
			throw new SearchError('SEARCH_TRAVERSAL_ERROR', errorRecords.join('; '), {
				backend: 'branchcut-cli',
				selection,
			});
		}

		const matches: ContentMatch[] = [];
		let matchCount = 0;
		for (const record of run.records) {
			const kind = record.kind;
			if (kind !== 'match' && kind !== 'context') continue;
			if (typeof record.path !== 'string' || typeof record.line !== 'number' || typeof record.text !== 'string') {
				throw new SearchError('SEARCH_PROTOCOL_ERROR', 'Branchcut grep JSONL record is missing required match fields.', {
					backend: 'branchcut-cli',
					selection,
				});
			}
			const match: ContentMatch = {
				path: resolve(searchDir, record.path),
				line: record.line,
				column: typeof record.column === 'number' ? record.column : 1,
				text: record.text,
				kind,
			};
			if (Array.isArray(record.spans)) {
				match.spans = record.spans as Array<{ start: number; end: number; pattern?: number }>;
			}
			if (kind === 'match') matchCount++;
			matches.push(match);
		}

		matches.sort((a, b) => {
			const byPath = compareStrings(a.path, b.path);
			if (byPath !== 0) return byPath;
			if (a.line !== b.line) return a.line - b.line;
			return a.column - b.column;
		});

		const truncated = limit !== undefined && matchCount >= limit;
		return {
			matches,
			total: matchCount,
			truncated,
			selection,
		};
	} catch (error) {
		if (!canFallbackToRipgrep(error)) throw error;
		branchcutError = error;
	}

	if (options.ripgrepFallback === false) throw branchcutError;
	throwIfAborted(request.signal);
	return searchContentWithRipgrep(request, options, branchcutError);
}

function collectErrorRecords(records: Record<string, unknown>[]): string[] {
	const errors: string[] = [];
	for (const record of records) {
		if (record.kind !== 'error') continue;
		const message = typeof record.error === 'string' ? record.error : JSON.stringify(record);
		if (message) errors.push(message);
	}
	return errors;
}

interface JsonlRunOutcome {
	code: number;
	records: Record<string, unknown>[];
	stderr: string;
}

function mapSpawnError(error: unknown, binaryPath: string, selection: BackendSelection): SearchError {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code === 'ENOENT') {
		return new SearchError(
			'SEARCH_BACKEND_MISSING',
			`Branchcut binary not found at ${binaryPath}. Set ${BRANCHCUT_PATH_ENV} to a valid executable.`,
			{ backend: 'branchcut-cli', selection, attemptedPaths: [binaryPath], cause: error },
		);
	}
	return new SearchError('SEARCH_TRAVERSAL_ERROR', `Failed to start Branchcut (${conciseMessage(error)}).`, {
		backend: 'branchcut-cli',
		selection,
		cause: error,
	});
}

function runBranchcutJsonl(
	binaryPath: string,
	args: string[],
	signal: AbortSignal | undefined,
	options: SearchServiceOptions,
	selection: BackendSelection,
): Promise<JsonlRunOutcome> {
	return new Promise<JsonlRunOutcome>((resolvePromise, rejectPromise) => {
		if (signal?.aborted) {
			rejectPromise(cancelledError(selection));
			return;
		}

		const spawnImpl = options.spawnProcess ?? spawn;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawnImpl(binaryPath, args, {
				stdio: ['ignore', 'pipe', 'pipe'],
				windowsHide: true,
				...(options.env ? { env: options.env } : {}),
			});
		} catch (error) {
			rejectPromise(mapSpawnError(error, binaryPath, selection));
			return;
		}

		let settled = false;
		let aborted = false;
		let stdoutEnded = false;
		let stdoutPending = '';
		let stderrText = '';
		const records: Record<string, unknown>[] = [];
		const protocolErrors: string[] = [];
		const stdoutDecoder = new StringDecoder('utf8');
		const stderrDecoder = new StringDecoder('utf8');

		const onAbort = () => {
			if (settled) return;
			aborted = true;
			try {
				child.kill();
			} catch {
				// The process may have already exited.
			}
			try {
				child.stdout?.destroy();
				child.stderr?.destroy();
			} catch {
				// Streams may already be closed.
			}
			cleanup();
			settled = true;
			rejectPromise(cancelledError(selection));
		};

		const cleanup = () => {
			signal?.removeEventListener('abort', onAbort);
		};
		const finishError = (error: SearchError) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectPromise(error);
		};
		const handleLine = (rawLine: string) => {
			const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
			if (!line.trim()) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch (error) {
				protocolErrors.push(`invalid JSON line (${conciseMessage(error, 120)})`);
				return;
			}
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				protocolErrors.push(
					`expected a JSON object, got ${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed}`,
				);
				return;
			}
			records.push(parsed as Record<string, unknown>);
		};
		const flushStdout = () => {
			if (stdoutEnded) return;
			stdoutEnded = true;
			stdoutPending += stdoutDecoder.end();
			if (stdoutPending.length > 0) {
				handleLine(stdoutPending);
				stdoutPending = '';
			}
		};

		child.stdout?.on('data', (chunk: Buffer | string) => {
			if (settled) return;
			stdoutPending += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
			let newlineIndex = stdoutPending.indexOf('\n');
			while (newlineIndex !== -1) {
				const line = stdoutPending.slice(0, newlineIndex);
				stdoutPending = stdoutPending.slice(newlineIndex + 1);
				handleLine(line);
				newlineIndex = stdoutPending.indexOf('\n');
			}
		});
		child.stdout?.on('end', () => {
			if (!settled) flushStdout();
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			if (settled) return;
			const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
			if (stderrText.length < MAX_STDERR_CHARS) {
				stderrText += text.slice(0, MAX_STDERR_CHARS - stderrText.length);
			}
		});
		child.on('error', (error: Error) => {
			if (settled || aborted) return;
			finishError(mapSpawnError(error, binaryPath, selection));
		});
		child.on('close', (code: number | null, termSignal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (!aborted) {
				flushStdout();
				stderrText += stderrDecoder.end();
			}
			if (protocolErrors.length > 0) {
				const suffix = protocolErrors.length > 1 ? ` (+${protocolErrors.length - 1} more)` : '';
				rejectPromise(
					new SearchError('SEARCH_PROTOCOL_ERROR', `Invalid JSONL from Branchcut CLI: ${protocolErrors[0]}${suffix}`, {
						backend: 'branchcut-cli',
						selection,
					}),
				);
				return;
			}
			if (code === null && termSignal && !aborted) {
				rejectPromise(
					new SearchError('SEARCH_TRAVERSAL_ERROR', `Branchcut terminated by signal ${termSignal}.`, {
						backend: 'branchcut-cli',
						selection,
					}),
				);
				return;
			}
			const exitCode = code ?? 1;
			if (exitCode > 1) {
				const errorRecords = collectErrorRecords(records);
				const detail = stderrText.trim() || errorRecords.join('; ') || `exit code ${exitCode}`;
				rejectPromise(
					new SearchError('SEARCH_TRAVERSAL_ERROR', detail, {
						backend: 'branchcut-cli',
						selection,
					}),
				);
				return;
			}
			resolvePromise({ code: exitCode, records, stderr: stderrText.trim() });
		});

		if (signal) signal.addEventListener('abort', onAbort, { once: true });
	});
}
