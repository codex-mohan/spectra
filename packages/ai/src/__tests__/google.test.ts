import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Context, Message } from '../types.js';
import { convertGoogleMessages, convertGoogleTools, createGoogleProvider, createGoogleVertexProvider } from '../providers/google.js';

async function fakeGoogle(frames: unknown[]): Promise<{
	baseUrl: string;
	requests: Array<{ url: string; headers: Record<string, unknown>; body: Record<string, unknown> }>;
	close: () => Promise<void>;
}> {
	const requests: Array<{ url: string; headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const raw = Buffer.concat(chunks).toString('utf8');
		requests.push({
			url: req.url ?? '',
			headers: req.headers,
			body: raw ? JSON.parse(raw) : {},
		});
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const frame of frames)
			res.write(`data: ${JSON.stringify(frame)}\r\n\r\n`);
		res.end();
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		async close() {
			const closed = once(server as Server, 'close');
			server.close();
			await closed;
		},
	};
}

const model = {
	id: 'gemini-3.1-pro-preview',
	name: 'Gemini 3.1 Pro Preview',
	provider: 'google',
	api: 'google-generative-ai',
};

const context: Context = {
	systemPrompt: 'Be exact.',
	messages: [{ role: 'user', content: 'Hi', timestamp: 1 }],
	tools: [
		{
			name: 'lookup',
			description: 'Look up a value',
			parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
		},
	],
};

afterEach(() => {
	delete process.env.GOOGLE_API_KEY;
	delete process.env.GEMINI_API_KEY;
	delete process.env.GOOGLE_VERTEX_ACCESS_TOKEN;
	delete process.env.GOOGLE_ACCESS_TOKEN;
	delete process.env.GOOGLE_VERTEX_PROJECT;
	delete process.env.GOOGLE_CLOUD_PROJECT;
	delete process.env.GOOGLE_VERTEX_LOCATION;
	delete process.env.GOOGLE_CLOUD_LOCATION;
});

describe('native Gemini provider', () => {
	it('streams thinking, text and tool calls with usage and request lowering', async () => {
		const google = await fakeGoogle([
			{
				candidates: [
					{
						content: {
							role: 'model',
							parts: [{ text: 'planning', thought: true, thoughtSignature: 'c2ln' }],
						},
					},
				],
			},
			{
				candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }],
			},
			{
				candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }] } }],
			},
			{
				candidates: [
					{
						content: {
							role: 'model',
							parts: [{ functionCall: { id: 'call-1', name: 'lookup', args: { q: 'x' } } }],
						},
						finishReason: 'STOP',
					},
				],
				usageMetadata: {
					promptTokenCount: 30,
					cachedContentTokenCount: 10,
					candidatesTokenCount: 8,
					thoughtsTokenCount: 4,
					totalTokenCount: 42,
				},
				responseId: 'resp-1',
			},
		]);
		try {
			const events = [];
			for await (const event of createGoogleProvider().stream(
				{ ...model, baseUrl: `${google.baseUrl}/v1beta` },
				context,
				{ apiKey: 'key-1', maxTokens: 99, temperature: 0.2, thinkingEffort: 'medium' },
			))
				events.push(event);
			const done = events.find((event) => event.type === 'done');
			expect(done?.type).toBe('done');
			if (done?.type !== 'done') throw new Error('missing done');
			expect(done.reason).toBe('toolUse');
			expect(done.message.responseId).toBe('resp-1');
			expect(done.message.usage).toMatchObject({
				input: 20,
				output: 12,
				cacheRead: 10,
				totalTokens: 42,
			});
			expect(events.filter((event) => event.type === 'text_delta').map((event) => event.delta)).toEqual(['Hel', 'lo']);
			expect(events.some((event) => event.type === 'thinking_delta')).toBe(true);
			const toolCall = events.find((event) => event.type === 'toolcall_end');
			expect(toolCall && toolCall.type === 'toolcall_end' ? toolCall.toolCall : undefined).toMatchObject({
				id: 'call-1',
				name: 'lookup',
				arguments: { q: 'x' },
			});
			const request = google.requests[0];
			expect(request.headers['x-goog-api-key']).toBe('key-1');
			expect(request.url).toBe(
				'/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse',
			);
			expect(request.body).toMatchObject({
				systemInstruction: { parts: [{ text: 'Be exact.' }] },
				generationConfig: {
					maxOutputTokens: 99,
					temperature: 0.2,
					thinkingConfig: { thinkingBudget: 4096 },
				},
			});
			expect((request.body.tools as Array<{ functionDeclarations: unknown[] }>)[0].functionDeclarations[0]).toMatchObject({
				name: 'lookup',
				parametersJsonSchema: context.tools?.[0].parameters,
			});
			expect((request.body.contents as Array<{ role: string }>)[0].role).toBe('user');
		} finally {
			await google.close();
		}
	});

	it('reports a missing API key as a stream error', async () => {
		const stream = createGoogleProvider().stream(model, context);
		const message = await stream.result();
		expect(message.stopReason).toBe('error');
		expect(message.errorMessage).toMatch(/GOOGLE_API_KEY|GEMINI_API_KEY/);
	});

	it('lowers tool results, images and developer context', () => {
		const toolCall = {
			type: 'toolCall' as const,
			id: 'call-1',
			name: 'lookup',
			arguments: { q: 'x' },
		};
		const messages: Message[] = [
			{ role: 'user', content: 'Hi', timestamp: 1 },
			{ role: 'assistant', content: [toolCall], provider: 'google', model: model.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason: 'toolUse', timestamp: 2 },
			{
				role: 'toolResult',
				toolCallId: 'call-1',
				toolName: 'lookup',
				content: [{ type: 'text', text: 'result' }],
				isError: false,
				timestamp: 3,
			},
			{
				role: 'toolResult',
				toolCallId: 'call-2',
				toolName: 'lookup',
				content: [{ type: 'text', text: 'second' }],
				isError: true,
				timestamp: 4,
			},
			{
				role: 'user',
				content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
				timestamp: 5,
			},
		];
		const contents = convertGoogleMessages({ messages, contextMessages: [{ role: 'developer', content: 'Prefer units.' }] });
		expect(contents[0].role).toBe('user');
		expect(contents[1]).toMatchObject({ role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } } }] });
		expect(contents[2]).toMatchObject({
			role: 'user',
			parts: [
				{ functionResponse: { name: 'lookup', response: { output: 'result' } } },
				{ functionResponse: { name: 'lookup', response: { error: 'second' } } },
			],
		});
		expect(contents[3]).toMatchObject({
			role: 'user',
			parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
		});
		expect(convertGoogleTools(context.tools)?.[0].functionDeclarations[0]).toMatchObject({ name: 'lookup' });
	});

	it('discovers Generative Language models from the allowlisted endpoint', async () => {
		const requests: Array<{ url: string; headers: Record<string, unknown> }> = [];
		const server = createServer((req, res) => {
			requests.push({ url: req.url ?? '', headers: req.headers });
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					models: [
						{ name: 'models/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro', inputTokenLimit: 100, outputTokenLimit: 20, supportedGenerationMethods: ['generateContent'] },
						{ name: 'models/embedding-1', supportedGenerationMethods: ['embedContent'] },
					],
				}),
			);
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		try {
			const outcome = await createGoogleProvider().discoverModels({
				apiKey: 'key-1',
				baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`,
			});
			expect(outcome).toMatchObject({
				models: [{ id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', contextWindow: 100, maxTokens: 20 }],
			});
			expect(requests[0].headers['x-goog-api-key']).toBe('key-1');
		} finally {
			const closed = once(server, 'close');
			server.close();
			await closed;
		}
	});
});

describe('Google Vertex provider', () => {
	it('streams through the project/location endpoint with a bearer token', async () => {
		process.env.GOOGLE_VERTEX_PROJECT = 'project-1';
		process.env.GOOGLE_VERTEX_LOCATION = 'europe-west4';
		process.env.GOOGLE_VERTEX_ACCESS_TOKEN = 'token-1';
		const google = await fakeGoogle([
			{
				candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
				usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
			},
		]);
		try {
			const message = await createGoogleVertexProvider()
				.stream(
					{ ...model, provider: 'google-vertex', api: 'google-vertex', baseUrl: google.baseUrl },
					context,
				)
				.result();
			expect(message.stopReason).toBe('stop');
			expect(message.content).toEqual([{ type: 'text', text: 'ok' }]);
			expect(google.requests[0].url).toBe(
				'/v1/projects/project-1/locations/europe-west4/publishers/google/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse',
			);
			expect(google.requests[0].headers.authorization).toBe('Bearer token-1');
		} finally {
			await google.close();
		}
	});

	it('requires a project before contacting Vertex', async () => {
		process.env.GOOGLE_VERTEX_ACCESS_TOKEN = 'token-1';
		const message = await createGoogleVertexProvider()
			.stream({ ...model, provider: 'google-vertex', api: 'google-vertex' }, context)
			.result();
		expect(message.stopReason).toBe('error');
		expect(message.errorMessage).toMatch(/GOOGLE_VERTEX_PROJECT/);
	});
});
