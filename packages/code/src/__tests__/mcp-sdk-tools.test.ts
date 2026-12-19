import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
	toolsFromMcp,
	type McpToolClient,
	type ToolResult,
} from '@mohanscodex/spectra-agent';

function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 3000);
		promise.then(
			value => {
				clearTimeout(timer);
				resolve(value);
			},
			error => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function sdkClient(client: Client): McpToolClient {
	return {
		async listTools(signal) {
			const result = await client.listTools(undefined, signal ? { signal } : undefined);
			return {
				tools: result.tools.map(tool => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema as Record<string, unknown>,
				})),
			};
		},
		async callTool(request, signal) {
			const result = await client.callTool(
				request,
				undefined,
				signal ? { signal } : undefined,
			);
			const content: ToolResult['content'] = [];
			for (const block of result.content) {
				if (block.type === 'text') {
					content.push({ type: 'text', text: block.text });
				} else if (block.type === 'image') {
					content.push({ type: 'image', data: block.data, mimeType: block.mimeType });
				}
			}
			if (!content.length) content.push({ type: 'text', text: '' });
			return {
				content,
				...(result.isError === true ? { isError: true } : {}),
			};
		},
	};
}

describe('SDK MCP tool adapter over a real MCP transport', () => {
	it('preserves schemas, gates approval and cancels delegated calls', async () => {
		const echoSchema = {
			type: 'object',
			properties: { text: { type: 'string' } },
			required: ['text'],
		};
		const server = new Server(
			{ name: 'spectra-mcp-fixture', version: '1.0.0' },
			{ capabilities: { tools: {} } },
		);
		let calls = 0;
		let markSlowStarted!: () => void;
		let markSlowCancelled!: () => void;
		const slowStarted = new Promise<void>(resolve => {
			markSlowStarted = resolve;
		});
		const slowCancelled = new Promise<void>(resolve => {
			markSlowCancelled = resolve;
		});

		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{ name: 'echo', description: 'Echo text', inputSchema: echoSchema },
				{
					name: 'slow',
					description: 'Wait until cancelled',
					inputSchema: { type: 'object', properties: {} },
				},
			],
		}));
		server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
			calls += 1;
			if (request.params.name === 'slow') {
				markSlowStarted();
				await new Promise<void>(resolve => {
					if (extra.signal.aborted) {
						markSlowCancelled();
						resolve();
						return;
					}
					extra.signal.addEventListener('abort', () => {
						markSlowCancelled();
						resolve();
					}, { once: true });
				});
				return { content: [{ type: 'text', text: 'cancelled' }] };
			}
			const text = request.params.arguments?.text;
			return { content: [{ type: 'text', text: `echo:${String(text)}` }] };
		});

		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const client = new Client(
			{ name: 'spectra-contract-test', version: '1.0.0' },
			{ capabilities: {} },
		);
		await Promise.all([
			server.connect(serverTransport),
			client.connect(clientTransport),
		]);

		try {
			const trace: string[] = [];
			const tools = await toolsFromMcp(sdkClient(client), {
				prefix: 'remote_',
				policy: {
					middleware: [async (call, next) => {
						trace.push(`before:${call.name}`);
						const result = await next();
						trace.push(`after:${call.name}`);
						return result;
					}],
					approve: call => call.sessionId === 'approved' ? true : 'human approval required',
				},
			});
			expect(tools.map(tool => tool.name)).toEqual(['remote_echo', 'remote_slow']);
			expect(tools[0]?.parameters).toEqual(echoSchema);

			const echo = tools[0]!;
			const denied = await echo.execute(
				'call-denied',
				{ text: 'blocked' },
				undefined,
				undefined,
				{ sessionId: 'unattended' },
			);
			expect(denied).toMatchObject({
				denied: true,
				isError: true,
				content: [{ type: 'text', text: 'human approval required' }],
			});
			expect(calls).toBe(0);

			const approved = await echo.execute(
				'call-approved',
				{ text: 'hello' },
				undefined,
				undefined,
				{ sessionId: 'approved' },
			);
			expect(approved).toMatchObject({
				content: [{ type: 'text', text: 'echo:hello' }],
			});
			expect(calls).toBe(1);

			const slow = tools.find(tool => tool.name === 'remote_slow')!;
			const controller = new AbortController();
			const pending = slow.execute(
				'call-slow',
				{},
				controller.signal,
				undefined,
				{ sessionId: 'approved' },
			);
			const rejected = expect(pending).rejects.toThrow();
			await withDeadline(slowStarted, 'slow tool start');
			controller.abort(new DOMException('benchmark cancelled', 'AbortError'));
			await rejected;
			await withDeadline(slowCancelled, 'MCP cancellation notification');
			expect(calls).toBe(2);
			expect(trace).toEqual([
				'before:remote_echo',
				'after:remote_echo',
				'before:remote_echo',
				'after:remote_echo',
				'before:remote_slow',
			]);
		} finally {
			await Promise.allSettled([client.close(), server.close()]);
		}
	});
});
