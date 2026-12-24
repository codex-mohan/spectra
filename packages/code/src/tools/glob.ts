import { z } from 'zod';
import type { SpectraTool } from './types.js';
import { boundSearchResult, searchErrorResult, searchResultDetails, textResult } from './utils.js';
import { discoverFiles, type SearchServiceOptions } from '../services/search.js';

const DEFAULT_GLOB_RESULTS = 100;
const MAX_GLOB_RESULTS = 200;

function boundedLimit(value: number | undefined): { limit: number; requested?: number } {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return { limit: DEFAULT_GLOB_RESULTS };
	const requested = Math.max(1, Math.floor(value));
	return requested > MAX_GLOB_RESULTS
		? { limit: MAX_GLOB_RESULTS, requested }
		: { limit: requested };
}

export function createGlobTool(cwd: string = process.cwd(), searchOptions: SearchServiceOptions = {}): SpectraTool {
	return {
		name: 'glob',
		capabilities: { reads: true, writes: false },
		description: `Find files matching a glob pattern.
Uses Branchcut when available, preferring the native @branchcut/node binding and otherwise the bundled CLI. Falls back to ripgrep when Branchcut is unavailable or fails.
Supports common glob patterns like **/*.ts, src/**/*.css, etc.
Includes hidden files, honors .gitignore/.ignore rules, and skips .git.
Results are limited to prevent overwhelming output.`,
		displayName: (args: { pattern: string }) => args.pattern,
		parameters: z.object({
			pattern: z.string().describe("Glob pattern to match files (e.g. '**/*.ts', 'src/**/*.css')"),
			path: z.string().optional().describe('Directory to search in (defaults to cwd)'),
			maxResults: z.number().optional().describe('Maximum number of results to return'),
		}),
		execute: async ({ pattern, path, maxResults }, ctx) => {
			const { limit, requested } = boundedLimit(maxResults);
			try {
				const result = await discoverFiles({
					cwd,
					pattern,
					path,
					maxResults: limit,
					signal: ctx?.signal,
				}, searchOptions);
				const details = searchResultDetails(result.selection, {
					truncated: result.truncated,
					total: result.total,
				});
				if (result.files.length === 0) return textResult('No files matched the pattern.', details);
				const suffix = result.truncated ? `\n... (${result.total} results, truncated at ${limit})` : '';
				const clampNote = result.truncated && requested !== undefined
					? `\n... (requested ${requested} results; limit capped at ${limit})`
					: '';
				return boundSearchResult(textResult(result.files.join('\n') + suffix + clampNote, details), cwd);
			} catch (err: unknown) {
				return boundSearchResult(searchErrorResult(err, 'Glob search failed'), cwd);
			}
		},
	};
}
export const globTool: SpectraTool = createGlobTool();
