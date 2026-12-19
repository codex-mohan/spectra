import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool, textResult } from '../define-tool.js';
import { composeMiddleware, ToolRegistry, toolsFromMcp, uniqueTools, withToolPolicy } from '../tool-policy.js';
import type { AgentTool, ToolResult } from '../types.js';

function example(name = 'read'): AgentTool {
	return { name, description: 'Read a document', parameters: { type: 'object' }, execute: vi.fn(async () => textResult('ok')) };
}

describe('tool policy', () => {
	it('composes request and response hooks independently across concurrent calls', async () => {
		const run = composeMiddleware<number, number>([
			async (input, next) => input < 0 ? 0 : 1 + await next(),
		], async input => input * 2);
		expect(await Promise.all([run(-1), run(2), run(3)])).toEqual([0, 5, 7]);
	});

	it('validates input and output using the original typed tool contract', async () => {
		const handler = vi.fn(async () => ({ count: -1 }));
		const tool = withToolPolicy(defineTool({
			name: 'counter', description: 'Count',
			parameters: z.object({ value: z.number().int() }),
			outputSchema: z.object({ count: z.number().positive() }),
			execute: handler,
		}), { approve: () => true });
		expect(() => tool.prepareArguments!({ value: 'bad' })).toThrow('Invalid arguments');
		expect(handler).not.toHaveBeenCalled();
		const result = await tool.execute('test', tool.prepareArguments!({ value: 2 }));
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain('Invalid output');
	});

	it('runs middleware in order and authorizes immediately before execution', async () => {
		const order: string[] = [];
		const tool = withToolPolicy(example(), {
			middleware: ['first', 'second'].map(name => async (_call, next) => {
				order.push(name);
				const result = await next();
				order.push('/' + name);
				return result;
			}),
			approve: call => { order.push(call.sessionId!); return true; },
		});
		expect(await tool.execute('test', {}, undefined, undefined, { sessionId: 'auth' })).toEqual(textResult('ok'));
		expect(order).toEqual(['first', 'second', 'auth', '/second', '/first']);
	});

	it('cannot duplicate a side effect via middleware reentry', async () => {
		const base = example();
		const tool = withToolPolicy(base, { middleware: [async (_call, next) => { await next(); return next(); }] });
		await expect(tool.execute('call', {})).rejects.toThrow('next twice');
		expect(base.execute).toHaveBeenCalledTimes(1);
	});

	it('denies before local or sandbox effects and respects cancellation during approval', async () => {
		const base = example();
		const sandbox = { execute: vi.fn(async () => textResult('isolated')) };
		const denied = withToolPolicy(base, { approve: async () => 'Blocked by role', sandbox });
		expect(await denied.execute('call', {})).toEqual({ isError: true, denied: true, content: [{ type: 'text', text: 'Blocked by role' }] });
		const controller = new AbortController();
		const cancelled = withToolPolicy(base, { approve: () => { controller.abort(); return true; }, sandbox });
		await expect(cancelled.execute('call', {}, controller.signal)).rejects.toThrow();
		expect(sandbox.execute).not.toHaveBeenCalled();
		expect(await withToolPolicy(base, { sandbox }).execute('call', {})).toEqual(textResult('isolated'));
		expect(base.execute).not.toHaveBeenCalled();
	});

	it('preserves inherited approval and forbids replacing a guarded executor with a sandbox', async () => {
		const base = example();
		const parent = withToolPolicy(base, { approve: () => false });
		const child = withToolPolicy(parent, { approve: () => true });
		expect((await child.execute('call', {})).isError).toBe(true);
		expect(() => withToolPolicy({ ...parent }, { sandbox: { execute: async () => textResult('unused') } })).toThrow('innermost');
		expect(base.execute).not.toHaveBeenCalled();
	});

	it('bounds streamed and final content without splitting UTF-8 or corrupting app metadata', async () => {
		const original: ToolResult = { ...textResult('\u{1F680}'.repeat(8)), details: { count: 8 } };
		const tool = withToolPolicy({ ...example(), execute: async (_id, _args, _signal, update) => {
			update?.(original);
			return original;
		} }, { maxOutputBytes: 18 });
		const updates: ToolResult[] = [];
		const result = await tool.execute('test', {}, undefined, value => updates.push(value));
		expect(updates).toEqual([result]);
		expect(result.content.map(b => b.type === 'text' && b.text).join('')).toBe('\u{1F680}[truncated]');
		expect(result.details).toEqual(original.details);
		expect(original.content).toHaveLength(1);
		expect(() => withToolPolicy(example(), { maxOutputBytes: -1 })).toThrow();
	});
});

describe('dynamic tools', () => {
	it('uses explicit first-wins deduplication or strict registry collision checks', () => {
		const first = example();
		expect(uniqueTools([first, example('READ')])).toEqual([first]);
		expect(() => new ToolRegistry([first, example('READ')])).toThrow('Duplicate');
	});

	it('discovers without loading, shares concurrent loads and retries failed loads', async () => {
		const tool = example();
		const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(tool);
		const registry = new ToolRegistry([example('write')]).registerLazy({ name: 'read', description: 'Inspect files', load });
		expect(registry.discover('inspect FILES')).toEqual([{ name: 'read', description: 'Inspect files' }]);
		expect(load).not.toHaveBeenCalled();
		await expect(registry.load('read')).rejects.toThrow('offline');
		const [selected, loaded] = await Promise.all([registry.resolve(['read', 'READ']), registry.load('Read')]);
		expect(selected).toEqual([loaded]);
		expect(load).toHaveBeenCalledTimes(2);
		await expect(registry.load('unknown')).rejects.toThrow('Unknown tool');
	});

	it('preserves MCP schema constraints, namespacing, approval and abort signals', async () => {
		const inputSchema = { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } } } };
		const client = {
			listTools: async () => ({ tools: [{ name: 'inspect', inputSchema }] }),
			callTool: vi.fn(async () => textResult('done')),
		};
		const [tool] = await toolsFromMcp(client, { prefix: 'docs_', policy: { approve: call => !!call.sessionId } });
		expect(tool.name).toBe('docs_inspect');
		expect(tool.parameters).toEqual(inputSchema);
		expect((await tool.execute('test', {})).isError).toBe(true);
		expect(client.callTool).not.toHaveBeenCalled();
		const signal = new AbortController().signal;
		await tool.execute('test', { ids: [1] }, signal, undefined, { sessionId: 'test' });
		expect(client.callTool).toHaveBeenCalledWith({ name: 'inspect', arguments: { ids: [1] } }, signal);
	});

	it('forwards discovery cancellation and skips listing after an earlier abort', async () => {
		const inputSchema = { type: 'object' };
		const listTools = vi.fn(async (_signal?: AbortSignal) => ({ tools: [{ name: 'ping', inputSchema }] }));
		const controller = new AbortController();
		const tools = await toolsFromMcp({
			listTools,
			callTool: async () => textResult('pong'),
		}, { signal: controller.signal });
		expect(tools.map(tool => tool.name)).toEqual(['ping']);
		expect(listTools).toHaveBeenCalledWith(controller.signal);

		const aborted = AbortSignal.abort();
		await expect(toolsFromMcp({
			listTools,
			callTool: async () => textResult('pong'),
		}, { signal: aborted })).rejects.toMatchObject({ name: 'AbortError' });
		expect(listTools).toHaveBeenCalledTimes(1);
	});
});
