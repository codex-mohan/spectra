import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';

type Mode = 'success' | 'provider-error' | 'malformed' | 'slow' | 'loop' | 'deny' | 'recover' | 'unpriced';
const servers: ReturnType<typeof createServer>[] = [];
const processes: ChildProcessWithoutNullStreams[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const child of processes.splice(0)) if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit').catch(() => undefined); }
	for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(mode: Mode = 'success') {
	const root = await mkdtemp(join(tmpdir(), 'spectra-cli-it-')); roots.push(root);
	const workspace = join(root, 'workspace'); const home = join(root, 'home');
	await Promise.all([mkdir(workspace), mkdir(home)]);
	const history: string[] = [];
	for (let i = 1; i <= 11; i++) await writeFile(join(workspace, i + '.txt'), 'value-' + i);
	let requests = 0;
	const server = createServer(async (request, response) => {
		requests++;
		let raw = ''; for await (const part of request) raw += part;
		history.push(raw);
		const body = JSON.parse(raw) as { stream?: boolean };
		if (mode === 'provider-error') { response.writeHead(401, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'fixture provider failure' } })); return; }
		if (!body.stream) { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'stream required' } })); return; }
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		if (mode === 'slow') { await new Promise(resolve => setTimeout(resolve, 300)); }
		if (mode === 'malformed') { response.end('data: {broken json\n\ndata: [DONE]\n\n'); return; }
		const tool = (mode === 'loop' && requests <= 11) || (requests === 1 && ['deny', 'recover'].includes(mode));
		const args = mode === 'deny' ? { path: 'blocked.txt', content: 'forbidden' }
			: { path: mode === 'recover' ? 'missing.txt' : requests + '.txt' };
		const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + requests, type: 'function',
			function: { name: mode === 'deny' ? 'write' : 'read', arguments: JSON.stringify(args) } }] }
			: { role: 'assistant', content: 'offline response' };
		const base = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini' };
		const chunks = [
			{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
				usage: mode === 'unpriced' ? undefined : { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
		];
		for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`); response.end('data: [DONE]\n\n');
	});
	servers.push(server);
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const address = server.address(); if (!address || typeof address === 'string') throw new Error('Failed to start fixture server');
	await writeFile(join(home, 'spectra.json'), JSON.stringify({ model: 'openai/gpt-4o-mini', tools: { approvalMode: 'write', approval: { write: 'prompt' }, lsp: { enabled: false } }, providers: { openai: { name: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1`, models: { 'gpt-4o-mini': { contextWindow: 128000 } } } } }));
	return { root, workspace, home, server, history, get requests() { return requests; } };
}

async function runCli(args: string[], input = '', mode: Mode = 'success') {
	return invoke(await fixture(mode), args, input);
}

async function invoke(f: Awaited<ReturnType<typeof fixture>>, args: string[], input = '', interrupt = false) {
	const cli = resolve(import.meta.dirname, '../cli.ts');
	const preload = join(f.home, 'offline.ts');
	await writeFile(preload, [
		'const send = globalThis.fetch;',
		'globalThis.fetch = (input, init) => {',
		'  const url = new URL(input.url ?? input);',
		"  if (url.hostname !== '127.0.0.1') throw new Error('Unexpected network destination ' + url.hostname);",
		// Windows child.kill('SIGINT') terminates without invoking the JavaScript handler.
		interrupt ? "  setTimeout(() => process.emit('SIGINT'), 50);" : '',
		'  return send(input, init);',
		'};',
	].join('\n'));
	const child = spawn('bun', ['--preload', preload, cli, 'run', ...args], {
		cwd: f.workspace,
		env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: f.root, USERPROFILE: f.root,
			TEMP: f.root, TMP: f.root, SPECTRA_HOME: f.home, OPENAI_API_KEY: 'fixture-key', NO_COLOR: '1' },
		stdio: 'pipe',
	});
	processes.push(child);
	let stdout = '', stderr = '';
	child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk);
	child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk);
	child.stdin.end(input);
	const deadline = setTimeout(() => child.kill(), 12000);
	const [code] = await once(child, 'close').finally(() => clearTimeout(deadline));
	expect(child.signalCode, stderr + stdout.slice(-500) + ' requests=' + f.requests).toBeNull();
	const lines = args.includes('--jsonl') ? stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
	if (args.includes('--jsonl')) {
		expect(lines.filter(line => line.type === 'terminal'), stderr).toHaveLength(1);
		expect(lines.at(-1)).toMatchObject({ type: 'terminal', version: 1 });
	}
	return { code, stdout, stderr, requests: f.requests, terminal: lines.at(-1) };
}

describe('headless CLI offline integration', { timeout: 30000 }, () => {
	it('executes the actual CLI against an isolated local provider and emits a terminal JSONL result', async () => {
		const result = await runCli(['offline task', '--jsonl']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.requests).toBeGreaterThan(0);
		const lines = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
		expect(lines.filter(line => line.type === 'terminal')).toHaveLength(1);
		expect(lines.at(-1)).toMatchObject({ version: 1, type: 'terminal', status: 'completed', text: 'offline response' });
		expect(lines.filter(line => line.type === 'event').length).toBeGreaterThan(0);
	});

	it('accepts piped stdin in plain text mode', async () => {
		const result = await runCli([], 'stdin task');
		expect(result.code, result.stderr).toBe(0);
		expect(result.requests).toBeGreaterThan(0);
		expect(result.stdout).toContain('offline response');
	});

	it('rejects invalid execution limits before contacting the provider', async () => {
		const result = await runCli(['task', '--max-turns', '0', '--jsonl']);
		expect(result.code, result.stderr).toBe(2);
		expect(result.requests).toBe(0);
	});

	it('fails explicitly when a requested session does not exist', async () => {
		const result = await runCli(['task', '--resume', 'missing-session', '--jsonl']);
		expect(result.code, result.stderr).not.toBe(0);
		expect(result.requests).toBe(0);
		expect(result.stderr.toLowerCase()).toMatch(/session|resume/);
	});

	it('persists and resumes a real session', async () => {
		const f = await fixture();
		const first = await invoke(f, ['first task', '--jsonl']);
		expect(first.code, first.stderr).toBe(0);
		const id = first.terminal.sessionId;
		expect(id).toBeTruthy();
		const second = await invoke(f, ['continue task', '--resume', id, '--jsonl']);
		expect(second.code, second.stderr).toBe(0);
		expect(second.terminal.sessionId).toBe(id);
		const messages = JSON.parse(f.history[1]).messages;
		expect(messages.filter((m: { role: string }) => ['user', 'assistant'].includes(m.role))
			.map((m: { content: string }) => m.content)).toEqual(['first task', 'offline response', 'continue task']);
		for (const flags of [['--workspace', f.root], ['--agent', 'plan'], ['--model', 'openai/other']]) {
			const mismatch = await invoke(f, ['continue', '--resume', id, '--jsonl', ...flags]);
			expect(mismatch.code).toBe(1);
			expect(mismatch.terminal.error).toContain('does not match');
		}
		const spent = await invoke(f, ['continue', '--resume', id, '--max-cost', '0.000001', '--jsonl']);
		expect(spent.terminal.status).toBe('budget_exhausted');
		expect(f.requests).toBe(2);
	}, 30000);

	it('completes twelve real model turns and forwards every tool result', async () => {
		const f = await fixture('loop');
		const result = await invoke(f, ['task', '--jsonl']);
		expect(result.terminal).toMatchObject({ status: 'completed', turns: 12 });
		expect(f.requests).toBe(12);
		for (let i = 1; i <= 11; i++) expect(f.history[i]).toContain('value-' + i);
	}, 30000);

	it('fails closed on an unattended write approval', async () => {
		const f = await fixture('deny');
		const result = await invoke(f, ['task', '--jsonl']);
		expect(result.code, result.stderr).toBe(1);
		expect(result.terminal.status).toBe('denied');
		expect(f.requests).toBe(1);
		expect(existsSync(join(f.workspace, 'blocked.txt'))).toBe(false);
	});

	it('recovers after a missing file', async () => {
		const result = await runCli(['task', '--jsonl'], '', 'recover');
		expect(result.terminal.status).toBe('completed');
		expect(result.requests).toBe(2);
		expect(result.stdout).toContain('"isError":true');
	});

	it.each([['--max-turns', '1'], ['--max-cost', '0.000001']])('stops before another call at %s', async (flag, value) => {
		const result = await runCli(['task', flag, value, '--jsonl'], '', 'loop');
		expect(result.code, result.stderr).toBe(1);
		expect(result.terminal.status).toBe('budget_exhausted');
		expect(result.requests).toBe(1);
	});

	it('returns a provider failure through the real CLI', async () => {
		const result = await runCli(['task', '--jsonl'], '', 'provider-error');
		expect(result.code, result.stderr).not.toBe(0);
		expect(result.requests).toBeGreaterThan(0);
		expect(result.stdout).toContain('"status":"error"');
	});

	it('survives malformed streaming data with a terminal error result', async () => {
		const result = await runCli(['task', '--jsonl'], '', 'malformed');
		expect(result.code, result.stderr).not.toBe(0);
		expect(result.stdout).toContain('"type":"terminal"');
	});

	it('cancels a slow provider request at the configured timeout', async () => {
		const result = await runCli(['task', '--max-time', '0.05', '--jsonl'], '', 'slow');
		expect(result.code, result.stderr).not.toBe(0);
		expect(result.stdout).toContain('"type":"terminal"');
		expect(result.code, result.stderr).toBe(130);
		expect(result.terminal.status).toBe('interrupted');
	});

	it('handles an external SIGINT event while a provider is streaming', async () => {
		const result = await invoke(await fixture('slow'), ['task', '--jsonl'], '', true);
		expect(result.requests).toBe(1);
		expect(result.code).toBe(130);
		expect(result.terminal.status).toBe('interrupted');
	});

	it('accepts a finished response exactly at the spending cap', async () => {
		const cost = 100 * 0.15 / 1_000_000 + 10 * 0.6 / 1_000_000;
		const result = await runCli(['task', '--max-cost', String(cost), '--jsonl']);
		expect(result.terminal.status, result.stderr).toBe('completed');
		expect(result.requests).toBe(1);
	});

	it('honors a one turn limit on real model calls', async () => {
		const result = await runCli(['task', '--max-turns', '1', '--jsonl']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.requests).toBe(1);
	});

	it('rejects cost enforcement when provider usage has no pricing', async () => {
		const result = await runCli(['task', '--max-cost', '0.000001', '--jsonl'], '', 'unpriced');
		expect(result.code, result.stderr).not.toBe(0);
		expect(result.terminal.status).toBe('budget_exhausted');
	});
});
