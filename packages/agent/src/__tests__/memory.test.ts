import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AssistantMessageEventStream, registerProvider, type AssistantMessage, type Message } from '@mohanscodex/spectra-ai';
import {
	AgentMemory,
	FileMemoryStore,
	InMemoryMemoryStore,
	type MemorySearchAdapter,
	type MemorySearchRequest,
} from '../memory.js';

const user = { kind: 'user', id: 'abc' } as const;
const project = { kind: 'project', id: 'abc' } as const;

describe('AgentMemory', () => {
	it('keeps working memory private even when sharing a store', async () => {
		const store = new InMemoryMemoryStore();
		const first = new AgentMemory({ store });
		await first.retain('private', 'first agent only');
		expect(await new AgentMemory({ store }).recall()).toEqual([]);
	});

	it('limits reads to explicitly shared scopes and corrections to the write scope', async () => {
		const store = new InMemoryMemoryStore();
		const profile = new AgentMemory({ store, scope: user });
		const notes = new AgentMemory({ store, scope: project, recallScopes: [user, project, user] });
		await profile.retain('style', 'prefer concise answers', { pinned: true });
		await notes.retain('style', 'prefer spaces');
		await notes.retain('style', 'prefer tabs');
		expect((await notes.recall('tabs')).map(n => n.value)).toEqual(['prefer concise answers', 'prefer tabs']);
		expect(await notes.forget('style')).toBe(true);
		expect(await notes.forget('style')).toBe(false);
		expect(await notes.recall()).toEqual(await profile.recall());
	});

	it('persists corrections and deletions across restarts without interpreting paths', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'sdk-memory-'));
		const open = (id = '../session') => new AgentMemory({ store: new FileMemoryStore(dir), scope: { kind: 'session', id } });
		try {
			await open().retain('../theme', 'dark');
			await open().retain('../theme', 'light');
			expect(await open('other').recall()).toEqual([]);
			expect(await open().recall()).toMatchObject([{ value: 'light' }]);
			expect(await open().forget('../theme')).toBe(true);
			expect(await open().recall()).toEqual([]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('never reads when auto-recall is disabled or the window is too small', async () => {
		const store = new InMemoryMemoryStore();
		const list = vi.spyOn(store, 'list');
		const messages: Message[] = [{ role: 'user', timestamp: 1, content: 'help' }];
		await new AgentMemory({ store, autoRecall: false }).prepare(messages);
		await new AgentMemory({ store }).prepare(messages, 100);
		expect(list).not.toHaveBeenCalled();
	});

	it('ranks with a custom scorer and respects abort and result limits', async () => {
		const memory = new AgentMemory({ limit: 1, score: async (r, q) => q === 'color' && r.key === 'theme' ? 5 : 1 });
		await memory.retain('theme', 'light');
		await memory.retain('editor', 'vim');
		expect(await memory.recall('color')).toMatchObject([{ key: 'theme' }]);
		await expect(memory.recall('', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('uses a semantic adapter without resurrecting forgotten or out-of-scope notes', async () => {
		const store = new InMemoryMemoryStore();
		const profile = new AgentMemory({ store, scope: user });
		await profile.retain('theme', 'light');
		await new AgentMemory({ store, scope: { kind: 'session', id: 'private' } }).retain('secret', 'hidden');
		const requests: MemorySearchRequest[] = [];
		const search: MemorySearchAdapter = {
			async search(request) {
				requests.push(request);
				return [
					{ scope: user, key: 'theme', score: 0.9 },
					{ scope: { kind: 'session', id: 'private' }, key: 'secret', score: 1 },
					{ scope: user, key: 'missing', score: 1 },
					{ scope: user, key: 'theme', score: Number.NaN },
				];
			},
		};
		const memory = new AgentMemory({ store, scope: user, search, hybrid: false });

		expect(await memory.recall('color scheme')).toMatchObject([{ key: 'theme', value: 'light' }]);
		expect(requests).toMatchObject([{
			query: 'color scheme',
			scopes: [user],
			limit: 8,
		}]);

		await memory.forget('theme');
		expect(await memory.recall('color scheme')).toEqual([]);
	});

	it('blends normalized semantic scores with lexical ranking', async () => {
		const store = new InMemoryMemoryStore();
		const scope = { kind: 'project', id: 'hybrid' } as const;
		const seed = new AgentMemory({ store, scope });
		await seed.retain('theme', 'change the palette');
		await seed.retain('source', 'guidance');
		const search: MemorySearchAdapter = {
			async search() {
				return [
					{ scope, key: 'source', score: 1 },
					{ scope, key: 'theme', score: 0.2 },
				];
			},
		};

		const balanced = new AgentMemory({ store, scope, search });
		expect((await balanced.recall('theme')).map(record => record.key)).toEqual(['theme', 'source']);

		const semantic = new AgentMemory({ store, scope, search, hybrid: { lexical: 0.1, semantic: 0.9 } });
		expect((await semantic.recall('theme')).map(record => record.key)).toEqual(['source', 'theme']);

		const lexical = new AgentMemory({ store, scope, search, hybrid: { lexical: 0.9, semantic: 0.1 } });
		expect((await lexical.recall('theme')).map(record => record.key)).toEqual(['theme', 'source']);
	});

	it('falls back to lexical recall when an external adapter fails or returns invalid data', async () => {
		const errors: unknown[] = [];
		const memory = new AgentMemory({
			scope: user,
			search: {
				async search() {
					throw new Error('external index unavailable');
				},
			},
			onError: error => errors.push(error),
		});
		await memory.retain('editor', 'vim');
		expect(await memory.recall('editor')).toMatchObject([{ key: 'editor' }]);
		expect(errors).toHaveLength(1);

		const invalid = new AgentMemory({
			scope: user,
			search: { search: (async () => null) as unknown as MemorySearchAdapter['search'] },
			onError: error => errors.push(error),
		});
		await invalid.retain('editor', 'emacs');
		expect(await invalid.recall('editor')).toMatchObject([{ value: 'emacs' }]);
		expect(errors).toHaveLength(2);
	});

	it('validates hybrid weights and rejects two ranking adapters at once', () => {
		expect(() => new AgentMemory({ hybrid: { lexical: -1 } })).toThrow(RangeError);
		expect(() => new AgentMemory({ hybrid: { lexical: 0, semantic: 0 } })).toThrow(RangeError);
		expect(() => new AgentMemory({
			score: () => 1,
			search: { search: async () => [] },
		})).toThrow(TypeError);
	});

	it('does not call an external adapter when automatic recall is disabled', async () => {
		const search = vi.fn<MemorySearchAdapter['search']>(async () => []);
		const memory = new AgentMemory({ autoRecall: false, search: { search } });
		await memory.prepare([{ role: 'user', timestamp: 1, content: 'anything' }]);
		expect(search).not.toHaveBeenCalled();
	});

	it('bounds escaped UTF-8 recall and leaves original message blocks intact', async () => {
		const memory = new AgentMemory({ maxBytes: 300 });
		await memory.retain('tabs', '🌊"\n'.repeat(500));
		const messages: Message[] = [
			{ role: 'user', timestamp: 1, content: 'old' },
			{ role: 'user', timestamp: 1, content: [{ type: 'text', text: 'tabs' }] },
		];
		const prepared = await memory.prepare(messages, 8192);
		expect(prepared[0]).toBe(messages[0]);
		expect(messages[1].content).toHaveLength(1);
		const blocks = prepared[1].content;
		if (typeof blocks === 'string' || blocks[0].type !== 'text') throw new Error('Expected text block');
		expect(blocks[0].text).toContain('🌊');
		expect(blocks[0].text).not.toContain('�');
		expect(Buffer.byteLength(blocks[0].text)).toBeLessThanOrEqual(300);
	});
});

it('applies opt-in memory to provider requests only and drops forgotten notes on the next turn', async () => {
	const model = { id: 'mock', name: 'Memory test', api: 'mock', provider: 'test-sdk-memory' };
	const calls: Message[][] = [];
	registerProvider({
		name: model.provider,
		stream(_model, context) {
			calls.push([...context.messages]);
			const stream = new AssistantMessageEventStream();
			const message: AssistantMessage = {
				role: 'assistant', content: [{ type: 'text', text: 'ok' }],
				provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop',
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			};
			stream.push({ type: 'done', reason: 'stop', message });
			stream.end(message);
			return stream;
		},
	});
	expect(new Agent({ model }).memory).toBeUndefined();
	const agent = new Agent({ model, memory: true });
	await agent.memory!.retain('editor', 'vim');
	for await (const _ of agent.run('Which editor?')) { /* drain */ }
	expect(calls[0][0].content).toContain('vim');
	expect(agent.messages[0].content).toEqual('Which editor?');
	await agent.memory!.forget('editor');
	for await (const _ of agent.run('Which editor?')) { /* drain */ }
	expect(calls[1]).toHaveLength(3);
	expect(JSON.stringify(calls[1])).not.toContain('vim');
});
