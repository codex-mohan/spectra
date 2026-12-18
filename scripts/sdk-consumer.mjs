// Copied into a clean npm consumer by test-import.mjs. Only public package imports are allowed.
import assert from 'node:assert/strict';
import { AssistantMessageEventStream, EventStream, registerProvider, stream } from '@mohanscodex/spectra-ai';
import { Agent, defineTool, estimateTotalTokens, textResult } from '@mohanscodex/spectra-agent';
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
