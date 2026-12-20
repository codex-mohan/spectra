import { toolResultImages, toolResultText } from '../live-tool-streaming.js';
import { requestUsage } from './turn-usage.js';
import type { FileContent, Message } from '@mohanscodex/spectra-ai';
import type { ChatMessage } from '../types.js';
import { blocksToText, genId } from '../utils.js';
import { getFileVisual } from './file-visuals.js';
import type { PromptAttachment } from '../prompt-bar.js';
import { resolveTurnOutcome } from './turn-outcome.js';

export interface ConvertedMessages {
	messages: ChatMessage[];
	tokenUsage: { input: number; output: number };
	costSoFar: number;
}

export interface SessionTurnTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export function sumTurnTokens(messages: readonly ChatMessage[]): SessionTurnTokens {
	return messages.reduce<SessionTurnTokens>(
		(total, message) => ({
			input: total.input + (message.turnTokens?.input ?? 0),
			output: total.output + (message.turnTokens?.output ?? 0),
			cacheRead: total.cacheRead + (message.turnTokens?.cacheRead ?? 0),
			cacheWrite: total.cacheWrite + (message.turnTokens?.cacheWrite ?? 0),
		}),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	);
}

export function sdkMessagesToChatMessages(data: {
	messages: any[];
	model?: string;
	agent?: string;
}): ConvertedMessages {
	let maxInputTokens = 0;
	let outputTokens = 0;
	let costSoFar = 0;

	for (const m of data.messages) {
		if (m.role === 'assistant' && m.usage) {
			maxInputTokens = Math.max(maxInputTokens, m.usage.input || 0);
			outputTokens += m.usage.output || 0;
			costSoFar += m.usage.cost?.total ?? 0;
		}
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- interfaces with untyped SQLite storage
	const visible = data.messages.filter((m: Record<string, unknown>) => {
		const meta = m.metadata as Record<string, unknown> | undefined;
		return !meta?.hidden || meta?.hiddenSystem === true;
	});

	const toolArgsById = new Map<string, Record<string, unknown>>();
	for (const m of visible) {
		if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (!block || typeof block !== 'object') continue;
			const b = block as Record<string, unknown>;
			if (b.type !== 'toolCall' || typeof b.id !== 'string') continue;
			toolArgsById.set(b.id, isRecord(b.arguments) ? b.arguments : {});
		}
	}
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- interfaces with untyped SQLite storage
	const messages: ChatMessage[] = visible.map((m: Record<string, unknown>) => {
		const id = genId();
		if (m.role === 'user') {
			let content = '';
			let attachments: ChatMessage['attachments'];
			const metadata = (m.metadata || {}) as Record<string, unknown>;
			if (typeof m.content === 'string') {
				content = m.content;
			} else if (Array.isArray(m.content)) {
				const textParts: string[] = [];
				const fileAttachments: NonNullable<ChatMessage['attachments']> = [];
				for (const part of m.content) {
					if (part && typeof part === 'object') {
						const p = part as Record<string, unknown>;
						if (p.type === 'text' && typeof p.text === 'string') {
							textParts.push(p.text);
						} else if (p.type === 'file') {
							const attachment = hydrateFileAttachment(p);
							if (attachment) fileAttachments.push(attachment);
						} else if (p.type === 'image') {
							const mime = (p.mimeType as string) || 'image/png';
							const visual = getFileVisual({ filename: 'image.png', mime });
							fileAttachments.push({
								type: 'file',
								mime,
								filename: 'image.png',
								url: `data:${mime};base64,${(p.data as string) || ''}`,
								badge: { icon: visual.icon, label: visual.label, color: visual.color },
							});
						}
					}
				}
				content = textParts.join('\n');
				if (fileAttachments.length > 0) attachments = fileAttachments;
			}
			// Older sessions stored deferred diagnostics as plain user
			// messages. Recognize that exact generated prefix so reopening them
			// does not turn a system note into a user prompt.
			const hiddenSystem = metadata.hiddenSystem === true
				|| content.startsWith('LSP diagnostics for ');
			return {
				id,
				role: 'user' as const,
				content: content || '',
				attachments,
				metadata,
				model: data.model,
				...(hiddenSystem ? { hiddenSystem: true } : {}),
				...(typeof metadata.meta === 'string' ? { meta: metadata.meta } : hiddenSystem ? { meta: 'LSP diagnostics' } : {}),
			};
		}
		if (m.role === 'assistant') {
			const contentArr = Array.isArray(m.content) ? m.content : [];
			let blocks = contentArr.map((block: unknown) => {
				const b = block as Record<string, unknown>;
				if (b.type === 'text') return { type: 'text' as const, content: (b.text as string) || '' };
				if (b.type === 'thinking') return { type: 'thinking' as const, content: (b.thinking as string) || (b.content as string) || '' };
				if (b.type === 'toolCall') return { type: 'toolCall' as const, name: (b.name as string) || '', args: JSON.stringify(b.arguments || {}) };
				return { type: 'text' as const, content: '' };
			});
			const metadata = (m.metadata || {}) as Record<string, unknown>;
			const metadataError = isRecord(metadata.error) && typeof metadata.error.message === 'string'
				? metadata.error.message.trim()
				: '';
			const errorMessage = typeof m.errorMessage === 'string' ? m.errorMessage.trim() : '';
			let legacyReason: string | undefined;
			blocks = blocks.filter((block, index) => {
				if (block.type !== 'text') return true;
				const text = block.content.trim();
				const knownReason = errorMessage || metadataError;
				if (knownReason && text === `[error] ${knownReason}`) return false;
				if (!knownReason && index === blocks.length - 1) {
					const match = /^\[error\]\s*([\s\S]+)$/.exec(text);
					if (match) {
						legacyReason = match[1]!.trim();
						return false;
					}
				}
				return true;
			});
			const outcome = resolveTurnOutcome({
				status: metadata.turnStatus,
				reason: metadata.turnReason,
				errorMessage: errorMessage || metadataError || legacyReason,
				stopReason: m.stopReason,
			});
			const textContent = blocksToText(blocks);
			const usage = m.usage as Record<string, unknown> | undefined;
			const rawTotals = metadata.turnTotals as Record<string, unknown> | undefined;
			const turnTotals = rawTotals && typeof rawTotals.input === 'number' && typeof rawTotals.output === 'number'
				? {
					input: rawTotals.input,
					output: rawTotals.output,
					cacheRead: typeof rawTotals.cacheRead === 'number' ? rawTotals.cacheRead : 0,
					cacheWrite: typeof rawTotals.cacheWrite === 'number' ? rawTotals.cacheWrite : 0,
				}
				: undefined;
			const rawTokens = metadata.turnTokens as Record<string, unknown> | undefined;
			const turnTokens = rawTokens && typeof rawTokens.input === 'number' && typeof rawTokens.output === 'number'
				? {
					input: rawTokens.input,
					output: rawTokens.output,
					cacheRead: typeof rawTokens.cacheRead === 'number' ? rawTokens.cacheRead : 0,
					cacheWrite: typeof rawTokens.cacheWrite === 'number' ? rawTokens.cacheWrite : 0,
				}
				: usage && typeof usage.input === 'number' && typeof usage.output === 'number'
					? {
						input: usage.input,
						output: usage.output,
						cacheRead: typeof usage.cacheRead === 'number' ? usage.cacheRead : 0,
						cacheWrite: typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0,
					}
					: undefined;
			return {
				id,
				role: 'assistant' as const,
				content: textContent,
				turnStatus: outcome.status,
				...(outcome.reason ? { turnReason: outcome.reason } : {}),
				blocks,
				model: (m.model as string) || data.model,
				turnDurationMs: metadata.turnDurationMs as number | undefined,
				turnTokens: usage && typeof usage.input === 'number' && typeof usage.output === 'number'
					? requestUsage({ ...turnTokens, input: usage.input, output: usage.output,
						inputUncached: typeof usage.inputUncached === 'number' ? usage.inputUncached : undefined }, String(m.provider))
					: turnTokens,
				turnTotals,
				agent: typeof metadata.agent === 'string' ? metadata.agent : data.agent,
			};
		}
		if (m.role === 'toolResult') {
			const contentArr = Array.isArray(m.content) ? m.content : [];
			const toolOutput = toolResultText(contentArr);
			const images = toolResultImages(contentArr);
			const details = (m as Record<string, unknown>).details as Record<string, unknown> | undefined;
			const detailArgs = details?.args;
			const args = isRecord(detailArgs)
				? detailArgs
				: typeof m.toolCallId === 'string'
					? toolArgsById.get(m.toolCallId) || {}
					: {};
			const meta = `${m.toolName}(${JSON.stringify(args)})`;
			const metadata = (m.metadata || {}) as Record<string, unknown>;
			return {
				id,
				role: 'tool' as const,
				content: toolOutput,
				...(images.length ? { images } : {}),
				meta,
				agent: typeof metadata.agent === 'string' ? metadata.agent : data.agent,
				toolError: m.isError === true,
				toolDetails: details,
				exitCode: typeof details?.exitCode === 'number' ? details.exitCode : undefined,
				wallTimeMs: typeof details?.wallTimeMs === 'number' ? details.wallTimeMs : undefined,
				timeoutMs: typeof details?.timeoutMs === 'number' ? details.timeoutMs : undefined,
				childSessionId: typeof details?.childSessionId === 'string' ? details.childSessionId : undefined,
				todoState: m.toolName === 'todo' && details?.todoState && typeof details.todoState === 'object'
					? details.todoState as any
					: undefined,
			};
		}
		return { id, role: 'user' as const, content: '', model: data.model };
	});

	// Rebuild old inclusive totals from the underlying calls when available.
	let requests: ChatMessage[] = [];
	for (const message of messages as ChatMessage[]) {
		if (message.role === 'user' && !message.hiddenSystem) requests = [];
		if (message.role !== 'assistant' || !message.turnTokens) continue;
		requests.push(message);
		if (message.turnTotals || message.turnStatus) {
			if (requests.length > 1 || !message.turnTotals || message.turnTotals.output === message.turnTokens.output) {
				message.turnTotals = sumTurnTokens(requests);
			}
			requests = [];
		}
	}

	return { messages, tokenUsage: { input: maxInputTokens, output: outputTokens }, costSoFar };
}

function hydrateFileAttachment(value: Record<string, unknown>): PromptAttachment | null {
	const mime = typeof value.mime === 'string' ? value.mime : null;
	const filename = typeof value.filename === 'string' ? value.filename : null;
	const url = typeof value.url === 'string' ? value.url : null;
	if (!mime || !filename || !url) return null;

	const file: FileContent = {
		type: 'file',
		mime,
		filename,
		url,
	};

	if ('source' in value && isRecord(value.source)) {
		const source = hydrateFileSource(value.source);
		if (source) file.source = source;
	}

	if ('metadata' in value && isRecord(value.metadata)) {
		const metadata = hydrateFileMetadata(value.metadata);
		if (metadata) file.metadata = metadata;
	}

	const visual = getFileVisual(file);
	return { ...file, badge: { icon: visual.icon, label: visual.label, color: visual.color } };
}

function hydrateFileSource(value: Record<string, unknown>): FileContent['source'] | null {
	if (value.type !== 'file' && value.type !== 'clipboard' && value.type !== 'directory') return null;
	const source: FileContent['source'] = { type: value.type };
	if (typeof value.path === 'string') source.path = value.path;
	if (isRecord(value.text)) {
		const start = typeof value.text.start === 'number' ? value.text.start : null;
		const end = typeof value.text.end === 'number' ? value.text.end : null;
		const textValue = typeof value.text.value === 'string' ? value.text.value : null;
		if (start !== null && end !== null && textValue !== null) {
			source.text = { start, end, value: textValue };
		}
	}
	return source;
}

function hydrateFileMetadata(value: Record<string, unknown>): FileContent['metadata'] | null {
	const metadata: NonNullable<FileContent['metadata']> = {};
	if (typeof value.sizeBytes === 'number') metadata.sizeBytes = value.sizeBytes;
	if (typeof value.width === 'number') metadata.width = value.width;
	if (typeof value.height === 'number') metadata.height = value.height;
	if (typeof value.durationMs === 'number') metadata.durationMs = value.durationMs;
	if (typeof value.files === 'number') metadata.files = value.files;
	return Object.keys(metadata).length > 0 ? metadata : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

export function sdkMessagesToLoadedMessages(data: any): {
	messages: Message[];
	tokenUsage: { input: number; output: number };
} {
	let maxInputTokens = 0;
	let outputTokens = 0;
	for (const m of data.messages as any[]) {
		if (m.role === 'assistant' && m.usage) {
			maxInputTokens = Math.max(maxInputTokens, m.usage.input || 0);
			outputTokens += m.usage.output || 0;
		}
	}
	return {
		messages: data.messages as unknown as Message[],
		tokenUsage: { input: maxInputTokens, output: outputTokens },
	};
}
