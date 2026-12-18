import { AssistantMessageEventStream, registerProvider, unregisterProvider, type AssistantMessage } from '@mohanscodex/spectra-ai';
import { ACPAdapter } from '../integrations/acp/server.js';
import { AgentRegistry } from '../agents/registry.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAllToolsWithExtensions, createAllToolsWithSecurity } from '../tools/index.js';
import { createSecurityManager } from '../security/index.js';
import { BUILTIN_AGENT_DEFINITIONS as roles, filterToolsByDefinition, normalizeToolName } from '../agents/index.js';
import { composeContext } from '../services/context.js';
import { prepareInstructions } from '../services/request-policy.js';
import { estimatePreparedTools } from '../services/context-usage.js';
import { createTransformContextFn, estimateTokens, resolveCompactionBudget } from '../services/compaction.js';
import { workspacePluginHost } from '../plugins/host.js';

vi.mock('../integrations/custom-tools/index.js', () => ({ loadCustomTools: async () => [] }));
let root: string;
const model = { id: 'fixture', name: 'fixture', provider: 'fixture', api: 'fixture' };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'spectra-policy-'));
	vi.stubEnv('HOME', root);
	vi.stubEnv('USERPROFILE', root);
	vi.stubEnv('SPECTRA_HOME', join(root, 'home'));
	vi.stubEnv('SPECTRA_CONFIG', JSON.stringify({ tools: { lsp: { enabled: false } } }));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function registry(cwd: string) {
	const security = createSecurityManager({ cwd, approvalMode: 'yolo' });
	return createAllToolsWithSecurity(security, { model }, undefined, 'fixture', undefined, cwd);
}

describe('workspace-bound tools', () => {
	it('isolates relative paths and nested shell workdirs across two sessions', async () => {
		const initial = process.cwd();
		const filename = 'spectra-policy-fixture.txt';
		for (const label of ['first', 'second']) {
			const cwd = join(root, label);
			mkdirSync(join(cwd, 'nested'), { recursive: true });
			writeFileSync(join(cwd, 'nested', filename), label);
			const tools = registry(cwd);
			const run = async (name: string, args: Record<string, unknown>) => {
				const tool = tools.find(t => t.name === name)!;
				const result = await tool.execute('fixture', tool.prepareArguments!(args));
				expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
				return JSON.stringify(result.content);
			};
			await run('write', { path: filename, content: label });
			expect(await run('read', { path: filename })).toContain(label);
			await run('edit', { path: filename, oldString: label, newString: label + '-edited' });
			await run('read', { path: 'nested/' + filename });
			expect(await run('bash', { workdir: 'nested', command: 'cat ' + filename })).toContain(label);
		}
		for (const label of ['first', 'second']) {
			expect(readFileSync(join(root, label, filename), 'utf8')).toBe(label + '-edited');
		}
		expect(process.cwd()).toBe(initial);
		expect(existsSync(join(initial, filename))).toBe(false);
	}, 15000);

	it('honors deny, prompt and explicit allow in unattended ACP sessions', async () => {
		vi.spyOn(workspacePluginHost(root), 'initialize').mockResolvedValue(undefined);
		for (const decision of ['deny', 'prompt', 'allow']) {
			vi.stubEnv('SPECTRA_CONFIG', JSON.stringify({ tools: { approval: { write: decision }, lsp: { enabled: false } } }));
			const { all } = await createAllToolsWithExtensions({ cwd: root, includeSkillProposal: false });
			const result = await all.find(t => t.name === 'write')!.execute('fixture', { path: decision, content: 'saved' });
			expect(!!result.isError).toBe(decision !== 'allow');
			expect(existsSync(join(root, decision))).toBe(decision === 'allow');
		}
	});

	it('preserves safe operations and denies mutations even with direct execution', async () => {
		const tools = registry(root);
		const restricted = filterToolsByDefinition(tools, roles.plan);
		const child = filterToolsByDefinition(restricted, roles.general);
		for (const list of [restricted, child, filterToolsByDefinition(tools, roles.explore)]) {
			const names = list.map(t => t.name);
			expect(names).toEqual(expect.arrayContaining(['task', 'read', 'grep', 'glob', 'web_search', 'memory', 'lsp']));
			for (const name of ['bash', 'write', 'edit', 'browser_click', 'propose_skill']) expect(names).not.toContain(name);
			for (const [name, key, value] of [['lsp', 'action', 'format'], ['memory', 'action', 'add'], ['job', 'op', 'send'], ['todo', 'op', 'clear']]) {
				const tool = list.find(t => t.name === name)!;
				const result = await tool.execute('fixture', { [key]: value, target: 'project', entry: 'unsafe' });
				expect(result.isError).toBe(true);
				expect(JSON.stringify(result.content)).toContain('read-only');
			}
			const result = await list.find(t => t.name === 'memory')!.execute('fixture', { action: 'list', target: 'project' });
			expect(result.isError).not.toBe(true);
		}
		expect(filterToolsByDefinition(tools, roles.debug).some(t => t.name === 'bash')).toBe(true);
		expect(filterToolsByDefinition(tools, { ...roles.build, tools: [] })).toHaveLength(0);
		expect(normalizeToolName('WebSearch')).toBe('web_search');
		expect(filterToolsByDefinition(tools, { ...roles.build, tools: ['WebSearch'] }).map(t => t.name)).toEqual(['web_search']);
	});

	it('bounds long instructions with a source reference and keeps full guidance on larger models', () => {
		writeFileSync(join(root, 'AGENTS.md'), 'BEGIN\n' + 'project convention\n'.repeat(1600) + 'END');
		const context = composeContext({ cwd: root, provider: 'fixture', model: 'fixture' });
		const pool = registry(root);
		const small = prepareInstructions(context, pool, 8192, 'fixture', roles.build.prompt);
		const large = prepareInstructions(context, pool, 128000, 'fixture', roles.build.prompt);
		expect(small.systemPrompt).toContain('AGENTS.md');
		expect(large.systemPrompt).toContain('project convention\n'.repeat(1600));
		expect(large.tools).toEqual(pool);
		const cost = estimateTokens(small.systemPrompt + roles.build.prompt) + estimatePreparedTools(small.tools, 'fixture').tokens + 307;
		expect(cost).toBeLessThan(resolveCompactionBudget(8192)!.thresholdTokens);
		expect(small.tools.map(t => t.name)).toEqual(pool.map(t => t.name));
	});
});


const provider = 'spectra-policy-fixture';
afterEach(() => {
	unregisterProvider(provider);
	AgentRegistry.clear();
});

it('compacts local history at the configured endpoint while preserving the latest request', async () => {
	const endpoints: string[] = [];
	registerProvider({
		name: provider,
		stream(current) {
			endpoints.push(current.baseUrl!);
			const events = new AssistantMessageEventStream();
			const message: AssistantMessage = {
				role: 'assistant', provider, model: current.id, content: [{ type: 'text', text: 'summary' }],
				timestamp: 1, stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			};
			queueMicrotask(() => {
				events.push({ type: 'text_delta', contentIndex: 0, delta: 'summary', partial: message });
				events.push({ type: 'done', reason: 'stop', message });
				events.end(message);
			});
			return events;
		},
	});
	const history = Array.from({ length: 8 }, (_, index) => ({ role: 'user' as const, content: String(index).repeat(1500), timestamp: index }));
	const transform = (baseUrl: string) => createTransformContextFn(
		() => ({ baseUrl, provider, model: 'test', contextWindow: 8192, nonMessageTokens: 5000 }), () => undefined);
	const localUrl = 'http://127.0.0.1:12345/v1';
	expect(await transform('https://remote.invalid')(history)).toEqual(history);
	const local = transform(localUrl);
	const result = await local(history);
	expect(result[0].content).toContain('[Context Compaction]');
	expect(result.at(-1)).toEqual(history.at(-1));
	expect(await local(history)).toEqual(result);
	expect(endpoints).toEqual([localUrl]);
});

it('runs an actual ACP session beyond ten model steps without dropping tool results', async () => {
	vi.stubEnv('SPECTRA_MODEL', provider + '/fixture');
	vi.stubEnv('SPECTRA_CONFIG', JSON.stringify({ agent: 'build', providers: { [provider]: { models: { fixture: { contextWindow: 128000 } } } } }));
	vi.spyOn(workspacePluginHost(root), 'initialize').mockResolvedValue(undefined);
	const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
	const calls: string[] = [];
	registerProvider({
		name: provider,
		stream(current, context) {
			const step = calls.length;
			calls.push(JSON.stringify(context.messages.at(-1)?.content));
			const message: AssistantMessage = {
				role: 'assistant', provider, model: current.id, timestamp: step,
				content: step < 10 ? [{ type: 'toolCall', name: 'read', id: 'read_' + step, arguments: { path: step + '.txt' } }]
					: [{ type: 'text', text: 'complete' }],
				stopReason: step < 10 ? 'toolUse' : 'stop',
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			};
			const events = new AssistantMessageEventStream();
			queueMicrotask(() => {
				events.push({ type: 'start', partial: message });
				events.push({ type: 'done', reason: message.stopReason, message });
				events.end(message);
			});
			return events;
		},
	});
	for (let i = 0; i < 10; i++) writeFileSync(join(root, i + '.txt'), 'result-' + i);
	const adapter = new ACPAdapter() as unknown as { handle(req: object): Promise<void> };
	await adapter.handle({ jsonrpc: '2.0', method: 'session/new', id: 1, params: { cwd: root, sessionId: 'fixture' } });
	await adapter.handle({ jsonrpc: '2.0', method: 'session/prompt', id: 2, params: { sessionId: 'fixture', message: { content: 'start' } } });
	stdout.mockRestore();
	expect(calls).toHaveLength(11);
	for (let i = 0; i < 10; i++) expect(calls[i + 1]).toContain('result-' + i);
});


it('sends equivalent workspace requests from TUI, ACP and headless and denies the same write', async () => {
	vi.stubEnv('SPECTRA_MODEL', provider + '/fixture');
	const providers = { [provider]: { name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1',
		headers: { 'X-Fixture': 'parity' }, models: { fixture: { contextWindow: 128000 } } } };
	vi.stubEnv('SPECTRA_CONFIG', JSON.stringify({ agent: 'build', providers,
		tools: { approval: { write: 'deny' }, lsp: { enabled: false } } }));
	vi.spyOn(workspacePluginHost(root), 'initialize').mockResolvedValue(undefined);
	const { addEntry } = await import('../services/memory.js');
	addEntry('project', 'fixture memory', root);
	writeFileSync(join(root, 'AGENTS.md'), 'fixture instructions');
	const { createSessionFactory } = await import('../tui/hooks/use-agent.js');
	const { SessionStore } = await import('../services/session-store.js');
	const { runHeadless } = await import('../runtime/headless.js');
	const { createWorkspaceSecurity } = await import('../tools/index.js');
	const calls: unknown[] = [];
	registerProvider({
		name: provider,
		stream(current, context) {
			const first = context.messages.at(-1)?.role === 'user';
			if (first) calls.push({
				model: current, system: context.systemPrompt?.replace(/Session began: [0-9T:.Z-]+/, 'Session began: <time>'), tools: context.tools, role: context.contextMessages,
				messages: context.messages.map(({ role, content }) => ({ role, content })),
			});
			else expect(JSON.stringify(context.messages.at(-1))).toContain('Permission denied');
			const message: AssistantMessage = {
				role: 'assistant', provider, model: current.id, timestamp: 1,
				content: first ? [{ type: 'toolCall', name: 'write', id: 'write_1', arguments: { path: 'blocked', content: 'x' } }]
					: [{ type: 'text', text: 'complete' }],
				stopReason: first ? 'toolUse' : 'stop',
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			};
			const events = new AssistantMessageEventStream();
			events.push({ type: 'done', reason: message.stopReason, message });
			events.end(message);
			return events;
		},
	});
	const store = new SessionStore();
	const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
	try {
		const session = store.create({ directory: root, model: 'fixture', provider, agent: 'build' });
		store.save(session);
		const factory = createSessionFactory({}, () => {}, store);
		const { agent } = await factory('fixture', provider, 'build', providers, undefined, createWorkspaceSecurity(root), session.id);
		await agent.generate('start');
		const adapter = new ACPAdapter() as unknown as { handle(req: object): Promise<void> };
		await adapter.handle({ jsonrpc: '2.0', method: 'session/new', id: 1, params: { cwd: root, sessionId: 'fixture' } });
		await adapter.handle({ jsonrpc: '2.0', method: 'session/prompt', id: 2, params: { sessionId: 'fixture', message: { content: 'start' } } });
		const result = await runHeadless({ input: 'start', workspace: root });
		expect(result.status, result.error).toBe('denied');
		expect(existsSync(join(root, 'blocked'))).toBe(false);
		expect(calls).toHaveLength(3);
		expect(JSON.stringify(calls[0])).toContain('fixture memory');
		expect(JSON.stringify(calls[0])).toContain('fixture instructions');
		expect(calls[1]).toEqual(calls[0]);
		expect(calls[2]).toEqual(calls[0]);
	} finally {
		stdout.mockRestore();
		store.close();
	}
}, 30000);
