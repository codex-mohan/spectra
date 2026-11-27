# Quickstart

Build a working AI agent in 5 minutes. This guide walks you through creating an agent that can use tools, stream responses, and handle events.

::: tip Prerequisites
- TypeScript: `bun add @mohanscodex/spectra-ai @mohanscodex/spectra-agent`
- Set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in your environment
:::

## Step 1: Create the Agent

```typescript
import { Agent } from "@mohanscodex/spectra-agent";

const agent = new Agent({
  model: "anthropic/claude-sonnet-4-20250514",
  systemPrompt: "You are a helpful assistant.",
});
```

`model` is a `"provider/model-id"` string; `resolveModel()` from `@mohanscodex/spectra-ai` builds the full object when you need it.

The `Agent` class is the core of Spectra. It handles:
- Streaming responses from the LLM
- Detecting tool calls in the response
- Executing tools and feeding results back
- Emitting events you can subscribe to

## Step 2: Run the Agent

```typescript
const result = await agent.generate("What is 2+2?");
console.log(result.text);
```

`generate()` runs the loop to completion and returns `{ text, messages, toolCalls, toolResults, usage, stopReason }`. For token-by-token output:

```typescript
for await (const delta of agent.streamText("What is 2+2?")) {
  process.stdout.write(delta);
}
```

Both accept `signal`, `maxTurns`, and request-only `contextMessages`. When you need tool/thinking/audit events, iterate `agent.run()` — it yields a discriminated `AgentEvent` union.

## Step 3: Add a Tool

Tools let the agent perform actions beyond text generation. Define one with `defineTool()`:

```typescript
import { defineTool } from "@mohanscodex/spectra-agent";
import { z } from "zod";

const calculatorTool = defineTool({
  name: "calculate",
  description: "Evaluate a math expression",
  parameters: z.object({
    expression: z.string().describe("The math expression to evaluate"),
  }),
  execute: async ({ expression }) => {
    // In production, use a proper math parser — this is simplified
    const result = eval(expression);
    return `${expression} = ${result}`;
  },
});
```

Key points:
- **Zod schema** — arguments are automatically validated and typed
- **`execute`** — receives typed args; returns a `ToolResult`, a string, or an object
- **`description`** — the LLM uses this to decide when to call the tool

## Step 4: Attach the Tool and Run

```typescript
const agent = new Agent({
  model: "anthropic/claude-sonnet-4-20250514",
  systemPrompt: "You are a helpful assistant. Use the calculator tool for math.",
  tools: [calculatorTool],
});

const result = await agent.generate("What is 17 * 23?");
console.log(result.text);
console.log(`${result.toolCalls.length} tool call(s), ${result.usage.totalTokens} tokens`);
```

Use `agent.run()` instead when a UI needs `tool_execution_start` / `tool_execution_end` events.

## What Just Happened?

Here's the agent loop in action:

```
1. User: "What is 17 * 23?"
2. Agent streams to LLM
3. LLM responds with tool call: calculate(expression="17 * 23")
4. Agent executes the tool → result: "17 * 23 = 391"
5. Agent sends result back to LLM
6. LLM responds with final answer
7. Agent streams the answer back to you
```

All of this happens automatically. `generate()` returns the final text and the full transcript; `run()` exposes the same steps as events.

## Full Working Example

```typescript
import { Agent, defineTool } from "@mohanscodex/spectra-agent";
import { z } from "zod";

const calculatorTool = defineTool({
  name: "calculate",
  description: "Evaluate a math expression",
  parameters: z.object({
    expression: z.string().describe("The math expression to evaluate"),
  }),
  execute: async ({ expression }) => {
    const result = eval(expression);
    return `${expression} = ${result}`;
  },
});

const agent = new Agent({
  model: "anthropic/claude-sonnet-4-20250514",
  systemPrompt: "You are a helpful assistant. Use the calculator tool for math.",
  tools: [calculatorTool],
});

const result = await agent.generate("What is 17 * 23?");
console.log(result.text);
```

Save this as `agent.ts` and run:

```bash
bun run agent.ts
```

## Next Steps

- [**Agent Guide**](/typescript/agent) — Agent configuration, steering, follow-ups, abort
- [**Tools Guide**](/typescript/tools) — Zod schemas, hooks, execution modes
- [**Providers Guide**](/typescript/providers) — Switch between Anthropic and OpenAI
- [**Recipes**](/recipes/weather-agent) — Real-world examples you can copy-paste
