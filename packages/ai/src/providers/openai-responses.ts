import OpenAI from 'openai';
import type {
	ResponseStreamEvent,
	ResponseCreatedEvent,
	ResponseOutputItemAddedEvent,
	ResponseReasoningTextDeltaEvent,
	ResponseTextDeltaEvent,
	ResponseFunctionCallArgumentsDeltaEvent,
	ResponseFunctionCallArgumentsDoneEvent,
	ResponseOutputItemDoneEvent,
	ResponseCompletedEvent,
	ResponseFailedEvent,
	ResponseErrorEvent,
} from 'openai/resources/responses/responses.js';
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
} from '../types.js';
import { AssistantMessageEventStream } from '../event-stream.js';
import { calculateUsageCost } from '../pricing.js';
import {
	imageDataUrl,
	normalizeProviderError,
	parseStreamingJson,
	sanitizeSurrogates,
	TOOL_RESULT_IMAGE_NOTE,
	toolResultImages,
	toolResultText,
} from './shared.js';
import { getProviderModels } from '../models.js';
import { getProviderEnvApiKey } from './env-keys.js';

function extractBase64FromDataUrl(url: string): string {
	const comma = url.indexOf(',');
	return comma >= 0 ? url.slice(comma + 1) : '';
}

function fileAttachmentHeader(file: FileContent): string {
	const lines = [
		`[Attachment: ${file.filename}]`,
		`Path: ${file.source?.path ?? '(clipboard or unknown path)'}`,
		`MIME: ${file.mime}`,
	];
	if (file.metadata?.sizeBytes != null) lines.push(`Size: ${file.metadata.sizeBytes} bytes`);
	if (file.source?.text) lines.push(`Text range: ${file.source.text.start}-${file.source.text.end}`);
	return lines.join('\n');
}

function isTextFile(file: FileContent): boolean {
	return file.mime.startsWith('text/') || file.mime === 'application/json' || file.mime === 'application/xml';
}

export interface OpenAIResponsesOptions extends StreamOptions {
	reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
	reasoningSummary?: 'auto' | 'detailed' | 'concise' | null;
}

export interface OpenAIResponsesProviderConfig {
	name: string;
	modelProvider: string;
	baseUrl?: string;
	defaultHeaders?: Record<string, string>;
	codexProtocol?: boolean;
}

export function mergeOpenAIResponsesHeaders(
	modelHeaders?: Record<string, string>,
	requestHeaders?: Record<string, string>,
): Record<string, string> {
	return { ...modelHeaders, ...requestHeaders };
}

export function createOpenAIResponsesProvider(config: OpenAIResponsesProviderConfig = {
	name: 'openai-responses',
	modelProvider: 'openai',
}) {
	return {
		name: config.name,
		supportedMediaTypes: [
			'image/png', 'image/jpeg', 'image/gif', 'image/webp',
			'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/css',
			'text/javascript', 'text/typescript',
			'application/json', 'application/xml',
		],
		listModels: () => getProviderModels(config.modelProvider).map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow })),
		stream(model: Model, context: Context, options?: OpenAIResponsesOptions): AssistantMessageEventStream {
			const stream = new AssistantMessageEventStream();

			const run = async () => {
				const output: AssistantMessage = {
					role: 'assistant',
					content: [],
					provider: model.provider,
					model: model.id,
					responseId: undefined,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
					stopReason: 'stop',
					timestamp: Date.now(),
				};

				try {
					const apiKey = options?.apiKey ?? getProviderEnvApiKey(model.provider);
					if (!apiKey) {
						output.stopReason = 'error';
						output.errorMessage = `No API key for provider: ${model.provider}`;
						stream.push({ type: 'start', partial: output });
						stream.push({ type: 'error', reason: 'error', error: output });
						stream.end();
						return;
					}

					const client = new OpenAI({
						apiKey,
						baseURL: config.baseUrl ?? model.baseUrl,
						dangerouslyAllowBrowser: true,
						defaultHeaders: mergeOpenAIResponsesHeaders(
							config.defaultHeaders,
							mergeOpenAIResponsesHeaders(model.headers, options?.headers),
						),
					});

					const messages = convertResponsesMessages(
						model,
						config.codexProtocol ? { ...context, systemPrompt: undefined } : context,
					);

					const params: OpenAI.Responses.ResponseCreateParamsStreaming = {
						model: model.id,
						input: messages as OpenAI.Responses.ResponseInput,
						stream: true,
						...(config.codexProtocol
							? {
								instructions: context.systemPrompt,
								store: false,
								tool_choice: 'auto' as const,
								parallel_tool_calls: true,
								include: ['reasoning.encrypted_content'],
								text: { verbosity: 'medium' as const },
							}
							: {}),
					};

					if (options?.maxTokens) {
						params.max_output_tokens = options.maxTokens;
					}

					if (options?.temperature !== undefined) {
						params.temperature = options.temperature;
					}

					const rawEffort =
						options?.reasoningEffort ||
						((options?.thinkingEffort && options.thinkingEffort !== 'none'
							? options.thinkingEffort === 'max'
								? 'high'
								: options.thinkingEffort
							: undefined) as string | undefined);
					const reasoningEffort = rawEffort as 'low' | 'medium' | 'high' | undefined;
					if (model.reasoning && (reasoningEffort || options?.reasoningSummary)) {
						params.reasoning = {
							effort: reasoningEffort || 'medium',
							summary: options?.reasoningSummary || 'auto',
						};
						params.include = ['reasoning.encrypted_content'];
					}

					if (options?.responseFormat) {
						const format = options.responseFormat.type === 'json_schema'
							? {
								type: 'json_schema' as const,
								name: options.responseFormat.name,
								schema: options.responseFormat.schema,
								...(options.responseFormat.strict !== undefined ? { strict: options.responseFormat.strict } : {}),
							}
							: { type: 'json_object' as const };
						params.text = { ...params.text, format } as typeof params.text;
					}

					if (context.tools) {
						params.tools = context.tools.map((tool) => ({
							type: 'function' as const,
							name: tool.name,
							description: tool.description,
							parameters: tool.parameters as OpenAI.Responses.FunctionTool['parameters'],
							strict: false,
						}));
					}

					const openaiStream = await client.responses.create(params, { signal: options?.signal });
					stream.push({ type: 'start', partial: output });

					let currentItemType: string | null = null;
					let currentBlock: ThinkingContent | TextContent | (ToolCall & { partialJson: string }) | null = null;
					const blocks = output.content;
					const blockIndex = () => blocks.length - 1;

					for await (const event of openaiStream) {
						if (isResponseCreatedEvent(event)) {
							output.responseId = event.response?.id;
						} else if (isResponseOutputItemAddedEvent(event)) {
							const item = event.item;
							currentItemType = item.type;

							if (item.type === 'reasoning') {
								currentBlock = { type: 'thinking', thinking: '' };
								output.content.push(currentBlock);
								stream.push({ type: 'thinking_start', contentIndex: blockIndex(), partial: output });
							} else if (item.type === 'message') {
								currentBlock = { type: 'text', text: '' };
								output.content.push(currentBlock);
								stream.push({ type: 'text_start', contentIndex: blockIndex(), partial: output });
							} else if (item.type === 'function_call') {
								currentBlock = {
									type: 'toolCall',
									id: `${item.call_id || ''}|${item.id || ''}`,
									name: item.name || '',
									arguments: {},
									partialJson: item.arguments || '',
								};
								output.content.push(currentBlock);
								stream.push({ type: 'toolcall_start', contentIndex: blockIndex(), partial: output });
							}
						} else if (isResponseReasoningTextDeltaEvent(event)) {
							if (currentItemType === 'reasoning' && currentBlock?.type === 'thinking') {
								currentBlock.thinking += event.delta;
								stream.push({
									type: 'thinking_delta',
									contentIndex: blockIndex(),
									delta: event.delta,
									partial: output,
								});
							}
						} else if (isResponseTextDeltaEvent(event)) {
							if (currentItemType === 'message' && currentBlock?.type === 'text') {
								currentBlock.text += event.delta;
								stream.push({
									type: 'text_delta',
									contentIndex: blockIndex(),
									delta: event.delta,
									partial: output,
								});
							}
						} else if (isResponseFunctionCallArgumentsDeltaEvent(event)) {
							if (currentItemType === 'function_call' && currentBlock?.type === 'toolCall') {
								currentBlock.partialJson += event.delta;
								currentBlock.arguments = parseStreamingJson(currentBlock.partialJson);
								stream.push({
									type: 'toolcall_delta',
									contentIndex: blockIndex(),
									delta: event.delta,
									partial: output,
								});
							}
						} else if (isResponseFunctionCallArgumentsDoneEvent(event)) {
							if (currentItemType === 'function_call' && currentBlock?.type === 'toolCall') {
								currentBlock.partialJson = event.arguments;
								currentBlock.arguments = parseStreamingJson(event.arguments);
							}
						} else if (isResponseOutputItemDoneEvent(event)) {
							const item = event.item;

							if (item.type === 'reasoning' && currentBlock?.type === 'thinking') {
								const summary = (item as unknown as { summary?: { text: string }[] }).summary;
								currentBlock.thinking = summary?.map((s) => s.text).join('\n\n') || '';
								stream.push({
									type: 'thinking_end',
									contentIndex: blockIndex(),
									content: currentBlock.thinking,
									partial: output,
								});
								currentBlock = null;
								currentItemType = null;
							} else if (item.type === 'message' && currentBlock?.type === 'text') {
								stream.push({
									type: 'text_end',
									contentIndex: blockIndex(),
									content: currentBlock.text,
									partial: output,
								});
								currentBlock = null;
								currentItemType = null;
							} else if (item.type === 'function_call') {
								const toolCall: ToolCall = {
									type: 'toolCall',
									id: `${item.call_id || ''}|${item.id || ''}`,
									name: item.name || '',
									arguments: parseStreamingJson(item.arguments || '{}'),
								};
								currentBlock = null;
								currentItemType = null;
								stream.push({ type: 'toolcall_end', contentIndex: blockIndex(), toolCall, partial: output });
							}
						} else if (isResponseCompletedEvent(event)) {
							const response = event.response;
							if (response?.id) {
								output.responseId = response.id;
							}
							if (response?.usage) {
								const cachedTokens = response.usage.input_tokens_details?.cached_tokens || 0;
								const inputTokens = response.usage.input_tokens || 0;
								output.usage = {
									input: inputTokens,
									output: response.usage.output_tokens || 0,
									cacheRead: cachedTokens,
									cacheWrite: 0,
									inputUncached: Math.max(0, inputTokens - cachedTokens),
									totalTokens: response.usage.total_tokens || 0,
								};
							}
							output.stopReason = mapStopReason(response?.status);
							if (output.content.some((b) => b.type === 'toolCall') && output.stopReason === 'stop') {
								output.stopReason = 'toolUse';
							}
						} else if (isResponseFailedEvent(event)) {
							throw new Error(event.response?.error?.message || 'Response failed');
						} else if (isResponseErrorEvent(event)) {
							throw new Error(event.message || 'Unknown error');
						}
					}

					if (options?.signal?.aborted) {
						throw new Error('Request was aborted');
					}

					output.usage.cost = calculateUsageCost(model, output.usage);
					stream.push({ type: 'done', reason: output.stopReason, message: output });
					stream.end();
				} catch (error) {
					output.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
					const details = normalizeProviderError(error, { aborted: output.stopReason === 'aborted' });
					output.errorMessage = details.message;
					output.metadata = { ...output.metadata, error: details };
					output.usage.cost = calculateUsageCost(model, output.usage);
					stream.push({ type: 'error', reason: output.stopReason, error: output });
					stream.end();
				}
			};

			run();
			return stream;
		},
	};
}

function isResponseCreatedEvent(e: ResponseStreamEvent): e is ResponseCreatedEvent {
	return e.type === 'response.created';
}
function isResponseOutputItemAddedEvent(e: ResponseStreamEvent): e is ResponseOutputItemAddedEvent {
	return e.type === 'response.output_item.added';
}
function isResponseReasoningTextDeltaEvent(e: ResponseStreamEvent): e is ResponseReasoningTextDeltaEvent {
	return e.type === 'response.reasoning_text.delta';
}
function isResponseTextDeltaEvent(e: ResponseStreamEvent): e is ResponseTextDeltaEvent {
	return e.type === 'response.output_text.delta';
}
function isResponseFunctionCallArgumentsDeltaEvent(
	e: ResponseStreamEvent,
): e is ResponseFunctionCallArgumentsDeltaEvent {
	return e.type === 'response.function_call_arguments.delta';
}
function isResponseFunctionCallArgumentsDoneEvent(e: ResponseStreamEvent): e is ResponseFunctionCallArgumentsDoneEvent {
	return e.type === 'response.function_call_arguments.done';
}
function isResponseOutputItemDoneEvent(e: ResponseStreamEvent): e is ResponseOutputItemDoneEvent {
	return e.type === 'response.output_item.done';
}
function isResponseCompletedEvent(e: ResponseStreamEvent): e is ResponseCompletedEvent {
	return e.type === 'response.completed';
}
function isResponseFailedEvent(e: ResponseStreamEvent): e is ResponseFailedEvent {
	return e.type === 'response.failed';
}
function isResponseErrorEvent(e: ResponseStreamEvent): e is ResponseErrorEvent {
	return e.type === 'error';
}

/**
 * Lower ContextMessages into OpenAI Responses developer input items to be
 * inserted immediately before the latest user input message. Returns a new
 * array; never mutates the input.
 */
export function lowerOpenAIResponsesContextMessages(
	contextMessages: readonly import('../types.js').ContextMessage[],
): unknown[] {
	if (contextMessages.length === 0) return [];
	return contextMessages.map((cm) => ({
		role: 'developer' as const,
		content: sanitizeSurrogates(cm.content),
	}));
}

export function convertResponsesMessages(model: Model, context: Context): unknown[] {
	const messages: unknown[] = [];

	const systemText = context.systemPrompt ?? '';
	if (systemText) {
		messages.push({
			role: model.reasoning ? 'developer' : 'system',
			content: sanitizeSurrogates(systemText),
		});
	}

	// `function_call_output.output` is a string, so tool-result images ride in one
	// user turn emitted after the whole run of consecutive tool results —
	// inserting them between outputs would break function_call adjacency.
	const pendingImages: ImageContent[] = [];
	const flushToolResultImages = (): void => {
		if (pendingImages.length === 0) return;
		messages.push({
			role: 'user',
			content: [
				{ type: 'input_text' as const, text: TOOL_RESULT_IMAGE_NOTE },
				...pendingImages.map((image) => ({
					type: 'input_image' as const,
					image_url: imageDataUrl(image),
				})),
			],
		});
		pendingImages.length = 0;
	};

	for (const msg of context.messages) {
		if (msg.role !== 'toolResult') flushToolResultImages();
		if (msg.role === 'user') {
			if (typeof msg.content === 'string') {
				messages.push({
					role: 'user',
					content: [{ type: 'input_text', text: sanitizeSurrogates(msg.content) }],
				});
			} else {
				const content = msg.content.flatMap((item) => {
					if (item.type === 'text') {
						return [{ type: 'input_text' as const, text: sanitizeSurrogates(item.text) }];
					}
					if (item.type === 'image') {
						return [{
							type: 'input_image' as const,
							image_url: `data:${item.mimeType};base64,${item.data}`,
						}];
					}
					if (item.type === 'file') {
						const file = item as FileContent;
						const header = fileAttachmentHeader(file);
						if (file.mime.startsWith('image/')) {
							return [
								{ type: 'input_text' as const, text: sanitizeSurrogates(header) },
								{
									type: 'input_image' as const,
									image_url: file.url,
								},
							];
						}
						if (isTextFile(file)) {
							const text = Buffer.from(extractBase64FromDataUrl(file.url), 'base64').toString('utf-8');
							return [{ type: 'input_text' as const, text: sanitizeSurrogates(`${header}\n\n${text}`) }];
						}
						return [{ type: 'input_text' as const, text: sanitizeSurrogates(`${header}\n\nThis file type is not parsed by the provider serializer. If local file tools are available, inspect the path above directly.`) }];
					}
					return [{ type: 'input_text' as const, text: '' }];
				});
				messages.push({ role: 'user', content });
			}
		} else if (msg.role === 'assistant') {
			const textBlocks = msg.content.filter((b) => b.type === 'text') as TextContent[];
			if (textBlocks.length > 0) {
				messages.push({
					type: 'message',
					role: 'assistant',
					content: textBlocks.map((b) => ({ type: 'output_text' as const, text: sanitizeSurrogates(b.text) })),
				});
			}
			for (const block of msg.content) {
				if (block.type === 'thinking' && !(block as ThinkingContent).redacted) {
					messages.push({
						type: 'reasoning',
						summary: [{ type: 'summary_text' as const, text: (block as ThinkingContent).thinking }],
					});
				} else if (block.type === 'toolCall') {
					const tc = block as ToolCall;
					messages.push({
						type: 'function_call',
						call_id: tc.id.split('|')[0] || tc.id,
						name: tc.name,
						arguments: JSON.stringify(tc.arguments),
					});
				}
			}
		} else if (msg.role === 'toolResult') {
			messages.push({
				type: 'function_call_output',
				call_id: msg.toolCallId.split('|')[0] || msg.toolCallId,
				output: sanitizeSurrogates(toolResultText(msg.content) || '(no result)'),
			});
			pendingImages.push(...toolResultImages(msg.content));
		}
	}

	// Insert developer context messages immediately before the latest user input
	const contextItems = lowerOpenAIResponsesContextMessages(context.contextMessages ?? []);
	if (contextItems.length > 0) {
		let lastUserIdx = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i] as Record<string, unknown>;
			if (m.role === 'user') {
				lastUserIdx = i;
				break;
			}
		}
		if (lastUserIdx >= 0) {
			messages.splice(lastUserIdx, 0, ...contextItems);
		} else {
			// No user message — developer items go at the end after system
			messages.push(...contextItems);
		}
	}

	flushToolResultImages();

	return messages;
}

function mapStopReason(status: string | undefined): 'stop' | 'length' | 'toolUse' | 'error' | 'aborted' {
	if (!status) return 'stop';
	switch (status) {
		case 'completed':
			return 'stop';
		case 'incomplete':
			return 'length';
		case 'failed':
		case 'cancelled':
			return 'error';
		default:
			return 'stop';
	}
}
