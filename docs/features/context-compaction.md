# Context compaction

> Compaction keeps a session inside its model's context window by summarizing the older message prefix into one synthetic user message, triggered automatically before a model call or manually with `/compress`.

## Source

- The public implementation lives in `packages/agent/src/compaction.ts`. `packages/code/src/services/compaction.ts` re-exports it for existing callers.
- `Agent` accepts `context: { compaction: true }` or a `CompactionOptions` object. Compaction is off by default for SDK consumers.
- `inspectContextBudget(context, options)` reports fixed costs, instructions, role context, tools, memory, attachments, history, provider usage, threshold, reply reserve and remaining capacity. Supply `memoryText` separately only when the messages do not already include it.
- Context assembly: `packages/code/src/services/context.ts` — `composeContext` (line 62) builds the system prompt sections and instruction files that count as non-message tokens.
- Accounting: `packages/code/src/services/context-usage.ts` — `createPreparedContextSnapshot` (line 124), `completeContextSnapshot` (line 162), `restoreLatestContextSnapshot` (line 197), `createContextBreakdown` (line 266).
- The coding runtime prepares the shared budget in `packages/code/src/services/request-policy.ts`. The TUI attaches persistence and attribution in `packages/code/src/tui/hooks/use-agent.ts`.
- Manual command: `packages/code/src/tui/commands.ts:614-676` — `/compress`.
- Surfaces: `packages/code/src/tui/commands.ts:906-913` (`/context`), `packages/code/src/tui/ui/context-usage-dialog.tsx`, `packages/code/src/tui/ui/session-stats-dialog.tsx:124-127`.

## Registration / gating

- Automatic compaction is enabled by passing `transformContext` to `new Agent(...)`; the TUI always does so with `createTransformContextFn(() => compactionModelsRef.current.get(key), getAuthKey, {}, { onCompacted })` (`use-agent.ts:278-289`).
- It runs only when a model info entry exists for the session and `resolveCompactionBudget(contextWindow)` returns a budget, so an unknown or non-positive context window disables it entirely.
- Manual compaction is the `/compress` palette entry (label "Compress Context", category Conversation). No `/compact` slash name exists.
- Permission profile: none for the local estimation path; network for the summarization request, which uses the session provider's credential.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `contextWindow` | `number` | yes | Model window; from `customCfg.models[id].contextWindow` or `lookupContextWindow` (`use-agent.ts:156`). |
| `threshold` | `number` | no | Fraction of the window that becomes the threshold. |
| `thresholdTokens` | `number` | no | Absolute threshold; wins over `threshold`. |
| `reserveTokens` | `number` | no | Explicit reserve floor. By default use the smaller of 16,384 and 20% of the window, subject to the existing 15% minimum. |
| `keepRecentTokens` | `number` | no | Retained tail budget, default 20,000. |
| `nonMessageTokens` | `number` | no | Fixed instructions, role, tools and memory allowance from request policy. |
| `messages` | `readonly Message[]` | yes | Canonical session transcript. |
| `getModel()` | `() => CompactionModelInfo \| null` | yes | `{ model, provider, contextWindow?, nonMessageTokens?, headers? }`. |
| `getApiKey(provider)` | `(p: string) => string \| undefined` | yes | Resolved via `getAuthKey` from `auth.json`. |

## Outputs

- `compactMessages` returns a new array: one user message `[Context Compaction]\n\n<summary>` with `metadata.compactedMessageCount`, followed by the untouched tail (`compaction.ts:282-290`).
- `createTransformContextFn` returns `Message[]`; the agent sees the compacted transcript for that call and every later call it caches.
- `onCompacted(messages)` fires after a successful compaction so the caller can persist; the TUI assigns `session.messages` and calls `sessionStore.save` (`use-agent.ts:283-288`).
- `needsCompaction` returns a boolean; `resolveCompactionBudget` returns `CompactionBudget | undefined`.
- No files are written by this service; persistence is the session store's job.

## Flow

1. The SDK applies `transformContext`, optional agent compaction, request-only memory recall and then `beforeModelCall`. Spectra Code uses the exported transform directly. Enable only one compaction path.
2. Reserve fixed request costs and reply space. A custom threshold cannot consume the reply reserve. The larger of local estimates and recent provider usage triggers reduction.
3. Retain the recent tail and pinned messages, keeping each tool call with its results. Retry the cut once if the recent target is too large. Abbreviate stale successful tool output and preserve artifact references unless `pruneToolOutputs` is false.
4. If pruning is insufficient, summarize earlier unpinned messages. Use a custom `summarize` callback, a separate `summaryModel`, or the current model. Accept only a complete summary within the output budget that shrinks the context and fits the remaining space.
5. Keep the source history on failure. `onError` reports reduction and persistence failures. `onUsage` receives usage for provider summaries. With SDK compaction enabled, a final request that still exceeds the window fails before dispatch. Completed tools are never rerun by the reducer.
6. `/compress` requires at least four messages, an active session, a selected model and provider, and a non-empty `getAuthKey`; it summarizes the entire transcript, requires a trimmed summary of at least 50 characters, then compacts with default settings and saves the session (`commands.ts:620-671`).

## State / persistence

- SDK compaction preserves the original transcript. The TUI persists a working copy via `onCompacted`. A trusted `onCheckpoint` callback can save a source hash, source length and working messages for restart.
- A matching prefix can reuse a summary. Restoration verifies the original transcript hash and current pins. Changed pin requirements invalidate reductions that would omit protected content.
- `ContextUsageSnapshot` is attached to each persisted assistant message under `metadata.contextUsage` (`use-chat-submit.ts:556-566`) and restored with `restoreLatestContextSnapshot` when a session is loaded (`app.tsx:647`, `1143`, `1441`).
- `context-usage.ts` caches tool-token estimates by serialized-tool hash, capped at 32 entries (`context-usage.ts:75-76`).

## Security

- Summaries can include conversation text, file contents, tool arguments and results. Hidden thinking text is omitted. Choose a trusted summary provider and protect checkpoints like transcripts.
- Use a provider-specific key resolver for auxiliary models. Loopback endpoints may run without a stored key. Remote models require credentials.
- Abort signals are checked before the request and between stream chunks (`compaction.ts:321`, `339`).
- The service never logs message content and performs no file access of its own.

## Errors

| Condition | Result |
| --- | --- |
| Unknown/zero context window | No budget; messages pass through unchanged |
| Fewer than two messages | `needsCompaction` false; `compactMessages` returns a copy |
| No API key for a remote provider | Unchanged messages |
| Aborted before or during streaming | Unchanged messages |
| Empty summary | Unchanged messages |
| Summary does not reduce estimated size | `compactMessages` returns the original array |
| Provider throws during summarization | Caught; unchanged messages |
| `onCompacted` throws | Swallowed; the in-memory compaction is kept (`compaction.ts:353-357`) |
| `/compress` with fewer than four messages | Toast `Not enough messages to compact` |
| `/compress` summary shorter than 50 chars | Toast `Compaction produced no useful summary` |
| `/compress` failure | Toast `Compaction failed: <message>` |

## Limitations

- Token counts are heuristic: UTF-8 bytes divided by four, plus 1,200 per image and four framing tokens per message (`compaction.ts:4-7`, `55-58`); they are not provider tokenizers.
- The provider anchor comes from the most recent successful assistant message and can overstate or understate the current prefix.
- Cuts are message-granular; a single oversized message cannot be split.
- Automatic compaction needs `getAuthKey(provider)` to return a key, which reads only `auth.json`; a custom provider configured solely with `apiKey` in `spectra.json` therefore never auto-compacts.
- Manual `/compress` ignores the context-window budget, does not cap summary tokens, and summarizes messages that it will also retain.
- The automatic path supplies no `maxTokens` override beyond `summaryMaxTokens` and no temperature, so summary style is provider-default.
- `/compress` is the only manual entry point; there is no `/compact` alias.
- `context.ts` contributes only system-prompt text and reference/instruction blocks to the accounting; its instruction-file discovery is capped at depth 5 and 1,000,000 characters per file.

## Small windows

An 8,192-token window reserves 1,639 tokens and triggers above 6,553. The recent history target is capped at 70% of the remaining history budget after fixed request costs. The reducer keeps tool calls with their results and accepts only smaller summaries. With no room for history, compaction cannot repair excessive fixed costs.

## Tests

- `packages/code/src/__tests__/context-usage.test.ts` — default budget for a 100k window (reserve 16,384, threshold 83,616), unknown window yields no budget, cut point keeps a tool call with its result, cache-usage normalization across Anthropic/OpenAI/unknown providers, prepared-estimate fallback when usage is absent, and exactly 200 grid cells with tiny categories retained.
- `packages/agent/src/__tests__/compaction.test.ts` covers budgeting, pruning, pins, retry bounds, checkpoints, provider usage and cancellation.
- `scripts/sdk-consumer.mjs` drives a packed agent with a fake provider at four window sizes. Manual `/compress` remains outside this fixture.

## Related

- `docs/features/providers.md` — transport used for the summary request.
- `docs/features/model-service.md` — context-window lookup and headers.
- `docs/features/sessions.md` — persistence of compacted transcripts.
- `docs/features/agent-loop.md` — where `transformContext` runs.
- `docs/features/config.md` — custom-provider `contextWindow` values.
