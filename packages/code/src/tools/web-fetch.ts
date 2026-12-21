import { z } from 'zod';
import type { SpectraTool } from './types.js';
import { errorResult, textResult } from './utils.js';
import { APP_USER_AGENT } from '../services/app-version.js';
import { SsrfGuard } from '../security/ssrf-guard.js';
import { safeFetch } from './network.js';
import type { InternalResource } from '../internal-urls/index.js';

export async function readHttp(url: string, guard = new SsrfGuard(), signal?: AbortSignal, raw = false, maxLength?: number): Promise<InternalResource> {
	const result = await safeFetch(url, guard, {
		headers: { 'User-Agent': APP_USER_AGENT },
		timeoutMs: 15_000,
		maxBytes: 2 * 1024 * 1024,
		signal,
		followRedirects: guard.followRedirects,
	});
	if (!result.ok) throw new Error(result.error);
	const { response } = result;
	if (response.status < 200 || response.status >= 300) throw new Error('HTTP ' + response.status + ': ' + response.statusText);

	const mime = response.contentType.split(';')[0].trim().toLowerCase();
	let contentType: InternalResource['contentType'] = mime === 'text/markdown' ? mime : 'text/plain';
	let content = response.text;
	if (!raw && mime === 'text/html') {
		content = htmlToMarkdown(content);
		contentType = 'text/markdown';
	} else if (mime === 'application/json' || mime.endsWith('+json')) {
		contentType = 'application/json';
		if (!raw) {
			try { content = JSON.stringify(JSON.parse(content), null, 2); }
			catch { /* Preserve malformed or truncated JSON as received. */ }
		}
	}
	if (response.truncated) content += '\n...(response truncated)';
	if (maxLength && content.length > maxLength) content = content.slice(0, maxLength) + '\n...(truncated)';
	return { url: response.url, content, contentType, size: Buffer.byteLength(content), immutable: true };
}

/** Compatibility export for library callers. The coding agent registers only read. */
export function createWebFetchTool(guard: SsrfGuard = new SsrfGuard()): SpectraTool {
	return {
		name: 'web_fetch',
		capabilities: { reads: false, writes: false },
		description: `Fetch content from a URL and return it as markdown text.
Useful for reading documentation, API responses, or any web content.
Handles HTML to markdown conversion, JSON formatting, and byte-capped responses.`,
		displayName: (args: { url: string }) => {
			try {
				return new URL(args.url).hostname;
			} catch {
				return args.url;
			}
		},
		parameters: z.object({
			url: z.string().describe('The URL to fetch content from'),
			maxLength: z.number().optional().describe('Maximum characters to return'),
		}),
		execute: async ({ url, maxLength }, ctx) => {
			try {
				const resource = await readHttp(url, guard, ctx.signal, false, maxLength || 10000);
				return textResult(resource.content);
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},
	};
}

export const webFetchTool = createWebFetchTool();

function htmlToMarkdown(html: string): string {
	let text = html
		.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
		.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
		.replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
		.replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
		.replace(/<h1[^>]*>(.*?)<\/h1>/gi, '# $1\n')
		.replace(/<h2[^>]*>(.*?)<\/h2>/gi, '## $1\n')
		.replace(/<h3[^>]*>(.*?)<\/h3>/gi, '### $1\n')
		.replace(/<h4[^>]*>(.*?)<\/h4>/gi, '#### $1\n')
		.replace(/<li[^>]*>(.*?)<\/li>/gi, '- $1\n')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/p>/gi, '\n\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&nbsp;/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

	return text;
}
