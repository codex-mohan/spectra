import type {
	AssistantMessage,
	Context,
	FileContent,
	ImageContent,
	Model,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	Usage,
} from '../types.js';
import { AssistantMessageEventStream } from '../event-stream.js';
import { calculateUsageCost } from '../pricing.js';
import { getProviderModels } from '../models.js';
import type { DiscoveryContext, DiscoveryOutcome, ModelInfo } from '../registry.js';
import { getProviderEnvApiKey } from './env-keys.js';
import { normalizeProviderError, sanitizeSurrogates, toolResultText } from './shared.js';

/**
 * Native Google transports.
 *
 * `google` targets the Generative Language API with an API key. `google-vertex`
 * targets Vertex AI with an operator-provided OAuth access token. Both share
 * the same contents/tools lowering and SSE parser so tool calls, thinking and
 * usage stay in lockstep.
 */

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_BASE_URL = 'https://us-central1-aiplatform.googleapis.com';

type GeminiPart = {
	text?: string;
	thought?: boolean;
	thoughtSignature?: string;
	inlineData?: { mimeType: string; data: string };
	fileData?: { fileUri: string; mimeType: string };
	functionCall?: { name?: string; args?: Record<string, unknown>; id?: string };
	functionResponse?: {
		name?: string;
		response?: Record<string, unknown>;
		id?: string;
	};
};

type GeminiContent = { role: 'user' | 'model'; parts: GeminiPart[] };

type GeminiRequest = {
	contents: GeminiContent[];
	systemInstruction?: { parts: Array<{ text: string }> };
	generationConfig?: Record<string, unknown>;
	tools?: Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
};

type GeminiChunk = {
	candidates?: Array<{
		content?: { parts?: GeminiPart[]; role?: string };
		finishReason?: string;
		index?: number;
	}>;
	usageMetadata?: {
		promptTokenCount?: number;
		cachedContentTokenCount?: number;
		candidatesTokenCount?: number;
		thoughtsTokenCount?: number;
		totalTokenCount?: number;
	};
	responseId?: string;
	promptFeedback?: { blockReason?: string };
	error?: { code?: number; message?: string; status?: string };
};

const THINKING_BUDGETS: Record<string, number> = {
	low: 1024,
	medium: 4096,
	high: 8192,
	max: 16384,
};

let toolCallCounter = 0;

function nextToolCallId(name: string): string {
	return `${name || 'tool'}_${Date.now()}_${++toolCallCounter}`;
}

function base64FromDataUrl(url: string): string {
	const comma = url.indexOf(',');
	return comma >= 0 ? url.slice(comma + 1) : '';
}

function filePart(file: FileContent): GeminiPart {
	const header = `[Attachment: ${file.filename}] MIME: ${file.mime}`;
	if (file.mime.startsWith('image/')) {
		return {
			inlineData: {
				mimeType: file.mime,
				data: base64FromDataUrl(file.url),
			},
		};
	}
	const textual =
		file.mime.startsWith('text/') ||
		file.mime === 'application/json' ||
		file.mime === 'application/xml';
	if (textual)
		return {
			text: sanitizeSurrogates(
				`${header}\n\n${Buffer.from(base64FromDataUrl(file.url), 'base64').toString('utf8')}`,
			),
		};
	return {
		text: sanitizeSurrogates(
			`${header}\n\nThis file type is not parsed by the provider serializer. Inspect the path locally if needed.`,
		),
	};
}

function userParts(content: string | Array<TextContent | ImageContent | FileContent>): GeminiPart[] {
	if (typeof content === 'string')
		return sanitizeSurrogates(content).trim() ? [{ text: sanitizeSurrogates(content) }] : [];
	return content.flatMap((item) => {
		if (item.type === 'text') {
			const text = sanitizeSurrogates(item.text);
			return text.trim() ? [{ text }] : [];
		}
		if (item.type === 'image')
			return [{ inlineData: { mimeType: item.mimeType, data: item.data } }];
		return [filePart(item as FileContent)];
	});
}

function assistantParts(message: Extract<Context['messages'][number], { role: 'assistant' }>): GeminiPart[] {
	const parts: GeminiPart[] = [];
	for (const block of message.content) {
		if (block.type === 'text') {
			if (block.text.trim()) parts.push({ text: sanitizeSurrogates(block.text) });
		} else if (block.type === 'thinking') {
			if (block.thinking.trim())
				parts.push({
					thought: true,
					text: sanitizeSurrogates(block.thinking),
					...(block.thinkingSignature
						? { thoughtSignature: block.thinkingSignature }
						: {}),
				});
		} else {
			parts.push({
				functionCall: { name: block.name, args: block.arguments },
				...(block.thinkingSignature
					? { thoughtSignature: block.thinkingSignature }
					: {}),
			});
		}
	}
	return parts;
}

export function convertGoogleMessages(context: Context): GeminiContent[] {
	const contents: GeminiContent[] = [];
	for (const message of context.messages) {
		if (message.role === 'user') {
			const parts = userParts(message.content);
			if (parts.length) contents.push({ role: 'user', parts });
			continue;
		}
		if (message.role === 'assistant') {
			const parts = assistantParts(message);
			if (parts.length) contents.push({ role: 'model', parts });
			continue;
		}
		const response: GeminiPart = {
			functionResponse: {
				name: message.toolName,
				response: message.isError
					? { error: sanitizeSurrogates(toolResultText(message.content) || 'Tool failed.') }
					: { output: sanitizeSurrogates(toolResultText(message.content) || '(no result)') },
			},
		};
		const last = contents.at(-1);
		if (last?.role === 'user' && last.parts.some((part) => part.functionResponse))
			last.parts.push(response);
		else contents.push({ role: 'user', parts: [response] });
	}
	return contents;
}

export function convertGoogleTools(tools: Tool[] | undefined): GeminiRequest['tools'] {
	if (!tools?.length) return;
	return [
		{
			functionDeclarations: tools.map((tool) => ({
				name: tool.name,
				description: tool.description || '',
				parametersJsonSchema: tool.parameters,
			})),
		},
	];
}

function systemInstruction(context: Context): GeminiRequest['systemInstruction'] {
	const parts = [
		context.systemPrompt?.trim() ?? '',
		...(context.contextMessages ?? []).map((message) => message.content.trim()),
	].filter(Boolean);
	return parts.length ? { parts: [{ text: sanitizeSurrogates(parts.join('\n\n')) }] } : undefined;
}

function generationConfig(options: StreamOptions): GeminiRequest['generationConfig'] {
	const config: Record<string, unknown> = {};
	if (options.maxTokens) config.maxOutputTokens = options.maxTokens;
	if (options.temperature !== undefined) config.temperature = options.temperature;
	const budget =
		options.thinkingEffort && options.thinkingEffort !== 'none'
			? THINKING_BUDGETS[options.thinkingEffort]
			: options.thinkingEffort === 'none'
				? 0
				: undefined;
	if (budget !== undefined) config.thinkingConfig = { thinkingBudget: budget };
	if (options.responseFormat?.type === 'json_object')
		config.responseMimeType = 'application/json';
	if (options.responseFormat?.type === 'json_schema') {
		config.responseMimeType = 'application/json';
		config.responseJsonSchema = options.responseFormat.schema;
	}
	return Object.keys(config).length ? config : undefined;
}

function requestBody(context: Context, options: StreamOptions): GeminiRequest {
	const system = systemInstruction(context);
	const config = generationConfig(options);
	const tools = convertGoogleTools(context.tools);
	return {
		contents: convertGoogleMessages(context),
		...(system ? { systemInstruction: system } : {}),
		...(config ? { generationConfig: config } : {}),
		...(tools ? { tools } : {}),
	};
}

function mapUsage(usage: GeminiChunk['usageMetadata']): Usage {
	const prompt = usage?.promptTokenCount ?? 0;
	const cacheRead = Math.min(usage?.cachedContentTokenCount ?? 0, prompt);
	const output =
		(usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
	return {
		input: Math.max(0, prompt - cacheRead),
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: usage?.totalTokenCount ?? prompt + output,
	};
}

function mapFinishReason(reason: string | undefined, hasToolCall: boolean): AssistantMessage['stopReason'] {
	switch (reason) {
		case undefined:
		case 'STOP':
			return hasToolCall ? 'toolUse' : 'stop';
		case 'MAX_TOKENS':
			return 'length';
		case 'MALFORMED_FUNCTION_CALL':
		case 'SAFETY':
		case 'RECITATION':
		case 'BLOCKLIST':
		case 'PROHIBITED_CONTENT':
		case 'SPII':
		case 'IMAGE_SAFETY':
		case 'UNEXPECTED_TOOL_CALL':
			return 'error';
		default:
			return 'stop';
	}
}

async function* readSse(response: Response): AsyncGenerator<GeminiChunk> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error('Google returned an empty response body.');
	const decoder = new TextDecoder();
	let buffer = '';
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
			let boundary = buffer.indexOf('\n\n');
			while (boundary >= 0) {
				const frame = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				const data = frame
					.split(/\r?\n/)
					.filter((line) => line.startsWith('data:'))
					.map((line) => line.slice(5).trimStart())
					.join('\n')
					.trim();
				if (data && data !== '[DONE]') yield JSON.parse(data) as GeminiChunk;
				boundary = buffer.indexOf('\n\n');
			}
		}
		buffer += decoder.decode();
		const tail = buffer.trim();
		if (tail.startsWith('data:')) {
			const data = tail
				.split(/\r?\n/)
				.filter((line) => line.startsWith('data:'))
				.map((line) => line.slice(5).trimStart())
				.join('\n')
				.trim();
			if (data && data !== '[DONE]') yield JSON.parse(data) as GeminiChunk;
		}
	} finally {
		reader.releaseLock();
	}
}

type GoogleEndpoint = {
	url: string;
	headers: Record<string, string>;
	missingKey: string;
};

function geminiEndpoint(model: Model, options: StreamOptions): GoogleEndpoint {
	const apiKey = options.apiKey ?? getProviderEnvApiKey(model.provider);
	const base = (model.baseUrl || process.env.GOOGLE_GEMINI_BASE_URL || GEMINI_BASE_URL).replace(/\/+$/, '');
	return {
		url: `${base}/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`,
		headers: {
			'Content-Type': 'application/json',
			'x-goog-api-key': apiKey ?? '',
			...model.headers,
			...options.headers,
		},
		missingKey: apiKey ? '' : 'Google Generative AI requires GOOGLE_API_KEY or GEMINI_API_KEY.',
	};
}

function vertexEndpoint(model: Model, options: StreamOptions): GoogleEndpoint {
	const project =
		process.env.GOOGLE_VERTEX_PROJECT?.trim() ||
		process.env.GOOGLE_CLOUD_PROJECT?.trim();
	const location =
		process.env.GOOGLE_VERTEX_LOCATION?.trim() ||
		process.env.GOOGLE_CLOUD_LOCATION?.trim() ||
		'us-central1';
	const token =
		options.apiKey ??
		process.env.GOOGLE_VERTEX_ACCESS_TOKEN?.trim() ??
		process.env.GOOGLE_ACCESS_TOKEN?.trim();
	const root = (model.baseUrl || VERTEX_BASE_URL).replace(/\/+$/, '');
	const url = project
		? `${root}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`
		: `${root}/v1/publishers/google/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`;
	return {
		url,
		headers: {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...model.headers,
			...options.headers,
		},
		missingKey: project
			? token
				? ''
				: 'Vertex AI requires GOOGLE_VERTEX_ACCESS_TOKEN (or GOOGLE_ACCESS_TOKEN).'
			: 'Vertex AI requires GOOGLE_VERTEX_PROJECT (or GOOGLE_CLOUD_PROJECT).',
	};
}

function streamGoogle(
	model: Model,
	context: Context,
	options: StreamOptions = {},
	endpointFor: (model: Model, options: StreamOptions) => GoogleEndpoint,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const run = async () => {
		const output: AssistantMessage = {
			role: 'assistant',
			content: [],
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			stopReason: 'stop',
			timestamp: Date.now(),
		};
		try {
			const endpoint = endpointFor(model, options);
			if (endpoint.missingKey) throw new Error(endpoint.missingKey);
			const response = await fetch(endpoint.url, {
				method: 'POST',
				headers: endpoint.headers,
				body: JSON.stringify(requestBody(context, options)),
				signal: options.signal,
				redirect: 'error',
			});
			if (!response.ok) {
				const body = await response.text().catch(() => '');
				const error = new Error(
					`Google returned HTTP ${response.status}${body ? `: ${body.slice(0, 500)}` : ''}`,
				) as Error & { statusCode?: number; responseBody?: string };
				error.statusCode = response.status;
				error.responseBody = body;
				throw error;
			}
			stream.push({ type: 'start', partial: output });
			let current: TextContent | ThinkingContent | null = null;
			const finishCurrent = () => {
				if (!current) return;
				const index = output.content.length - 1;
				if (current.type === 'text')
					stream.push({
						type: 'text_end',
						contentIndex: index,
						content: current.text,
						partial: output,
					});
				else
					stream.push({
						type: 'thinking_end',
						contentIndex: index,
						content: current.thinking,
						partial: output,
					});
				current = null;
			};
			let finishReason: string | undefined;
			for await (const chunk of readSse(response)) {
				if (chunk.error)
					throw new Error(
						`Google error ${chunk.error.code ?? ''}: ${chunk.error.message ?? chunk.error.status ?? 'unknown'}`,
					);
				if (chunk.promptFeedback?.blockReason)
					throw new Error(
						`Google blocked the prompt: ${chunk.promptFeedback.blockReason}.`,
					);
				output.responseId = output.responseId || chunk.responseId;
				if (chunk.usageMetadata) output.usage = mapUsage(chunk.usageMetadata);
				const candidate = chunk.candidates?.[0];
				if (!candidate) continue;
				finishReason = candidate.finishReason ?? finishReason;
				for (const part of candidate.content?.parts ?? []) {
					if (part.functionCall) {
						finishCurrent();
						const toolCall: ToolCall = {
							type: 'toolCall',
							id: part.functionCall.id || nextToolCallId(part.functionCall.name ?? ''),
							name: part.functionCall.name ?? '',
							arguments: part.functionCall.args ?? {},
							...(part.thoughtSignature
								? { thinkingSignature: part.thoughtSignature }
								: {}),
						};
						output.content.push(toolCall);
						const index = output.content.length - 1;
						stream.push({ type: 'toolcall_start', contentIndex: index, partial: output });
						stream.push({
							type: 'toolcall_delta',
							contentIndex: index,
							delta: JSON.stringify(toolCall.arguments),
							partial: output,
						});
						stream.push({
							type: 'toolcall_end',
							contentIndex: index,
							toolCall,
							partial: output,
						});
						continue;
					}
					const text = part.text ?? '';
					if (!text) continue;
					const thinking = part.thought === true;
					if (current?.type !== (thinking ? 'thinking' : 'text')) {
						finishCurrent();
						current = thinking
							? {
									type: 'thinking',
									thinking: '',
									...(part.thoughtSignature
										? { thinkingSignature: part.thoughtSignature }
										: {}),
								}
							: { type: 'text', text: '' };
						output.content.push(current);
						const index = output.content.length - 1;
						stream.push(
							thinking
								? { type: 'thinking_start', contentIndex: index, partial: output }
								: { type: 'text_start', contentIndex: index, partial: output },
						);
					}
					if (current.type === 'thinking') {
						current.thinking += text;
						if (part.thoughtSignature)
							current.thinkingSignature = part.thoughtSignature;
						stream.push({
							type: 'thinking_delta',
							contentIndex: output.content.length - 1,
							delta: text,
							partial: output,
						});
					} else {
						current.text += text;
						stream.push({
							type: 'text_delta',
							contentIndex: output.content.length - 1,
							delta: text,
							partial: output,
						});
					}
				}
			}
			finishCurrent();
			if (options.signal?.aborted) throw new Error('Request was aborted');
			const hasToolCall = output.content.some((block) => block.type === 'toolCall');
			output.stopReason = mapFinishReason(finishReason, hasToolCall);
			if (output.stopReason === 'error')
				output.errorMessage = `Google stopped with ${finishReason ?? 'an error'}.`;
			output.usage.cost = calculateUsageCost(model, output.usage);
			stream.push({ type: 'done', reason: output.stopReason, message: output });
		} catch (error) {
			output.stopReason = options.signal?.aborted ? 'aborted' : 'error';
			const details = normalizeProviderError(error, {
				aborted: output.stopReason === 'aborted',
			});
			output.errorMessage = details.message;
			output.metadata = { ...output.metadata, error: details };
			output.usage.cost = calculateUsageCost(model, output.usage);
			stream.push({ type: 'error', reason: output.stopReason, error: output });
		} finally {
			stream.end();
		}
	};
	run();
	return stream;
}

function googleListModels(provider: string): () => ModelInfo[] {
	return () =>
		getProviderModels(provider).map((model) => ({
			id: model.id,
			name: model.name,
			contextWindow: model.contextWindow,
		}));
}

export function createGoogleProvider() {
	return {
		name: 'google',
		supportedMediaTypes: [
			'image/png',
			'image/jpeg',
			'image/gif',
			'image/webp',
			'application/pdf',
			'text/plain',
			'text/markdown',
			'text/csv',
			'text/html',
			'text/css',
			'text/javascript',
			'text/typescript',
			'application/json',
			'application/xml',
		],
		listModels: googleListModels('google'),
		async discoverModels(context: DiscoveryContext): Promise<DiscoveryOutcome> {
			const apiKey = context.apiKey ?? getProviderEnvApiKey('google');
			if (!apiKey)
				return { models: [], error: { message: 'GOOGLE_API_KEY or GEMINI_API_KEY is not set.' } };
			const base = (
				context.baseUrl ||
				process.env.GOOGLE_GEMINI_BASE_URL ||
				GEMINI_BASE_URL
			).replace(/\/+$/, '');
			let response: Response;
			try {
				response = await fetch(`${base}/models?pageSize=1000`, {
					headers: { 'x-goog-api-key': apiKey, ...context.headers },
					signal: AbortSignal.timeout(5000),
				});
			} catch (error) {
				return {
					models: [],
					error: { message: error instanceof Error ? error.message : String(error) },
				};
			}
			if (!response.ok)
				return {
					models: [],
					error: { message: `HTTP ${response.status} from ${base}/models`, status: response.status },
				};
			try {
				const payload = (await response.json()) as {
					models?: Array<{
						name?: string;
						displayName?: string;
						inputTokenLimit?: number;
						outputTokenLimit?: number;
						supportedGenerationMethods?: string[];
					}>;
				};
				const models = (payload.models ?? [])
					.filter((row) =>
						row.name &&
						(row.supportedGenerationMethods ?? []).includes('generateContent'),
					)
					.map((row) => ({
						id: String(row.name).replace(/^models\//, ''),
						name: row.displayName || String(row.name).replace(/^models\//, ''),
						contextWindow: row.inputTokenLimit,
						maxTokens: row.outputTokenLimit,
					}));
				return { models, fetchedAt: Date.now() };
			} catch (error) {
				return {
					models: [],
					error: { message: error instanceof Error ? error.message : String(error) },
				};
			}
		},
		stream(model: Model, context: Context, options?: StreamOptions) {
			return streamGoogle(model, context, options, geminiEndpoint);
		},
	};
}

export function createGoogleVertexProvider() {
	return {
		name: 'google-vertex',
		supportedMediaTypes: [
			'image/png',
			'image/jpeg',
			'image/gif',
			'image/webp',
			'application/pdf',
			'text/plain',
			'text/markdown',
			'text/csv',
			'text/html',
			'text/css',
			'text/javascript',
			'text/typescript',
			'application/json',
			'application/xml',
		],
		listModels: googleListModels('google-vertex'),
		stream(model: Model, context: Context, options?: StreamOptions) {
			return streamGoogle(model, context, options, vertexEndpoint);
		},
	};
}
