import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Agent, createFindSkillsTool, createSkillTool } from '@mohanscodex/spectra-agent';
import { AssistantMessageEventStream, registerProvider, type Context, type AssistantMessage } from '@mohanscodex/spectra-ai';
import { createMcpAgentTool } from '../tools/mcp-tool.js';
import { lowerAnthropicContextMessages, toAnthropicMessage } from '../../../ai/src/providers/anthropic.js';
import { convertMessages } from '../../../ai/src/providers/openai-completions.js';
import { convertResponsesMessages } from '../../../ai/src/providers/openai-responses.js';
import { convertGoogleTools } from '../../../ai/src/providers/google.js';
import { BUILTIN_AGENT_DEFINITIONS as roles, filterToolsByDefinition } from '../agents/index.js';
import { createAllToolsWithExtensions, createAllToolsWithSecurity } from '../tools/index.js';
import { createSecurityManager, PermissionDeniedError } from '../security/index.js';
import { buildContextMessages, composeContext } from '../services/context.js';
import { createPreparedContextSnapshot, estimatePreparedTools } from '../services/context-usage.js';
import { compactMessages, resolveCompactionBudget, estimateTokens, estimateMessageTokens } from '../services/compaction.js';
import { addEntry } from '../services/memory.js';
import { prepareInstructions } from '../services/request-policy.js';
import { prepareRecall } from '../services/memory-context.js';
import { workspacePluginHost } from '../plugins/host.js';

vi.mock('../utils/paths.js', async importOriginal => ({
	...await importOriginal<typeof import('../utils/paths.js')>(),
	discoverInstructionFileCandidates: (root: string) => [
		{ path: join(root, 'AGENTS.md'), scope: 'project', source: 'agents', depth: 0 },
	],
}));
vi.mock('../integrations/custom-tools/index.js', () => ({ loadCustomTools: async () => [] }));
let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), 'spectra-audit-'));
	vi.stubEnv('SPECTRA_HOME', join(cwd, 'home'));
	vi.stubEnv('SPECTRA_CONFIG', '{}');
	const pluginHost = workspacePluginHost(cwd);
	vi.spyOn(pluginHost, 'tools').mockReturnValue([]);
	vi.spyOn(pluginHost, 'promptSections').mockReturnValue([]);
	vi.spyOn(pluginHost, 'initialize').mockResolvedValue(undefined);
	writeFileSync(join(cwd, 'AGENTS.md'), 'Fixture instruction.');
	addEntry('profile', 'PROFILE ' + 'p'.repeat(1700), cwd);
	addEntry('project', 'WORKSPACE', cwd);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(cwd, { recursive: true, force: true });
});

// Exercise the SDK boundary without starting a terminal, JSON-RPC client or network transport.
// Only numeric counts, role names and public tool names can enter the report.
for (const surface of ['tui', 'acp', 'child'] as const) {
	for (const window of [8192, 128000]) {
		it(surface + ' prepared requests at ' + window, async () => {
			const provider = 'audit-' + surface + '-' + window;
			const model = { id: 'fixture', name: 'fixture', provider, api: provider, contextWindow: window };
			const security = createSecurityManager();
			const deny = vi.spyOn(security, 'checkPermission').mockRejectedValue(new PermissionDeniedError('memory', 'fixture'));
			const child = surface === 'child';
			const role = child ? roles.explore : roles.build;
			const pool = surface === 'acp'
				? (await createAllToolsWithExtensions({ cwd, security, includeSkillProposal: false })).all.filter(t => t.name !== 'ask')
				: createAllToolsWithSecurity(security, { model, getApiKey: () => undefined }, undefined, undefined, undefined, cwd);
			const allowed = filterToolsByDefinition(child ? pool.filter(t => t.name !== 'ask') : pool, role);
			const composed = composeContext({ cwd, model: model.id, provider });
			const { tools, systemPrompt, baseSystemPrompt } = prepareInstructions(composed, allowed, window, provider, role.prompt);
			expect(tools.map(t => t.name)).toEqual(allowed.map(t => t.name));
			if (surface === 'tui') {
				expect(tools).toHaveLength(24);
				expect(systemPrompt).toContain('Use ask only');
				if (window > 8192) expect(systemPrompt).toContain('## Code Style');
			}
			const contextMessages = buildContextMessages(role.prompt, { cwd, projectOnly: child, contextWindow: window });
			const requests: Context[] = [];
			registerProvider({
				name: provider,
				stream(_, context) {
					requests.push(structuredClone(context));
					const call = requests.length === 1;
					const message: AssistantMessage = {
						role: 'assistant', provider, model: model.id, timestamp: 1,
						content: call ? [{ type: 'toolCall', id: 'call_a', name: 'memory', arguments: { target: 'project', action: 'read' } }]
							: [{ type: 'text', text: 'ok' }],
						stopReason: call ? 'toolUse' : 'stop',
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
					};
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						stream.push({ type: 'start', partial: message });
						stream.push({ type: 'done', reason: message.stopReason, message });
						stream.end(message);
					});
					return stream;
				},
			});
			const agent = new Agent({
				model, tools, systemPrompt, contextMessages,
				maxTurns: role.maxTurns,
				beforeModelCall: async ctx => prepareRecall(ctx, cwd, window, child),
				// Inject the same compacted history for comparison.
				transformContext: history => Promise.resolve(requests.length < 2 ? history :
					compactMessages(history, 'summary', { keepRecentTokens: 1 })),
			});
			for await (const _ of agent.run('inspect ' + 'x'.repeat(240))) {}
			for await (const _ of agent.run('continue')) {}
			expect(requests).toHaveLength(3);
			expect(requests.map(r => r.messages.map(m => m.role))).toEqual([
				['user'], ['user', 'assistant', 'toolResult'], ['user', 'user'],
			]);
			expect(requests[2].messages[0].content).toContain('[Context Compaction]');
			expect(deny.mock.calls.length).toBe(1);
			expect(JSON.stringify(requests[1].messages.at(-1))).toContain('Permission denied');
			const rows = requests.map(context => {
				const [mode] = context.contextMessages!;
				const content = context.messages.filter(m => m.role === 'user').at(-1)!.content as string;
				const memory = { content: JSON.parse(content.split('\n')[1]) as string };
				expect(JSON.stringify(agent.messages)).not.toContain('[Saved background data]');
				expect(context.contextMessages).toHaveLength(1);
				expect(context.tools?.length).toBe(tools.length);
				expect(context.tools?.every(t => t.description && t.parameters && !('execute' in t))).toBe(true);
				expect(mode.content).toBe(role.prompt.trim());
				expect(memory.content).toContain('WORKSPACE');
				expect(memory.content.includes('PROFILE')).toBe(!child);
				expect(Buffer.byteLength(memory.content)).toBeLessThanOrEqual(Math.min(8000, Math.floor(window * .15)));
				const anthropic = lowerAnthropicContextMessages(context.contextMessages!, context.messages.map(toAnthropicMessage));
				expect(JSON.stringify(anthropic)).toContain('<context>');
				const native = convertMessages({ ...model, provider: 'openai' }, context);
				expect(native.filter(m => m.role === 'developer')).toHaveLength(1);
				for (const messages of [native, convertMessages(model, context), convertResponsesMessages(model, context)]) {
					expect(JSON.stringify(messages)).toContain('WORKSPACE');
					expect(JSON.stringify(messages)).toContain('Fixture instruction.');
				}
				expect(convertGoogleTools(context.tools)).toBeDefined();
				const snapshot = createPreparedContextSnapshot({
					context, modelId: model.id, providerId: 'openai', contextWindow: window,
					attribution: { ...composed.sections, baseSystemPrompt, systemContext: [], skillsHint: '', fingerprint: composed.fingerprint },
				});
				const history = context.messages.map(m => estimateMessageTokens(m));
				const fixed = estimateTokens(context.systemPrompt!) + estimateTokens(mode.content);
				expect(snapshot.nonMessageTokens).toBe(fixed + snapshot.systemToolsTokens);
				expect(snapshot.preparedMessagesTokens).toBe(history.reduce((a, b) => a + b, 0));
				expect(snapshot.nonMessageTokens + snapshot.preparedMessagesTokens).toBeLessThan(resolveCompactionBudget(window)!.thresholdTokens);
				return [snapshot.systemPromptTokens, estimateTokens(context.systemPrompt!) - snapshot.systemPromptTokens,
					estimateTokens(mode.content), estimateTokens(memory.content), snapshot.systemToolsTokens, history,
					snapshot.nonMessageTokens + snapshot.preparedMessagesTokens];
			});
			if (process.env.SPECTRA_AUDIT_REPORT === '1') {
				console.log(JSON.stringify({ surface, window, rows }));
				if (surface === 'tui' && window === 8192) {
					for (const tool of requests[0].tools!) {
						const props = (tool.parameters as { properties?: Record<string, { enum?: string[] }> }).properties;
						console.log(tool.name, estimatePreparedTools([tool], 'openai').tokens,
							JSON.stringify(props?.action?.enum ?? props?.op?.enum ?? Object.keys(props ?? {})));
					}
					for (const def of Object.values(roles)) console.log(def.name, estimateTokens(def.prompt),
						filterToolsByDefinition(pool, def).map(t => t.name).join(','));
				}
			}
		});
	}
}

it('isolates optional extensions and disabled memory from the base request', async () => {
	vi.stubEnv('SPECTRA_CONFIG', JSON.stringify({ memory: { enabled: false } }));
	const mode = buildContextMessages(roles.build.prompt, { cwd, config: { enabled: false } });
	expect(mode).toHaveLength(1);
	const skills = new Map();
	const mcp = createMcpAgentTool('fixture', {
		name: 'lookup', description: 'Find a fixture.',
		inputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'integer' } } } },
	});
	const extension = { name: 'fixture_plugin', description: 'Inspect fixture.', parameters: { type: 'object', properties: {} } };
	const extras = [createFindSkillsTool(skills), createSkillTool(skills), mcp, extension];
	const costs = extras.map(tool => estimatePreparedTools([tool], 'openai').tokens);
	expect(costs.every(n => n > 0)).toBe(true);
	if (process.env.SPECTRA_AUDIT_REPORT === '1') console.log('Extension estimates', costs);
	const tools = (await createAllToolsWithExtensions({ cwd, includeSkillProposal: false })).all;
	const ask = tools.find(t => t.name === 'ask')!;
	const memory = tools.find(t => t.name === 'memory')!;
	expect(ask.promptGuidelines?.length).toBeGreaterThan(0);
	const result = await memory.execute('fixture', { action: 'read', target: 'project' });
	expect(result.isError).toBe(true);
	expect(JSON.stringify(result)).not.toContain('WORKSPACE');
});

it('prepares all built-in schemas and each declared action without executing side effects', () => {
	const model = { id: 'fixture', name: 'fixture', provider: 'audit', api: 'audit' };
	const tools = createAllToolsWithSecurity(createSecurityManager(), { model, getApiKey: () => undefined }, undefined, 'fixture', undefined, cwd);
	const examples: Record<string, Record<string, unknown>> = {
		bash: { command: 'echo fixture' }, read: { path: 'fixture' }, write: { path: 'fixture', content: 'text' },
		edit: { path: 'fixture', oldString: 'old', newString: 'new' }, grep: { pattern: 'fixture' }, glob: { pattern: '*.ts' },
		web_fetch: { url: 'https://example.invalid' }, web_search: { query: 'fixture' },
		lsp: { file: 'fixture.ts' }, memory: { target: 'project' },
		propose_skill: { name: 'fixture', description: 'Fixture example', whenToUse: 'Fixture example',
			content: 'fixture '.repeat(20), evidence: ['fixture one', 'fixture two'], existingSkillId: 'fixture' },
		ask: { questions: [{ id: 'choose', question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }] },
		task: { prompt: 'inspect' }, todo: {}, job: {}, irc: {},
		browser_open: {}, browser_observe: {}, browser_click: { selector: 'button' }, browser_type: { selector: 'input', text: 'fixture' },
		browser_wait: { text: 'fixture' }, browser_extract: {}, browser_screenshot: {}, browser_close: {},
	};
	expect(tools.map(t => t.name).sort()).toEqual(Object.keys(examples).sort());
	for (const tool of tools) {
		const { properties } = tool.parameters as { properties: Record<string, { enum?: string[] }> };
		const key = properties.action ? 'action' : 'op';
		const choices = properties[key]?.enum;
		if (choices) {
			expect(() => tool.prepareArguments!({ ...examples[tool.name], [key]: 'invalid' })).toThrow();
			for (const choice of choices) {
				const args = { ...examples[tool.name], [key]: choice };
				expect(tool.prepareArguments!(args)).toMatchObject(args);
			}
		} else {
			expect(tool.prepareArguments!(examples[tool.name])).toMatchObject(examples[tool.name]);
		}
	}
});

it('characterizes the default compaction threshold independently of memory', () => {
	expect(resolveCompactionBudget(8192)).toMatchObject({ thresholdTokens: 6553, reserveTokens: 1639 });
	expect(resolveCompactionBudget(128000)).toMatchObject({ thresholdTokens: 108800, reserveTokens: 19200 });
});
