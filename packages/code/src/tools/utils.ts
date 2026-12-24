import type { ToolResult } from '@mohanscodex/spectra-agent';
import { spawn } from 'child_process';
import { SearchError, selectionDetails, type BackendSelection } from '../services/search.js';

export function textResult<TDetails = unknown>(text: string, details?: TDetails): ToolResult<TDetails> {
	return {
		content: [{ type: 'text', text } as { type: 'text'; text: string }],
		...(details === undefined ? {} : { details }),
	};
}

export function errorResult<TDetails = unknown>(message: string, details?: TDetails): ToolResult<TDetails> {
	return {
		content: [{ type: 'text', text: message } as { type: 'text'; text: string }],
		isError: true,
		...(details === undefined ? {} : { details }),
	};
}

export function searchResultDetails(
	selection: BackendSelection,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return { ...selectionDetails(selection), ...extra };
}

export function searchErrorResult(error: unknown, fallbackPrefix: string): ToolResult<Record<string, unknown>> {
	if (error instanceof SearchError) {
		const details: Record<string, unknown> = {
			error: error.code,
			...(error.selection
				? selectionDetails(error.selection)
				: error.backend
					? { backend: error.backend }
					: {}),
			...(error.attemptedPaths?.length ? { attemptedPaths: error.attemptedPaths } : {}),
		};
		if (error.code === 'SEARCH_CANCELLED') return errorResult('Search cancelled.', details);
		if (error.code === 'SEARCH_BACKEND_MISSING') {
			return errorResult(`Search backend unavailable: ${error.message}`, details);
		}
		return errorResult(`${fallbackPrefix}: ${error.message}`, details);
	}
	const message = error instanceof Error ? error.message : String(error);
	return errorResult(`${fallbackPrefix}: ${message}`, { error: 'SEARCH_FAILED' });
}

export interface RgResult {
	stdout: string;
	stderr: string;
	code: number;
}

export function spawnRg(args: string[], cwd?: string): Promise<RgResult> {
	return new Promise((resolve, reject) => {
		const binary = process.platform === 'win32' ? 'rg.exe' : 'rg';

		const proc = spawn(binary, args, {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
		});

		let stdout = '';
		let stderr = '';

		proc.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf-8');
		});
		proc.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString('utf-8');
		});

		proc.on('error', (err: NodeJS.ErrnoException) => {
			if (err.code === 'ENOENT') {
				reject(new Error('RIPGREP_NOT_FOUND'));
			} else {
				reject(err);
			}
		});

		proc.on('exit', (code) => {
			resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: code ?? 1 });
		});
	});
}
