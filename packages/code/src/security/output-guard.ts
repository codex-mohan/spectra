import type { ToolResult } from '@mohanscodex/spectra-agent';
import { createHash } from 'node:crypto';
import { ArtifactStore } from '../internal-urls/artifact-store.js';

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

export function outputTextDigest(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${Math.round(bytes / 1024)} KiB`;
}

function truncationMarker(bytes: number, artifactId: string | undefined, maxBytes: number): string | undefined {
	const full = artifactId
		? `\n\n...[Output truncated: ${formatBytes(bytes)} total; full output at artifact://${artifactId}]...\n\n`
		: `\n\n...[Output truncated: ${formatBytes(bytes)} total; full output unavailable]...\n\n`;
	if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
	const short = artifactId
		? `\n...[artifact://${artifactId}]...\n`
		: '\n...[truncated]...\n';
	if (Buffer.byteLength(short, 'utf8') <= maxBytes) return short;
	return undefined;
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

function replaceTextBlocks(
	content: ToolResult['content'],
	replacement: string,
): ToolResult['content'] {
	const next: ToolResult['content'] = [];
	let inserted = false;
	for (const part of content) {
		if (part.type !== 'text') {
			next.push(part);
		} else if (!inserted) {
			next.push({ type: 'text', text: replacement });
			inserted = true;
		}
	}
	if (!inserted) next.push({ type: 'text', text: replacement });
	return next;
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

	const detailsRecord = result.details && typeof result.details === 'object'
		? result.details as Record<string, unknown>
		: undefined;
	const priorGuard = detailsRecord?.outputGuard && typeof detailsRecord.outputGuard === 'object'
		? detailsRecord.outputGuard as Record<string, unknown>
		: undefined;
	const priorArtifactId = typeof priorGuard?.artifactId === 'string' && priorGuard.artifactId.length > 0
		? priorGuard.artifactId
		: undefined;
	const bodyDigest = outputTextDigest(body);
	const reusableArtifactId = priorArtifactId && priorGuard?.inlineDigest === bodyDigest
		? priorArtifactId
		: undefined;
	const priorBytes = reusableArtifactId && typeof priorGuard?.bytes === 'number' && Number.isFinite(priorGuard.bytes)
		? Math.max(priorGuard.bytes, bytes)
		: bytes;
	const put = options.putArtifact ?? ((content: string, extension: string) =>
		new ArtifactStore(options.artifactDir).put(content, extension));
	let artifactId = reusableArtifactId;
	let artifactError: 'write_failed' | undefined;
	if (!artifactId) {
		try {
			artifactId = await put(body, 'txt');
		} catch {
			artifactError = 'write_failed';
		}
	}
	const markerBlock = truncationMarker(priorBytes, artifactId, options.truncateBytes);
	let replacement: string;
	if (markerBlock === undefined) {
		replacement = truncateUtf8Head(body, options.truncateBytes);
	} else {
		const markerBytes = Buffer.byteLength(markerBlock, 'utf8');
		const previewBytes = Math.max(
			0,
			Math.min(MAX_PREVIEW_BYTES, Math.floor(options.truncateBytes * 0.8), options.truncateBytes - markerBytes),
		);
		const headBytes = Math.floor(previewBytes / 2);
		const tailBytes = previewBytes - headBytes;
		replacement = `${truncateUtf8Head(body, headBytes)}${markerBlock}${truncateUtf8Tail(body, tailBytes)}`;
	}
	const outputGuard = {
		bytes: priorBytes,
		truncated: true,
		...(artifactId ? { artifactId } : {}),
		...(artifactError ? { artifactError } : {}),
		inlineDigest: outputTextDigest(replacement),
		artifactDigest: reusableArtifactId && typeof priorGuard?.artifactDigest === 'string'
			? priorGuard.artifactDigest
			: bodyDigest,
	};
	const details = detailsRecord
		? { ...detailsRecord, outputGuard }
		: { outputGuard };

	return {
		result: {
			...result,
			content: replaceTextBlocks(result.content, replacement),
			details,
		},
		bytes: priorBytes,
		truncated: true,
		...(artifactId ? { artifactId } : {}),
	};
}

export async function guardToolOutput(
	_toolName: string,
	result: ToolResult,
	options: OutputGuardOptions,
): Promise<OutputGuardResult> {
	return spillToolOutput(result, options);
}
