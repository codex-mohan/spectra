import type { StreamOptions } from '@mohanscodex/spectra-ai';
import type { ZodType } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Keywords OpenAI strict mode does not support; local Zod validation still enforces them. */
const STRIPPED_KEYWORDS = [
	'default',
	'format',
	'examples',
	'$schema',
	'$id',
	'minLength',
	'maxLength',
	'pattern',
	'minimum',
	'maximum',
	'exclusiveMinimum',
	'exclusiveMaximum',
	'multipleOf',
	'minItems',
	'maxItems',
	'uniqueItems',
	'minProperties',
	'maxProperties',
	'minContains',
	'maxContains',
];

export type StrictJsonSchemaResult =
	| { schema: Record<string, unknown> }
	| { error: string };

export type StrictResponseFormat = Extract<NonNullable<StreamOptions['responseFormat']>, { type: 'json_schema' }>;

const OPENAI_PROVIDERS = new Set(['openai', 'openai-completions', 'openai-responses']);

function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeNode(node: Record<string, unknown>, path: string): string | undefined {
	if ('$ref' in node) return `${path}: $ref is not supported in strict mode`;
	for (const keyword of ['oneOf', 'allOf', 'not', 'if', 'then', 'else']) {
		if (keyword in node) return `${path}: ${keyword} is not supported in strict mode`;
	}
	for (const keyword of STRIPPED_KEYWORDS) delete node[keyword];

	if (Array.isArray(node.anyOf)) {
		for (const [index, branch] of node.anyOf.entries()) {
			if (!isSchemaObject(branch)) return `${path}.anyOf[${index}]: expected a schema object`;
			const failure = normalizeNode(branch, `${path}.anyOf[${index}]`);
			if (failure) return failure;
		}
	}

	if (node.nullable === true) {
		delete node.nullable;
		const type = node.type;
		if (typeof type === 'string') node.type = [type, 'null'];
		else if (Array.isArray(type) && !type.includes('null')) node.type = [...type, 'null'];
		else if (type === undefined) return `${path}: nullable without a type is not supported in strict mode`;
	}

	const properties = node.properties;
	if (properties !== undefined) {
		if (!isSchemaObject(properties)) return `${path}: properties must be an object`;
		const required = Array.isArray(node.required)
			? node.required.filter((entry): entry is string => typeof entry === 'string')
			: [];
		for (const key of Object.keys(properties)) {
			if (!required.includes(key)) {
				return `${path}.${key}: optional properties are not supported in strict mode; make it required or use .nullable()`;
			}
			const child = properties[key];
			if (!isSchemaObject(child)) return `${path}.${key}: expected a schema object`;
			const failure = normalizeNode(child, `${path}.${key}`);
			if (failure) return failure;
		}
		for (const key of required) {
			if (!(key in properties)) return `${path}.required: "${key}" is not declared in properties`;
		}
		if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
			return `${path}: additionalProperties must be false in strict mode`;
		}
		node.required = Object.keys(properties);
		node.additionalProperties = false;
	} else if (node.type === 'object') {
		return `${path}: object schemas require properties in strict mode`;
	}

	if (node.items !== undefined) {
		if (Array.isArray(node.items)) return `${path}: tuple arrays are not supported in strict mode`;
		if (!isSchemaObject(node.items)) return `${path}.items: expected a schema object`;
		const failure = normalizeNode(node.items, `${path}.items`);
		if (failure) return failure;
	}

	return undefined;
}

/**
 * Convert a Zod-generated JSON Schema into the subset accepted by OpenAI strict
 * structured outputs. Local Zod validation remains authoritative for constraints
 * that are stripped from the wire schema.
 */
export function toStrictJsonSchema(input: Record<string, unknown>): StrictJsonSchemaResult {
	const schema = structuredClone(input);
	if (schema.type !== 'object' || !isSchemaObject(schema.properties)) {
		return { error: 'strict mode requires an object schema with properties at the root' };
	}
	const failure = normalizeNode(schema, 'root');
	return failure ? { error: failure } : { schema };
}

/**
 * Build the provider `responseFormat` for a structured request. Strict mode is
 * only offered by OpenAI-family transports and fails loudly when the schema is
 * outside the supported subset.
 */
export function buildResponseFormat(
	provider: string,
	schema: ZodType,
	strict: boolean,
): StrictResponseFormat | undefined {
	if (!OPENAI_PROVIDERS.has(provider)) return undefined;
	const jsonSchema = zodToJsonSchema(schema, { target: 'openApi3' }) as Record<string, unknown>;
	if (!strict) return { type: 'json_schema', name: 'response', schema: jsonSchema };
	const normalized = toStrictJsonSchema(jsonSchema);
	if ('error' in normalized) {
		throw new Error(`Strict JSON schema unavailable: ${normalized.error}`);
	}
	return { type: 'json_schema', name: 'response', schema: normalized.schema, strict: true };
}
