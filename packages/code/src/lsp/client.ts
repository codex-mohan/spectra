import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { readFileSync } from 'fs';
import { pathToFileURL, fileURLToPath } from 'url';
import type { LspServerConfig } from '../services/config.js';
import { JsonRpcConnection, type RpcConnection } from './connection.js';
import { connectMux } from './mux/client.js';
import type { Diagnostic, ServerCapabilities } from './protocol.js';

/** An unversioned empty publish this soon after startup is pre-analysis, not a clean file. */
const PROVISIONAL_PUBLISH_WINDOW_MS = 12_000;
/** Titles/messages that mean workspace analysis is still running. */
const INDEXING_LABEL = /index|initializ|analy[sz]|loading|scan|prepar|compil/i;

export type LspReadinessState = 'starting' | 'indexing' | 'ready' | 'failed';

export interface LspProgress {
	token: string | number;
	title: string;
	message?: string;
	percentage?: number;
	blocking: boolean;
	startedAt: number;
}

export interface LspReadiness {
	state: LspReadinessState;
	progress: LspProgress[];
	closed: boolean;
}

export interface LspReadyResult {
	ready: boolean;
	degraded: boolean;
	waitedMs: number;
	reason?: string;
}

/** Map URI/path spellings to one key; Windows drive-case and %3A differ. */
function diagnosticsKey(value: string): string {
	let filePath = value;
	if (value.startsWith('file:')) {
		try {
			filePath = fileURLToPath(value);
		} catch {
			return value;
		}
	}
	return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

/** Resolve when a waiter fires, the deadline passes, or the call is aborted. */
function waitForSignal(waiters: Set<() => void>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', finish);
			waiters.delete(finish);
			resolve();
		};
		const timer = setTimeout(finish, Math.max(1, timeoutMs));
		waiters.add(finish);
		signal?.addEventListener('abort', finish, { once: true });
	});
}

export interface LspClientOptions {
	id: string;
	name: string;
	root: string;
	server: LspServerConfig;
	requestTimeout: number;
	workspaceSettings?: Record<string, unknown>;
	socketPath?: string;
	/** Absolute executable resolved from project bins or `$PATH`. */
	commandPath?: string;
}

export class LspClient {
	readonly id: string;
	readonly name: string;
	readonly root: string;
	private readonly server: LspServerConfig;
	private readonly requestTimeout: number;
	private readonly workspaceSettings: Record<string, unknown>;
	private readonly socketPath?: string;
	private readonly commandPath?: string;
	/** Server start time; used to reject pre-analysis empty publishes. */
	readonly startedAt = Date.now();
	private child: ChildProcessWithoutNullStreams | null = null;
	private connection: RpcConnection | null = null;
	private capabilities: ServerCapabilities = {};
	private documents = new Map<string, { languageId: string; version: number }>();
	private diagnostics = new Map<string, { diagnostics: Diagnostic[]; version?: number; receivedAt: number }>();
	private stderr = '';
	private progress = new Map<string | number, LspProgress>();
	private readinessWaiters = new Set<() => void>();
	private diagnosticsWaiters = new Set<() => void>();
	private initialized = false;
	private closed = false;
	private registrations: unknown[] = [];
	private positionEncoding = 'utf-16';
	private disposed = false;

	constructor(options: LspClientOptions) {
		this.id = options.id;
		this.name = options.name;
		this.root = options.root;
		this.server = options.server;
		this.requestTimeout = options.requestTimeout;
		this.workspaceSettings = options.workspaceSettings ?? {};
		this.socketPath = options.socketPath;
		this.commandPath = options.commandPath;
	}

	async start(): Promise<void> {
		const handlers = {
			onNotification: (method: string, params: unknown) => this.onNotification(method, params),
			onRequest: (method: string, params: unknown) => this.onRequest(method, params),
			onClose: (error: Error) => this.handleClose(error),
		};

		const command = this.commandPath ?? this.server.command;
		let connection: RpcConnection;
		if (this.socketPath) {
			connection = await connectMux(this.socketPath, {
				command,
				args: this.server.args ?? [],
				cwd: this.root,
			}, handlers, this.requestTimeout);
		} else {
			// Windows cannot execute `.cmd`/`.bat` directly; run them through the shell.
			const needsShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
			const child = spawn(needsShell ? `"${command}"` : command, this.server.args ?? [], {
				cwd: this.root,
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
				shell: needsShell,
			});
			this.child = child;
			child.stderr.on('data', (chunk: Buffer) => {
				this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-4000);
			});
			connection = new JsonRpcConnection(child, handlers);
		}
		this.connection = connection;

		const initialized = await connection.request('initialize', {
			processId: process.pid,
			rootUri: pathToFileURL(this.root).toString(),
			capabilities: {
				textDocument: {
					synchronization: { dynamicRegistration: false, didSave: true },
					publishDiagnostics: { relatedInformation: true, versionSupport: true },
					diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
					definition: { linkSupport: true },
					references: {},
					hover: { contentFormat: ['markdown', 'plaintext'] },
					rename: { prepareSupport: true },
					codeAction: { dataSupport: true, resolveSupport: { properties: ['edit'] } },
					documentSymbol: { hierarchicalDocumentSymbolSupport: true },
					formatting: {},
					rangeFormatting: {},
				},
				general: { positionEncodings: ['utf-16'] },
				workspace: {
					workspaceFolders: true,
					workspaceEdit: { documentChanges: true },
					symbol: {},
					configuration: true,
					didChangeConfiguration: { dynamicRegistration: false },
				},
			},
			workspaceFolders: [{ uri: pathToFileURL(this.root).toString(), name: this.name }],
			...(this.server.initializationOptions ? { initializationOptions: this.server.initializationOptions } : {}),
		}, { timeoutMs: this.requestTimeout });

		this.capabilities = isRecord(initialized) && isRecord(initialized.capabilities)
			? initialized.capabilities as ServerCapabilities
			: {};
		if (isRecord(initialized) && typeof initialized.positionEncoding === 'string') {
			this.positionEncoding = initialized.positionEncoding;
		}
		connection.notify('initialized', {});
		connection.notify('workspace/didChangeConfiguration', { settings: this.workspaceSettings });
		this.initialized = true;
		this.wake(this.readinessWaiters);
	}

	get serverCapabilities(): ServerCapabilities {
		return this.capabilities;
	}

	get negotiatedPositionEncoding(): string {
		return this.positionEncoding;
	}

	get progressSnapshot(): LspProgress[] {
		return [...this.progress.values()];
	}

	/** What the server is doing right now: starting, indexing, ready or failed. */
	readiness(): LspReadiness {
		const progress = [...this.progress.values()];
		const blocking = progress.some((entry) => entry.blocking);
		return {
			state: this.closed || this.disposed
				? 'failed'
				: !this.initialized
					? 'starting'
					: blocking
						? 'indexing'
						: 'ready',
			progress,
			closed: this.closed,
		};
	}

	/**
	 * Wait for the server's own indexing progress to end. Returns degraded on
	 * timeout or close so callers can proceed with a partial result instead of
	 * hanging on a token that never ends.
	 */
	async waitForReady(options: { timeoutMs: number; signal?: AbortSignal } = { timeoutMs: 10_000 }): Promise<LspReadyResult> {
		const startedAt = Date.now();
		if (options.signal?.aborted)
			return { ready: false, degraded: true, waitedMs: 0, reason: 'aborted' };
		if (this.closed || this.disposed)
			return { ready: false, degraded: true, waitedMs: 0, reason: 'server closed' };
		if (!this.hasBlockingProgress())
			return { ready: true, degraded: false, waitedMs: 0 };
		return new Promise<LspReadyResult>((resolve) => {
			let settled = false;
			const finish = (result: LspReadyResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options.signal?.removeEventListener('abort', onAbort);
				this.readinessWaiters.delete(waiter);
				resolve(result);
			};
			const waiter = () => {
				if (this.closed || this.disposed)
					finish({ ready: false, degraded: true, waitedMs: Date.now() - startedAt, reason: 'server closed' });
				else if (!this.hasBlockingProgress())
					finish({ ready: true, degraded: false, waitedMs: Date.now() - startedAt });
			};
			const onAbort = () =>
				finish({ ready: false, degraded: true, waitedMs: Date.now() - startedAt, reason: 'aborted' });
			const timer = setTimeout(
				() => finish({ ready: false, degraded: true, waitedMs: Date.now() - startedAt, reason: 'indexing deadline' }),
				Math.max(1, options.timeoutMs),
			);
			this.readinessWaiters.add(waiter);
			options.signal?.addEventListener('abort', onAbort, { once: true });
			waiter();
		});
	}

	private hasBlockingProgress(): boolean {
		for (const entry of this.progress.values()) if (entry.blocking) return true;
		return false;
	}

	private wake(waiters: Set<() => void>): void {
		for (const waiter of [...waiters]) waiter();
	}

	private handleClose(_error: Error): void {
		this.closed = true;
		this.wake(this.readinessWaiters);
		this.wake(this.diagnosticsWaiters);
	}

	get lastStderr(): string {
		return this.stderr;
	}

	get isRunning(): boolean {
		if (this.disposed || !this.connection || this.connection.closed) return false;
		// Mux clients own only the socket; the daemon owns the language server.
		if (this.socketPath) return true;
		return this.child !== null && this.child.exitCode === null && !this.child.killed;
	}

	get usesMux(): boolean {
		return this.socketPath !== undefined;
	}

	async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
		if (!this.connection) throw new Error(`${this.name} is not running`);
		return this.connection.request(method, params, { timeoutMs: this.requestTimeout, signal });
	}

	notify(method: string, params: unknown): void {
		this.connection?.notify(method, params);
	}

	openDocument(path: string, languageId: string): void {
		const uri = pathToFileURL(path).toString();
		if (this.documents.has(uri)) return;
		this.documents.set(uri, { languageId, version: 1 });
		this.notify('textDocument/didOpen', {
			textDocument: { uri, languageId, version: 1, text: readFileSync(path, 'utf8') },
		});
	}

	changeDocument(path: string): void {
		const uri = pathToFileURL(path).toString();
		const document = this.documents.get(uri);
		if (!document) return;
		document.version++;
		this.notify('textDocument/didChange', {
			textDocument: { uri, version: document.version },
			contentChanges: [{ text: readFileSync(path, 'utf8') }],
		});
	}

	closeDocument(path: string): void {
		const uri = pathToFileURL(path).toString();
		if (!this.documents.delete(uri)) return;
		this.notify('textDocument/didClose', { textDocument: { uri } });
	}

	saveDocument(path: string): void {
		const uri = pathToFileURL(path).toString();
		if (!this.documents.has(uri)) return;
		this.notify('textDocument/willSave', { textDocument: { uri }, reason: 1 });
		this.notify('textDocument/didSave', { textDocument: { uri }, text: readFileSync(path, 'utf8') });
	}

	notifyWatchedFile(path: string, type: 1 | 2 | 3): void {
		if (!this.documents.has(pathToFileURL(path).toString()) && this.documents.size === 0) return;
		this.notify('workspace/didChangeWatchedFiles', {
			changes: [{ uri: pathToFileURL(path).toString(), type }],
		});
	}

	getDiagnostics(path: string): Diagnostic[] {
		return this.diagnostics.get(diagnosticsKey(path))?.diagnostics ?? [];
	}

	/** True once the server has published diagnostics (empty or not) for this file. */
	hasDiagnosticsEntry(path: string): boolean {
		return this.diagnostics.has(diagnosticsKey(path));
	}

	documentVersion(path: string): number | undefined {
		return this.documents.get(pathToFileURL(path).toString())?.version;
	}

	async waitForDiagnostics(
		path: string,
		options: { afterVersion?: number; timeoutMs: number; signal?: AbortSignal },
	): Promise<Diagnostic[]> {
		const uri = pathToFileURL(path).toString();
		const deadline = Date.now() + options.timeoutMs;
		const startedAt = Date.now();
		for (;;) {
			const entry = this.diagnostics.get(diagnosticsKey(uri));
			const provisional = entry !== undefined
				&& options.afterVersion !== undefined
				&& entry.version === undefined
				&& entry.diagnostics.length === 0
				&& Date.now() - this.startedAt < PROVISIONAL_PUBLISH_WINDOW_MS;
			if (entry) {
				const freshByVersion = options.afterVersion === undefined
					|| entry.version === undefined
					|| entry.version >= options.afterVersion;
				const freshByTime = options.afterVersion === undefined || entry.version !== undefined || entry.receivedAt >= startedAt;
				if (freshByVersion && freshByTime && !provisional) return entry.diagnostics;
			}
			const remaining = deadline - Date.now();
			if (options.signal?.aborted || remaining <= 0) return provisional ? [] : entry?.diagnostics ?? [];
			await waitForSignal(this.diagnosticsWaiters, remaining, options.signal);
		}
	}

	async pullWorkspaceDiagnostics(signal?: AbortSignal): Promise<Array<{ uri: string; diagnostics: Diagnostic[] }> | null> {
		const provider = this.capabilities.diagnosticProvider;
		if (!provider || typeof provider !== 'object' || provider.workspaceDiagnostics !== true) return null;
		const result = await this.request('workspace/diagnostic', { previousResultIds: [] }, signal);
		if (!isRecord(result) || !Array.isArray(result.items)) return null;
		const collected: Array<{ uri: string; diagnostics: Diagnostic[] }> = [];
		for (const item of result.items) {
			if (!isRecord(item) || typeof item.uri !== 'string') continue;
			if (item.kind === 'full' && Array.isArray(item.items)) {
				collected.push({ uri: item.uri, diagnostics: item.items as Diagnostic[] });
			}
		}
		return collected;
	}

	async pullDiagnostics(path: string, signal?: AbortSignal): Promise<Diagnostic[] | null> {
		if (!this.capabilities.diagnosticProvider) return null;
		const result = await this.request('textDocument/diagnostic', {
			textDocument: { uri: pathToFileURL(path).toString() },
		}, signal);
		if (!isRecord(result) || !Array.isArray(result.items)) return null;
		return result.items as Diagnostic[];
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		const child = this.child;
		const connection = this.connection;
		this.child = null;
		this.connection = null;
		if (!child) {
			connection?.dispose();
			return;
		}
		if (!this.socketPath) {
			try {
				// LSP shutdown is a request; exit is the follow-up notification.
				await connection?.request('shutdown', null, { timeoutMs: 1000 });
			} catch {
				// Server already gone or did not answer.
			}
			try {
				connection?.notify('exit', null);
			} catch {
				// Server already gone.
			}
		}
		connection?.dispose();
		await new Promise<void>((resolvePromise) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolvePromise();
			};
			const timer = setTimeout(() => {
				child.kill();
				setTimeout(finish, 200);
			}, 500);
			child.once('exit', finish);
		});
	}

	private onNotification(method: string, params: unknown): void {
		if (method === '$/progress' && isRecord(params) && (typeof params.token === 'string' || typeof params.token === 'number')) {
			const value = isRecord(params.value) ? params.value : {};
			const kind = typeof value.kind === 'string' ? value.kind : 'report';
			if (kind === 'end') {
				this.progress.delete(params.token);
			} else if (kind === 'begin' || kind === 'report') {
				const existing = this.progress.get(params.token);
				const title = typeof value.title === 'string' ? value.title : existing?.title ?? '';
				const message = typeof value.message === 'string' ? value.message : existing?.message;
				const percentage = typeof value.percentage === 'number' ? value.percentage : existing?.percentage;
				this.progress.set(params.token, {
					token: params.token,
					title,
					...(message !== undefined ? { message } : {}),
					...(percentage !== undefined ? { percentage } : {}),
					blocking: INDEXING_LABEL.test(`${title} ${message ?? ''}`),
					startedAt: existing?.startedAt ?? Date.now(),
				});
			}
			this.wake(this.readinessWaiters);
			return;
		}
		if (method === 'textDocument/publishDiagnostics' && isRecord(params) && typeof params.uri === 'string') {
			this.diagnostics.set(diagnosticsKey(params.uri), {
				diagnostics: Array.isArray(params.diagnostics) ? params.diagnostics as Diagnostic[] : [],
				...(typeof params.version === 'number' ? { version: params.version } : {}),
				receivedAt: Date.now(),
			});
			this.wake(this.diagnosticsWaiters);
		}
	}

	private onRequest(method: string, params: unknown): unknown {
		switch (method) {
			case 'workspace/configuration': {
				if (!isRecord(params) || !Array.isArray(params.items)) return [];
				return params.items.map((item) => {
					if (!isRecord(item) || typeof item.section !== 'string') return null;
					return this.workspaceSettings[item.section] ?? null;
				});
			}
			case 'client/registerCapability': {
				if (isRecord(params) && Array.isArray(params.registrations)) {
					this.registrations.push(...params.registrations);
				}
				return null;
			}
			case 'window/workDoneProgress/create':
			case 'workspace/workspaceFolders':
				return method === 'workspace/workspaceFolders'
					? [{ uri: pathToFileURL(this.root).toString(), name: this.name }]
					: null;
			case 'workspace/applyEdit':
				return { applied: false };
			default:
				return null;
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function uriToPath(uri: string): string {
	return fileURLToPath(uri);
}
