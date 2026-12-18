# Spectra SDK

Install `@mohanscodex/spectra-agent` and `zod@3` for typed tools. Configure the provider credential outside source control. Use `@mohanscodex/spectra-ai` directly for custom providers or inference without an agent. The optional app package handles session storage and serving.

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

## Context

Pass `context: { compaction: true }` to Agent to enable provider summaries. A custom configuration such as `context: { compaction: { keepRecentTokens: 1024, summarize: async ({ messages }) => summarizeLocally(messages) } }` replaces that call. Set countTokens for your tokenizer, pinned to preserve messages and onUsage for auxiliary billing. Checkpoints contain conversation data and belong in trusted storage.

The order is transformContext, compaction, optional memory recall, then beforeModelCall. The original transcript remains available. Spectra Code uses the exported transform through its existing service. Avoid enabling both paths in the same agent.
