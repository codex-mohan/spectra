import { spawn } from 'node:child_process';

export interface RgResult {
	stdout: string;
	stderr: string;
	code: number;
}

export interface RipgrepRunOptions {
	command?: string;
	cwd?: string;
	signal?: AbortSignal;
	spawnProcess?: typeof spawn;
}

export class RipgrepNotFoundError extends Error {
	constructor(
		readonly command: string,
		options?: { cause?: unknown },
	) {
		super(`ripgrep executable not found: ${command}`, options);
		this.name = 'RipgrepNotFoundError';
	}
}

export class RipgrepCancelledError extends Error {
	constructor() {
		super('Ripgrep search cancelled.');
		this.name = 'AbortError';
	}
}

export function defaultRipgrepCommand(platform: NodeJS.Platform = process.platform): string {
	return platform === 'win32' ? 'rg.exe' : 'rg';
}

/**
 * Run ripgrep with the original CLI contract. The fallback keeps this path
 * available when no Branchcut binding or binary can serve a search.
 */
export function runRipgrep(args: string[], options: RipgrepRunOptions = {}): Promise<RgResult> {
	const command = options.command ?? defaultRipgrepCommand();
	return new Promise<RgResult>((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(new RipgrepCancelledError());
			return;
		}

		const spawnImpl = options.spawnProcess ?? spawn;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawnImpl(command, args, {
				...(options.cwd ? { cwd: options.cwd } : {}),
				stdio: ['ignore', 'pipe', 'pipe'],
				windowsHide: true,
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			reject(code === 'ENOENT' ? new RipgrepNotFoundError(command, { cause: error }) : error);
			return;
		}

		let stdout = '';
		let stderr = '';
		let settled = false;
		let aborted = false;

		const cleanup = () => {
			options.signal?.removeEventListener('abort', onAbort);
		};

		const onAbort = () => {
			if (settled) return;
			aborted = true;
			try {
				child.kill();
			} catch {
				// The child may have exited already.
			}
			try {
				child.stdout?.destroy();
				child.stderr?.destroy();
			} catch {
				// The streams may already be closed.
			}
			cleanup();
			settled = true;
			reject(new RipgrepCancelledError());
		};

		child.stdout?.on('data', (chunk: Buffer | string) => {
			if (!settled) stdout += chunk.toString();
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			if (!settled) stderr += chunk.toString();
		});
		child.on('error', (error: NodeJS.ErrnoException) => {
			if (settled || aborted) return;
			settled = true;
			cleanup();
			reject(error.code === 'ENOENT' ? new RipgrepNotFoundError(command, { cause: error }) : error);
		});
		child.on('close', (code: number | null) => {
			if (settled || aborted) return;
			settled = true;
			cleanup();
			resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: code ?? 1 });
		});

		options.signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/** Legacy helper retained for callers that imported it from tools/utils. */
export async function spawnRg(args: string[], cwd?: string): Promise<RgResult> {
	try {
		return await runRipgrep(args, { cwd });
	} catch (error) {
		if (error instanceof RipgrepNotFoundError) throw new Error('RIPGREP_NOT_FOUND');
		throw error;
	}
}
