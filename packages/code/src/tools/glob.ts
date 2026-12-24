import { z } from 'zod';
import type { SpectraTool } from './types.js';
import { searchErrorResult, searchResultDetails, textResult } from './utils.js';
import { discoverFiles, type SearchServiceOptions } from '../services/search.js';

function positiveLimit(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.max(1, Math.floor(value));
}

export function createGlobTool(cwd: string = process.cwd(), searchOptions: SearchServiceOptions = {}): SpectraTool {
	return {
		name: 'glob',
		capabilities: { reads: true, writes: false },
		description: `Find files matching a glob pattern.
Uses Branchcut, preferring the native @branchcut/node binding when available and otherwise the bundled Branchcut CLI.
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
			const limit = positiveLimit(maxResults, 100);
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
				return textResult(result.files.join('\n') + suffix, details);
			} catch (err: unknown) {
				return searchErrorResult(err, 'Glob search failed');
			}
		},
	};
}
export const globTool: SpectraTool = createGlobTool();
