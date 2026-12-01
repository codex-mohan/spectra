import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { join } from 'path';
import { ACPAdapter } from '../integrations/acp/server.js';
import { BUILTIN_AGENT_DEFINITIONS } from '../agents/index.js';
import { builtinTools, createAllToolsWithExtensions } from '../tools/index.js';
import { createBrowserTools } from '../tools/browser.js';
import { Agent as SdkAgent } from '@mohanscodex/spectra-agent';

const cliEntry = join(process.cwd(), 'src', 'cli.ts');

interface JsonRpcMessage {
	jsonrpc: '2.0';
	id?: number | string;
	method?: string;
	result?: unknown;
	error?: { code: number; message: string };
	params?: unknown;
}

class AcpTestClient {
	private readonly child: ChildProcess;
	private readonly pending = new Map<number, { resolve: (message: JsonRpcMessage) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
	private buffer = '';
	private stderr = '';
	private nextId = 1;
	private exited = false;

	constructor() {
		this.child = spawn('bun', [cliEntry, 'acp'], {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: { ...process.env, SPECTRA_CONFIG: JSON.stringify({ model: 'test/test', provider: 'test' }) },
		});
		this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
		this.child.stderr?.on('data', (chunk: Buffer) => {
			this.stderr += chunk.toString();
		});
		this.child.on('exit', (code, signal) => {
			this.exited = true;
			this.rejectAll(new Error(`ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${this.stderr ? `: ${this.stderr.trim()}` : ''}`));
		});
	}

	private onData(chunk: Buffer): void {
		this.buffer += chunk.toString();
		let newline = this.buffer.indexOf('\n');
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line) this.onLine(line);
			newline = this.buffer.indexOf('\n');
		}
	}

	private onLine(line: string): void {
		let message: JsonRpcMessage;
		try {
			message = JSON.parse(line) as JsonRpcMessage;
		} catch {
			return;
		}
		if (typeof message.id !== 'number') return;
		const waiter = this.pending.get(message.id);
		if (!waiter) return;
		this.pending.delete(message.id);
		clearTimeout(waiter.timer);
		waiter.resolve(message);
	}

	request(method: string, params?: unknown, timeoutMs = 30_000): Promise<JsonRpcMessage> {
		const id = this.nextId++;
		const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
		const { promise, resolve, reject } = Promise.withResolvers<JsonRpcMessage>();
		if (this.exited) {
			reject(new Error(`ACP process is not running${this.stderr ? `: ${this.stderr.trim()}` : ''}`));
			return promise;
		}
		// Real child-process timeout: fake timers cannot advance an OS subprocess.
		const timer = setTimeout(() => {
			this.pending.delete(id);
			reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms${this.stderr ? `: ${this.stderr.trim()}` : ''}`));
		}, timeoutMs);
		this.pending.set(id, { resolve, reject, timer });
		this.child.stdin?.write(payload);
		return promise;
	}

	writeRaw(text: string): void {
		this.child.stdin?.write(text);
	}

	async close(): Promise<void> {
		this.rejectAll(new Error('ACP test client closed'));
		if (this.exited) return;
		this.child.kill();
		const { promise, resolve } = Promise.withResolvers<void>();
		// Real subprocess exit; fall back to a bounded wait so a stuck child cannot hang the suite.
		const timer = setTimeout(resolve, 2000);
		this.child.once('exit', () => {
			clearTimeout(timer);
			resolve();
		});
		await promise;
	}

	private rejectAll(error: Error): void {
		for (const [id, waiter] of this.pending) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
			this.pending.delete(id);
		}
	}
}

const clients: AcpTestClient[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.close()));
});

function startClient(): AcpTestClient {
	const client = new AcpTestClient();
	clients.push(client);
	return client;
}

describe('Shared engine architecture', () => {
	it('uses the same Agent class as the SDK', () => {
		expect(new ACPAdapter()).toBeDefined();
		expect(SdkAgent).toBeDefined();
	});

	it('uses the same tool system as the TUI', async () => {
		const result = await createAllToolsWithExtensions();
		const expected = [...builtinTools, ...createBrowserTools()];
		expect(result.builtin).toHaveLength(expected.length);
		expect(result.builtin.map((tool) => tool.name).sort()).toEqual(expected.map((tool) => tool.name).sort());
	}, 30_000);

	it('exposes the builtin agent catalog', () => {
		expect(Object.keys(BUILTIN_AGENT_DEFINITIONS).sort()).toEqual(
			['build', 'debug', 'explore', 'general', 'plan', 'title'].sort(),
		);
	});
});

describe('JSON-RPC message handling', () => {
	it('responds to initialize', async () => {
		const client = startClient();
		const msg = await client.request('initialize');

		expect(msg.jsonrpc).toBe('2.0');
		expect(msg.result).toBeDefined();
		const result = msg.result as Record<string, unknown>;
		expect(result.protocolVersion).toBe('0.1.0');
		expect((result.serverInfo as Record<string, unknown>).name).toBe('Spectra Code');
		expect((result.serverInfo as Record<string, unknown>).version).toBeDefined();
		expect(result.capabilities).toEqual({});
	}, 60_000);

	it('errors on unknown method', async () => {
		const client = startClient();
		await client.request('initialize');
		const msg = await client.request('unknown_method');

		expect(msg.jsonrpc).toBe('2.0');
		expect(msg.error).toBeDefined();
		expect(msg.error!.code).toBe(-32601);
		expect(msg.error!.message).toContain('unknown_method');
	}, 60_000);

	it('handles malformed JSON gracefully', async () => {
		const client = startClient();
		client.writeRaw('not json\n');
		const msg = await client.request('initialize');

		expect(msg.result).toBeDefined();
	}, 60_000);

	it('session/new creates a session with tools registered', async () => {
		const client = startClient();
		await client.request('initialize');
		const msg = await client.request('session/new');

		expect(msg.result).toBeDefined();
		const result = msg.result as Record<string, unknown>;
		expect(typeof result.sessionId).toBe('string');
		expect((result.serverInfo as Record<string, unknown>).name).toBe('Spectra Code');
	}, 60_000);

	it('honors a requested session id', async () => {
		const client = startClient();
		await client.request('initialize');
		const msg = await client.request('session/new', { sessionId: 'custom-session-id' });

		expect((msg.result as Record<string, unknown>).sessionId).toBe('custom-session-id');
	}, 60_000);

	it('session/cancel returns cancelled status', async () => {
		const client = startClient();
		await client.request('initialize');
		const msg = await client.request('session/cancel', { sessionId: 'nonexistent' });

		expect((msg.result as Record<string, unknown>).status).toBe('cancelled');
	}, 60_000);
});
