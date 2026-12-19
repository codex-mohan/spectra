# Spectra SDK

Install `@mohanscodex/spectra-agent` and `zod@3` for typed tools. Set `OPENAI_API_KEY` in the environment for the example. The offline verification uses a fixture without live credentials. Use `@mohanscodex/spectra-ai` directly for custom providers or inference without an agent. The optional app package handles session storage and serving.

```ts
import { Agent, defineTool, textResult } from '@mohanscodex/spectra-agent';
import { z } from 'zod';

const square = defineTool({
  name: 'square',
  description: 'Square a number.',
  parameters: z.object({ n: z.number() }),
  execute: async ({ n }) => textResult(String(n * n)),
});
const agent = new Agent({
  model: 'openai/gpt-4o-mini',
  instructions: 'Use square for arithmetic.',
  tools: [square],
});
const result = await agent.generate('Square 12.');
console.log(result.text, result.usage);
for await (const text of agent.streamText('Explain the answer.')) console.log(text);
const parsed = await agent.generate('Return the number as JSON.', {
  schema: z.object({ answer: z.number() }),
});
console.log(parsed.object.answer);
```

## SDK-1 audit

The existing agent package already handles model strings, structured generation, tool validation and streaming. Use the existing entry point to avoid another dependency. The optional instructions alias works in construction and reconfiguration. Explicit systemPrompt takes precedence. Use getApiKey for credential rotation, run for detailed events and restoreHistory to resume. No storage or extra model calls are required for the default loop. A structured response repair may generate another call. Set schemaRetries to zero to disable repairs.

## Memory and external retrieval

Memory is opt-in. The SDK supplies scoped note primitives and local adapters; it does not require a database, vector store, embedding service or extra model call.

```ts
import { Agent, AgentMemory, FileMemoryStore } from '@mohanscodex/spectra-agent';

const scope = { kind: 'user' as const, id: 'me' };
const store = new FileMemoryStore('./private-spectra-memory');
const memory = new AgentMemory({ store, scope });
await memory.retain('style', 'Prefer concise answers', { pinned: true });
await memory.retain('style', 'Prefer concise, direct answers');
console.log(await memory.recall('style'));
await memory.forget('style');

const agent = new Agent({
  model: 'openai/gpt-4o-mini',
  memory: { store, scope, autoRecall: true },
});
```

`retain()` is an explicit upsert in the write scope. `forget()` removes one key and returns whether it existed. `recall()` reads only the exact `recallScopes` allowlist, deduplicates records and orders them by score, update time and key. `Agent` can inject recalled notes on a request-only copy of the latest user message without putting them into stored history.

Pass an optional adapter to rank records from a semantic or already-hybrid external index:

```ts
import { AgentMemory, FileMemoryStore } from '@mohanscodex/spectra-agent';
import type { MemoryScope, MemorySearchAdapter } from '@mohanscodex/spectra-agent';

const scope: MemoryScope = { kind: 'user', id: 'me' };
const store = new FileMemoryStore('./private-spectra-memory');
const search: MemorySearchAdapter = {
  async search({ scopes }) {
    // Replace this fixture with your vector or hybrid index query.
    const ranked = [{ key: 'theme', score: 0.92 }, { key: 'editor', score: 0.41 }];
    return scopes.flatMap(scope => ranked.map(hit => ({ scope, ...hit })));
  },
};

const hybrid = new AgentMemory({
  store,
  scope,
  search,
  hybrid: { lexical: 0.4, semantic: 0.6 },
  onError: error => console.warn('memory index unavailable', error),
});
```

The adapter receives at most 4096 query characters, the allowed scopes, the result limit and the abort signal. Spectra validates every hit against the configured store and allowed scopes, so stale index entries cannot restore a deleted note or read another scope. Positive hits are normalized by the highest score returned, optionally blended with local term coverage (`0.5`/`0.5` by default), and ranked. Set `hybrid: false` to trust the adapter's order alone. An adapter error invokes `onError` and falls back to local lexical ranking.

Existing Spectra Code Markdown notes do not move automatically. A consumer migration should read them with the existing file policy and project each entry into a `MemoryStore` with stable application keys. Keep the Markdown files in place, preserve edits and removals on the next projection, and call `forget()` for entries deleted from the source. The integration test in `packages/code/src/__tests__/sdk-memory-migration.test.ts` verifies this for legacy `§` files, current Markdown targets, project isolation, edits, deletions and untouched source files. The full contract is in [Agent memory](docs/features/agent-memory.md).

## Context

Pass `context: { compaction: true }` to Agent to enable provider summaries. A custom configuration such as `context: { compaction: { keepRecentTokens: 1024, summarize: async ({ messages }) => summarizeLocally(messages) } }` replaces that call. Set countTokens for your tokenizer, pinned to preserve messages and onUsage for auxiliary billing. Checkpoints contain conversation data and belong in trusted storage.

The order is transformContext, compaction, optional memory recall, then beforeModelCall. The original transcript remains available. Spectra Code uses the exported transform through its existing service. Avoid enabling both paths in the same agent.


## Inspect and configure compaction

```ts
import { Agent, inspectContextBudget } from '@mohanscodex/spectra-agent';

const history = [{ role: 'user' as const, content: 'Keep the release date.', timestamp: 1 }];
const options = { contextWindow: 8192, reserveTokens: 2048, keepRecentTokens: 1024 };
console.log(inspectContextBudget({ messages: history }, options));

const client = new Agent({
  model: 'openai/gpt-4o-mini',
  context: {
    compaction: {
      ...options,
      pinned: message => message.timestamp === 1,
      onUsage: (usage, model) => console.log(model.id, usage.totalTokens),
      onError: error => console.warn(error),
    },
  },
});
client.restoreHistory(history);
```

For restart, save the original history and the value passed to `onCheckpoint` separately. Supply that checkpoint in the new agent's compaction options and restore the source history before continuing. A changed source prefix or new pin requirement can invalidate the checkpoint. Keep the data private.

## Migration and installed-package verification

Existing applications can keep `systemPrompt`, `transformContext` and their current tool definitions. Use a single reducer when moving to the SDK option. Long successful tool output is abbreviated before summarization by default. Set `pruneToolOutputs: false` to preserve the full reduction input. A final request that still exceeds the configured window now fails before inference. Inspect `errorMessage` when consuming `generate()`.

Run `bun run test:import` to build and pack local releases in a temporary directory. It installs the AI and agent packages together with Zod, verifies that Spectra Code is absent, runs the consumer, type-checks both examples with the installed declarations, then checks the app and CLI library imports. The harness resolves workspace versions only in staging. Dependency install scripts are disabled, so this verifies module loading and SDK behavior, not native add-on installation.

The AI and agent entry points already support the shortest paths. The installed package fixture measured approximately 212 KB for AI and 123 KB for the agent as compressed tarballs. A separate convenience package would add another release surface without removing an import from the basic example. The app and coding harness remain optional.

## Offline acceptance evidence

The fixture invokes one validated tool, checks its answer, retains a known fact, and verifies that the original transcript stays intact. It compares the first main request's estimated message tokens. The disabled fixture deliberately exceeds the window and the fake provider accepts it to expose the difference.

| Window | Disabled | Default | Custom |
| ---: | ---: | ---: | ---: |
| 8,192 | 8,209 | 2,074 | 2,074 |
| 16,384 | 16,401 | 4,122 | 4,122 |
| 32,768 | 32,785 | 8,218 | 8,218 |
| 131,072 | 131,089 | 32,794 | 32,794 |

All twelve fixture cases retained the fact and produced the expected result with one tool execution. Default compaction made one auxiliary request. The custom reducer was local. The script prints elapsed milliseconds for each case. Fixture billing is zero. Local fixture runs took roughly 0–4 ms per case after module loading. Timing varies by machine. These estimates exclude the coding harness's fixed inputs. [The original audit](AUDIT-9A.md) measured 8,385 tokens for the 8K TUI request and 5,755 after request sizing. That separate fixture includes tool schemas and instructions. The two totals cannot be compared as a speedup or a live cost saving.
