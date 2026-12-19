// Copied into a clean npm consumer by test-import.mjs. Only public package imports are allowed.
import assert from 'node:assert/strict';
import { AssistantMessageEventStream, EventStream, registerProvider, stream } from '@mohanscodex/spectra-ai';
import {
	Agent,
	RunBudget,
	ToolRegistry,
	defineTool,
	estimateTotalTokens,
	runSubagent,
	selectModel,
	textResult,
	toolsFromMcp,
	withModelFallback,
	withToolPolicy,
} from '@mohanscodex/spectra-agent';
import { z } from 'zod';

assert.equal(typeof stream, 'function');
new EventStream();
assert.throws(() => import.meta.resolve('@mohanscodex/spectra-code'));
let calls = 0;
const square = defineTool({
	name: 'square', description: 'Square a number', parameters: z.object({ n: z.number() }),
	async execute({ n }) { calls++; return textResult(String(n * n)); },
});
assert.throws(() => square.prepareArguments({ n: 'invalid' }));
let requests = [];
registerProvider({
	name: 'fixture',
	stream(model, context, options) {
		assert.equal(options.apiKey, 'fixture-only');
		const events = new AssistantMessageEventStream();
		const last = context.messages.at(-1);
		const summary = String(last.content).startsWith('Summarize the conversation prefix');
		const tool = last.content === 'calculate';
		const text = summary ? 'Goal: retain FACT-42' : last.role === 'toolResult' ? last.content[0].text :
			last.content === 'structured' ? '{"answer":144}' : 'ok';
		requests.push({ summary, context });
		const message = {
			role: 'assistant', provider: model.provider, model: model.id, timestamp: 1,
			content: tool ? [{ type: 'toolCall', name: 'square', arguments: { n: 12 }, id: 'call1' }] : [{ type: 'text', text }],
			stopReason: tool ? 'toolUse' : 'stop',
			usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
		};
		events.push({ type: 'start', partial: message });
		if (!tool) events.push({ type: 'text_delta', delta: text, contentIndex: 0, partial: message });
		events.push({ type: 'done', reason: message.stopReason, message });
		events.end(message);
		return events;
	},
});
const base = { model: 'fixture/main', instructions: 'Use square.', getApiKey: () => 'fixture-only', tools: [square] };
const agent = new Agent(base);
assert.equal((await agent.generate('calculate')).text, '144');
assert.equal(calls, 1);
assert.equal(requests[0].context.systemPrompt, base.instructions);

const routeModels = [
	{ provider: 'fixture', id: 'small', name: 'Small', api: 'fixture' },
	{ provider: 'fixture', id: 'large', name: 'Large', api: 'fixture', tools: true, contextWindow: 128000 },
];
assert.equal(selectModel(routeModels, { tools: true }).id, 'large');
assert.throws(() => selectModel(routeModels, {
	tools: true,
	preferred: { provider: 'fixture', id: 'small' },
}), /No compatible model/);
const fallbackBudget = new RunBudget({ maxAttempts: 2 });
let fallbackCalls = 0;
const routed = await withModelFallback(routeModels, async current => {
	fallbackCalls += 1;
	if (current.id === 'small') throw Object.assign(new Error('temporary'), { status: 503 });
	return current.id;
	}, { budget: fallbackBudget });
assert.equal(routed, 'large');
assert.equal(fallbackCalls, 2);
assert.equal(fallbackBudget.snapshot().attempts, 2);
let committedRoutes = 0;
await assert.rejects(() => withModelFallback(routeModels, async (_current, commit) => {
	committedRoutes += 1;
	commit();
	throw Object.assign(new Error('partial response failed'), { status: 503 });
}), /partial response failed/);
assert.equal(committedRoutes, 1);

let budgetProviderCalls = 0;
registerProvider({
	name: 'sdk-budget',
	stream(model) {
		budgetProviderCalls += 1;
		const message = {
			role: 'assistant', provider: model.provider, model: model.id, timestamp: 1,
			content: [{ type: 'text', text: 'budgeted' }], stopReason: 'stop',
			usage: { input: 15, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 25 },
		};
		const events = new AssistantMessageEventStream();
		events.push({ type: 'start', partial: message });
		events.push({ type: 'done', reason: 'stop', message });
		events.end(message);
		return events;
	},
});
const sharedLedger = new RunBudget({ maxTokens: 20 });
const cappedAgent = new Agent({ model: 'sdk-budget/budget', budget: sharedLedger });
for await (const _event of cappedAgent.run('budget')) {}
assert.equal(budgetProviderCalls, 1);
assert.match(cappedAgent.errorMessage, /Run budget exceeded: maxTokens \(20\)/);
assert.deepEqual(sharedLedger.snapshot().tokens, 25);
const cappedChild = await runSubagent({ model: 'sdk-budget/budget', budget: sharedLedger }, 'blocked');
assert.equal(cappedChild.aborted, true);
assert.match(cappedChild.error, /Budget exceeded: maxTokens \(20\)/);
assert.equal(budgetProviderCalls, 1);

const policyEvents = [];
let guardedExecutions = 0;
const guardedBase = defineTool({
	name: 'guarded',
	description: 'Validate and bound a structured result',
	parameters: z.object({ value: z.string().min(2) }),
	outputSchema: z.object({ length: z.number().int().nonnegative() }),
	execute: async ({ value }, context) => {
		guardedExecutions += 1;
		policyEvents.push('execute:' + context.sessionId);
		return { length: value.length, ignored: true };
	},
});
const guarded = withToolPolicy(guardedBase, {
	middleware: [async (_call, next) => {
		policyEvents.push('request');
		const result = await next();
		policyEvents.push('response');
		return result;
	}],
	approve: call => {
		policyEvents.push('approve:' + call.sessionId);
		return call.sessionId === 'approved' ? true : 'human approval required';
	},
	maxOutputBytes: 8,
});
assert.throws(() => guarded.prepareArguments({ value: 'x' }), /Invalid arguments/);
const policyDenied = await guarded.execute('policy-denied', { value: 'valid' }, undefined, undefined, { sessionId: 'denied' });
assert.equal(policyDenied.denied, true);
assert.equal(guardedExecutions, 0);
const policyApproved = await guarded.execute('policy-approved', { value: 'a'.repeat(20) }, undefined, undefined, { sessionId: 'approved' });
assert.equal(guardedExecutions, 1);
assert.deepEqual(policyApproved.details, { length: 20 });
const boundedText = policyApproved.content.map(block => block.text).join('');
assert.ok(Buffer.byteLength(boundedText) <= 8);
assert.match(boundedText, /\.\.\.$/);
assert.deepEqual(policyEvents, [
	'request', 'approve:denied', 'response',
	'request', 'approve:approved', 'execute:approved', 'response',
]);
const inheritedDeny = withToolPolicy(
	withToolPolicy(guardedBase, { approve: () => 'parent policy denied' }),
	{ approve: () => true },
);
const inheritedResult = await inheritedDeny.execute('inherited', { value: 'valid' }, undefined, undefined, { sessionId: 'approved' });
assert.equal(inheritedResult.isError, true);
assert.match(inheritedResult.content[0].text, /parent policy denied/);
assert.equal(guardedExecutions, 1);

let localExecuted = false;
const sandboxed = withToolPolicy(defineTool({
	name: 'sandboxed',
	description: 'Run outside the local handler',
	parameters: z.object({}),
	execute: async () => {
		localExecuted = true;
		return 'local';
	},
}), {
	approve: () => true,
	sandbox: { execute: async call => textResult('sandbox:' + call.sessionId) },
});
const sandboxResult = await sandboxed.execute('sandbox-call', {}, undefined, undefined, { sessionId: 'box' });
assert.equal(sandboxResult.content[0].text, 'sandbox:box');
assert.equal(localExecuted, false);

let lazyLoads = 0;
const registry = new ToolRegistry([guardedBase]).registerLazy({
	name: 'lookup',
	description: 'Load a lookup tool on demand',
	load: async () => {
		lazyLoads += 1;
		return defineTool({
			name: 'lookup',
			description: 'Load a lookup tool on demand',
			parameters: z.object({ id: z.string() }),
			execute: async ({ id }) => 'value:' + id,
		});
	},
});
assert.deepEqual(registry.discover('on demand').map(item => item.name), ['lookup']);
assert.equal(lazyLoads, 0);
const [lazyTool] = await registry.resolve(['lookup']);
assert.equal(lazyLoads, 1);
assert.equal(lazyTool.name, 'lookup');

let mcpCalls = 0;
let observedMcpSignal;
const mcpDiscovery = new AbortController();
let observedDiscoverySignal;
const mcpTools = await toolsFromMcp({
	listTools: async signal => {
		observedDiscoverySignal = signal;
		return {
			tools: [{
				name: 'echo',
				description: 'Echo text',
				inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
			}],
		};
	},
	callTool: async (request, signal) => {
		mcpCalls += 1;
		observedMcpSignal = signal;
		return textResult('mcp:' + request.arguments.text);
	},
}, {
	prefix: 'remote_',
	signal: mcpDiscovery.signal,
	policy: { approve: call => call.sessionId === 'approved' ? true : 'MCP approval required' },
});
assert.equal(observedDiscoverySignal, mcpDiscovery.signal);
assert.equal(mcpTools[0].name, 'remote_echo');
const mcpDenied = await mcpTools[0].execute('mcp-denied', { text: 'no' }, undefined, undefined, { sessionId: 'unattended' });
assert.equal(mcpDenied.denied, true);
assert.equal(mcpCalls, 0);
const mcpSignal = new AbortController().signal;
const mcpApproved = await mcpTools[0].execute('mcp-approved', { text: 'yes' }, mcpSignal, undefined, { sessionId: 'approved' });
assert.equal(mcpApproved.content[0].text, 'mcp:yes');
assert.equal(observedMcpSignal, mcpSignal);
assert.equal(mcpCalls, 1);
await assert.rejects(() => toolsFromMcp({
	listTools: async () => {
		throw new Error('aborted discovery should not list');
	},
	callTool: async () => textResult('unused'),
}, { signal: AbortSignal.abort() }));

let streamed = '';
for await (const chunk of agent.streamText('stream')) streamed += chunk;
assert.equal(streamed, 'ok');
assert.deepEqual((await agent.generate('structured', { schema: z.object({ answer: z.number() }) })).object, { answer: 144 });
const memory = new Agent({ ...base, memory: true });
await memory.memory.retain('editor', 'vim');
await memory.generate('editor');
assert.match(JSON.stringify(requests.at(-1).context.messages), /vim/);
assert.doesNotMatch(JSON.stringify(memory.messages), /vim/);

for (const contextWindow of [8192, 16384, 32768, 131072]) {
	for (const mode of ['disabled', 'default', 'custom']) {
		requests = [];
		const start = performance.now();
		const previousCalls = calls;
		const history = [{ role: 'user', content: 'FACT-42 ' + 'x'.repeat(contextWindow * 3), timestamp: 1 },
			{ role: 'user', content: 'y'.repeat(contextWindow), timestamp: 2 }];
		const compaction = mode === 'custom' ? { countTokens: s => Math.ceil(s.length / 4),
			summarize: ({ prompt }) => { assert.match(prompt, /FACT-42/); return 'Goal: retain FACT-42'; } } : mode === 'default';
		const client = new Agent({ ...base, model: { provider: 'fixture', id: 'main', name: 'Main', api: 'fixture', contextWindow },
			context: { compaction } });
		client.restoreHistory(history);
		const result = await client.generate('calculate');
		assert.equal(result.text, '144');
		assert.equal(calls - previousCalls, 1);
		const invalidCalls = result.toolResults.filter(tool => tool.isError).length;
		assert.equal(invalidCalls, 0);
		assert.equal(requests.filter(r => r.summary).length, mode === 'default' ? 1 : 0);
		const main = requests.filter(r => !r.summary);
		assert.equal(main.length, 2);
		const tokens = estimateTotalTokens(main[0].context.messages);
		assert.equal(tokens < contextWindow, mode !== 'disabled');
		const retainedFacts = Number(JSON.stringify(main.at(-1).context.messages).includes('FACT-42'));
		assert.equal(retainedFacts, 1);
		assert.equal(client.messages[0].content, history[0].content);
		console.log(JSON.stringify({ contextWindow, mode, tokens, taskPassed: result.text === '144', retainedFacts,
			invalidCalls, fixtureCostUSD: 0, requests: requests.length, elapsedMs: Math.round(performance.now() - start) }));
	}
}
assert.equal(calls, 13);
