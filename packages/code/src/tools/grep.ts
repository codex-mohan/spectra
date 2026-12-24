import { z } from 'zod';
import type { SpectraTool } from './types.js';
import { searchErrorResult, searchResultDetails, textResult } from './utils.js';
import { searchContent, type SearchServiceOptions } from '../services/search.js';

function positiveLimit(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.max(1, Math.floor(value));
}

export function createGrepTool(cwd: string = process.cwd(), searchOptions: SearchServiceOptions = {}): SpectraTool {
	return {
		name: 'grep',
		capabilities: { reads: true, writes: false },
		description: `Search file contents using regular expressions.
Uses Branchcut JSONL content search through the bundled CLI.
Returns matching file paths, line numbers, and the matched lines.
Includes hidden files, honors .gitignore/.ignore rules, and skips .git.
Results are truncated to prevent large outputs.`,
		displayName: (args: { pattern: string }) => `"${args.pattern}"`,
		parameters: z.object({
			pattern: z.string().describe('The regex pattern to search for'),
			include: z.string().optional().describe("File pattern to include (e.g. '*.ts', '*.{ts,js}')"),
			path: z.string().optional().describe('Directory to search in (defaults to cwd)'),
			maxResults: z.number().optional().describe('Maximum number of results to return'),
		}),
		execute: async ({ pattern, include, path, maxResults }, ctx) => {
			const limit = positiveLimit(maxResults, 50);
			try {
				const result = await searchContent({
					cwd,
					pattern,
					include,
					path,
					maxResults: limit,
					signal: ctx?.signal,
				}, searchOptions);
				const details = searchResultDetails(result.selection, {
					truncated: result.truncated,
					total: result.total,
				});
				if (result.matches.length === 0) return textResult('No matches found.', details);
				const lines = result.matches.map((match) => `${match.path}:${match.line}:${match.text}`);
				const suffix = result.truncated ? `\n... (truncated at ${limit} results)` : '';
				return textResult(lines.join('\n') + suffix, details);
			} catch (err: unknown) {
				return searchErrorResult(err, 'Search failed');
			}
		},
	};
}
export const grepTool: SpectraTool = createGrepTool();
