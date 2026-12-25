import type { ToolResult } from '@mohanscodex/spectra-agent';
import { join } from 'node:path';
import { loadConfig } from '../services/config.js';
import { SearchError, selectionDetails, type BackendSelection } from '../services/search.js';
import { DEFAULT_OUTPUT_TRUNCATE_BYTES, spillToolOutput } from '../security/output-guard.js';

export { spawnRg, type RgResult } from '../services/ripgrep.js';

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

export async function boundSearchResult<TDetails>(
	result: ToolResult<TDetails>,
	cwd: string,
): Promise<ToolResult<TDetails>> {
	const configured = loadConfig(cwd).safety?.outputBloat?.truncateBytes;
	if (configured === 0) return result;
	const bounded = await spillToolOutput(result, {
		truncateBytes: configured ?? DEFAULT_OUTPUT_TRUNCATE_BYTES,
		artifactDir: join(cwd, '.spectra', 'artifacts'),
	});
	return bounded.result as ToolResult<TDetails>;
}
