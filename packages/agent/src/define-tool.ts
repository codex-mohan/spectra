import type { TextContent, ImageContent } from '@mohanscodex/spectra-ai';
import type { AgentTool, ToolResult, ToolUpdateCallback } from './types.js';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Values a tool may return: the transport shape, plain text, or structured data. */
export type ToolReturn<TDetails = unknown> = ToolResult<TDetails> | string | Record<string, unknown>;

function isToolResult<TDetails>(value: ToolReturn<TDetails>): value is ToolResult<TDetails> {
	if (typeof value !== 'object' || value === null || !('content' in value) || !Array.isArray(value.content)) return false;
	return value.content.every((block: unknown) => typeof block === 'object' && block !== null && 'type' in block);
}

function normalizeToolResult<TDetails>(
	value: ToolReturn<TDetails>,
	output: { toolName: string; schema?: z.ZodType<TDetails>; validation: 'strict' | 'warn' },
): ToolResult<TDetails> {
	if (typeof value === 'string') return textResult<TDetails>(value);
	if (isToolResult(value)) {
		if (!output.schema || value.details === undefined) return value;
		const parsed = output.schema.safeParse(value.details);
		if (!parsed.success) {
			if (output.validation !== 'strict') return value;
			return errorResult<TDetails>(`Invalid output for tool "${output.toolName}": ${parsed.error.message}`);
		}
		return { ...value, details: parsed.data };
	}
	let data: unknown = value;
	if (output.schema) {
		const parsed = output.schema.safeParse(value);
		if (!parsed.success) {
			const message = `Invalid output for tool "${output.toolName}": ${parsed.error.message}`;
			if (output.validation === 'strict') return errorResult<TDetails>(message);
		} else {
			data = parsed.data;
		}
	}
	return {
		content: [{ type: 'text', text: JSON.stringify(data) ?? String(data) } as TextContent],
		// Structured returns are surfaced to app-side consumers; the generic is the caller's declared detail type.
		details: data as TDetails,
	};
}

function applyModelOutput<TDetails, TArgs>(
	result: ToolResult<TDetails>,
	mapper: ToolModelOutputMapper<TDetails, TArgs> | undefined,
	context: { toolCallId: string; args: TArgs },
): ToolResult<TDetails> {
	if (!mapper) return result;
	const mapped = mapper({ ...context, result });
	if (typeof mapped === 'string') {
		return { ...result, content: textResult(mapped).content };
	}
	if (isToolResult(mapped)) {
		return { ...result, content: mapped.content, ...(mapped.isError !== undefined ? { isError: mapped.isError } : {}) };
	}
	return { ...result, content: textResult(JSON.stringify(mapped) ?? String(mapped)).content };
}

export type ToolModelOutputMapper<TDetails, TArgs = Record<string, unknown>> = (context: {
	toolCallId: string;
	args: TArgs;
	result: ToolResult<TDetails>;
}) => ToolReturn<unknown>;

export function defineTool<T extends z.ZodType, TDetails = unknown>(schema: {
	name: string;
	label?: string;
	description: string;
	parameters: T;
	/** Validate a structured object return before it reaches the model. */
	outputSchema?: z.ZodType<TDetails>;
	/** `strict` (default) returns an error result on mismatch; `warn` keeps the real result. */
	outputValidation?: 'strict' | 'warn';
	/** Map the app-facing result to the content the model receives. */
	toModelOutput?: ToolModelOutputMapper<TDetails, z.infer<T>>;
	promptGuidelines?: string[];
	execute: (
		args: z.infer<T>,
		context: {
			toolCallId: string;
			signal?: AbortSignal;
			onUpdate?: ToolUpdateCallback<TDetails>;
			sessionId?: string;
		},
	) => Promise<ToolReturn<TDetails>>;
}): AgentTool<TDetails> {
	const jsonSchema = zodToJsonSchema(schema.parameters, {
		target: 'openApi3',
	}) as Record<string, unknown>;

	return {
		name: schema.name,
		label: schema.label,
		description: schema.description,
		parameters: jsonSchema,
		promptGuidelines: schema.promptGuidelines,
		prepareArguments: (args: unknown): Record<string, unknown> => {
			const result = schema.parameters.safeParse(args);
			if (!result.success) {
				throw new Error(`Invalid arguments for tool "${schema.name}": ${result.error.message}`);
			}
			return result.data as Record<string, unknown>;
		},
		execute: async (
			toolCallId: string,
			args: Record<string, unknown>,
			signal?: AbortSignal,
			onUpdate?: ToolUpdateCallback<TDetails>,
			context?: { sessionId?: string },
		) => {
			const result = await schema.execute(args as z.infer<T>, {
				toolCallId,
				signal,
				onUpdate,
				...(context?.sessionId ? { sessionId: context.sessionId } : {}),
			});
			const normalized = normalizeToolResult(result, {
				toolName: schema.name,
				schema: schema.outputSchema,
				validation: schema.outputValidation ?? 'strict',
			});
			return applyModelOutput(normalized, schema.toModelOutput, { toolCallId, args: args as z.infer<T> });
		},
	};
}

export function textResult<TDetails = unknown>(text: string): ToolResult<TDetails> {
	return { content: [{ type: 'text', text } as TextContent] };
}

export function errorResult<TDetails = unknown>(message: string): ToolResult<TDetails> {
	return {
		content: [{ type: 'text', text: message } as TextContent],
		isError: true,
	};
}
