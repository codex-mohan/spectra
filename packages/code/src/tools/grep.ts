import { z } from 'zod';
import type { SpectraTool } from './types.js';
import { boundSearchResult, searchErrorResult, searchResultDetails, textResult } from './utils.js';
import { searchContent, type SearchServiceOptions } from '../services/search.js';

const DEFAULT_GREP_RESULTS = 50;
const MAX_GREP_RESULTS = 2_000;

function boundedLimit(value: number | undefined): { limit: number; requested?: number } {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return { limit: DEFAULT_GREP_RESULTS };
	const requested = Math.max(1, Math.floor(value));
	return requested > MAX_GREP_RESULTS
		? { limit: MAX_GREP_RESULTS, requested }
		: { limit: requested };
}

export function createGrepTool(cwd: string = process.cwd(), searchOptions: SearchServiceOptions = {}): SpectraTool {
	return {
		name: 'grep',
		capabilities: { reads: true, writes: false },
		description: `Search file contents using regular expressions.
Uses Branchcut JSONL content search through the bundled CLI and falls back to ripgrep when Branchcut is unavailable or fails.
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
			const { limit, requested } = boundedLimit(maxResults);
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
				const clampNote = result.truncated && requested !== undefined
					? `\n... (requested ${requested} results; limit capped at ${limit})`
					: '';
				return boundSearchResult(textResult(lines.join('\n') + suffix + clampNote, details), cwd);
			} catch (err: unknown) {
				return boundSearchResult(searchErrorResult(err, 'Search failed'), cwd);
			}
		},
	};
}
export const grepTool: SpectraTool = createGrepTool();
