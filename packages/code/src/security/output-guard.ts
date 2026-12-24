import type { ToolResult } from '@mohanscodex/spectra-agent';
import { ArtifactStore } from '../internal-urls/artifact-store.js';

/** Tools that already bound their own output and must not be re-truncated. */
const EXEMPT_TOOLS = new Set(['read', 'grep', 'glob']);

/** Default inline output budget (50 KiB). */
export const DEFAULT_OUTPUT_TRUNCATE_BYTES = 50 * 1024;

const MAX_PREVIEW_BYTES = 80 * 1024;

export interface OutputGuardOptions {
	/** Byte threshold above which the full body is spilled and the result trimmed. */
	truncateBytes: number;
	artifactDir: string;
	/** Injectable for tests; defaults to the filesystem artifact store. */
	putArtifact?: (body: string, extension: string) => Promise<string>;
}

export interface OutputGuardResult {
	result: ToolResult;
	bytes: number;
	truncated: boolean;
	artifactId?: string;
}

function textContent(result: ToolResult): string {
	return result.content
		.filter((part): part is Extract<ToolResult['content'][number], { type: 'text' }> => part.type === 'text')
		.map((part) => part.text)
		.join('\n');
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${Math.round(bytes / 1024)} KiB`;
}

function textBytes(result: ToolResult): number {
	return Buffer.byteLength(textContent(result), 'utf8');
}

/** Keep the beginning of a UTF-8 string without splitting a code point. */
export function truncateUtf8Head(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return '';
	const buffer = Buffer.from(text, 'utf8');
	if (buffer.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString('utf8');
}

/** Keep the end of a UTF-8 string without splitting a code point. */
export function truncateUtf8Tail(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return '';
	const buffer = Buffer.from(text, 'utf8');
	if (buffer.length <= maxBytes) return text;
	let start = buffer.length - maxBytes;
	while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
	return buffer.subarray(start).toString('utf8');
}

/**
 * Spill oversized tool output to an artifact and replace the inline body with a
 * head/tail preview. The full body is always written before trimming, so the
 * model can recover it through `artifact://<id>`.
 */
export async function spillToolOutput(
	result: ToolResult,
	options: OutputGuardOptions,
): Promise<OutputGuardResult> {
	const body = textContent(result);
	const bytes = Buffer.byteLength(body, 'utf8');
	if (options.truncateBytes <= 0 || bytes <= options.truncateBytes) {
		return { result, bytes, truncated: false };
	}

	const put = options.putArtifact ?? ((content: string, extension: string) =>
		new ArtifactStore(options.artifactDir).put(content, extension));
	const artifactId = await put(body, 'txt');
	const marker = `[Output truncated: ${formatBytes(bytes)} total; full output at artifact://${artifactId}]`;
	const markerBlock = `\n\n...${marker}...\n\n`;
	const markerBytes = Buffer.byteLength(markerBlock, 'utf8');
	const previewBytes = Math.max(
		0,
		Math.min(MAX_PREVIEW_BYTES, Math.floor(options.truncateBytes * 0.8), options.truncateBytes - markerBytes),
	);
	const headBytes = Math.floor(previewBytes / 2);
	const tailBytes = previewBytes - headBytes;
	const replacement = `${truncateUtf8Head(body, headBytes)}${markerBlock}${truncateUtf8Tail(body, tailBytes)}`;
	const nonText = result.content.filter((part) => part.type !== 'text');
	const details = result.details && typeof result.details === 'object'
		? { ...(result.details as Record<string, unknown>), outputGuard: { bytes, truncated: true, artifactId } }
		: { outputGuard: { bytes, truncated: true, artifactId } };

	return {
		result: {
			...result,
			content: [{ type: 'text', text: replacement }, ...nonText],
			details,
		},
		bytes,
		truncated: true,
		artifactId,
	};
}

export async function guardToolOutput(
	toolName: string,
	result: ToolResult,
	options: OutputGuardOptions,
): Promise<OutputGuardResult> {
	if (EXEMPT_TOOLS.has(toolName)) {
		return { result, bytes: textBytes(result), truncated: false };
	}
	return spillToolOutput(result, options);
}
