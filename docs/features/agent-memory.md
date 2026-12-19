# Agent memory

> Opt-in, scoped recall for `Agent` requests, with in-memory and local file stores plus optional external semantic or hybrid ranking.

## Source

- Entry: `packages/agent/src/memory.ts` — `AgentMemory`, `MemoryStore`, `InMemoryMemoryStore`, `FileMemoryStore`, and `MemorySearchAdapter`.
- Agent integration: `packages/agent/src/agent.ts` — constructs memory from `AgentConfig.memory` and prepares a request-only copy of context before each model call.
- Public exports: `packages/agent/src/index.ts` re-exports all memory primitives and types.
- Existing coding-harness memory: `packages/code/src/services/memory.ts` and `memory-documents.ts` retain Markdown notes and SQLite search independently.

## Registration / gating

- Registered by: passing `memory: true` or `memory: AgentMemoryOptions` when constructing `new Agent(...)`.
- Disabled by default. Without `memory`, the agent sends messages unchanged and does not construct a memory instance.
- `autoRecall: false` disables request injection without removing access to explicit `recall()`, `retain()`, and `forget()`.
- Scope IDs are application-controlled. The default working scope uses a random UUID and is private to that `AgentMemory` instance unless a shared scope is supplied.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `scope` | `MemoryScope` | no | Write and default recall scope. Kinds are `working`, `session`, `user`, and `project`. |
| `store` | `MemoryStore` | no | Persistence adapter. Defaults to a fresh `InMemoryMemoryStore`. |
| `recallScopes` | `readonly MemoryScope[]` | no | Exact scopes eligible for reads. Defaults to `[scope]`. |
| `limit` | `number` | no | Maximum recalled records, default 8. Zero disables recall. |
| `maxBytes` | `number` | no | Optional cap below the context-window-derived recall budget. |
| `autoRecall` | `boolean` | no | Inject recalled notes before model calls. Defaults to true. |
| `score` | `(record, query, signal?) => number` | no | Replace local ranking with a custom scorer. |
| `search` | `MemorySearchAdapter` | no | External semantic or hybrid index returning `{ scope, key, score }` hits. |
| `hybrid` | `boolean \| { lexical?, semantic? }` | no | Blend validated external scores with lexical scores. Defaults to equal weights. `false` trusts the external ranking. |
| `onError` | `(error) => void` | no | Receives external adapter failures after lexical fallback. |

## Outputs

- `memory.recall(query, signal?)` returns up to `limit` `MemoryRecord` values ordered by score, update time, then key.
- `memory.prepare(messages, contextWindow?, signal?)` returns a new message array whose latest user message is prefixed with bounded, labeled background notes. Stored transcript messages are not mutated.
- `AgentMemory.retain()` upserts one key in the write scope. `forget()` removes one key and returns whether it existed.
- No additional `AgentEvent` variants are emitted for memory.

## Flow

1. `AgentMemory` validates the write scope and snapshots the deduplicated read-scope allowlist.
2. `prepare()` derives the recall query from the latest user message, subtracts framing overhead from the memory byte budget, and stops before any store read when recall is disabled or the budget is too small.
3. `recall()` lists records only from `readScopes`, validates each record's scope, and deduplicates by scope and key.
4. With an external adapter and a nonempty query, Spectra sends at most 4096 query characters, the allowed scopes, the result limit, and the abort signal.
5. Returned hits are accepted only when they name an existing record in an allowed read scope. Positive finite scores are normalized by the highest hit, then optionally blended with lexical coverage. Unknown, out-of-scope, and deleted keys are discarded.
6. Adapter failures call `onError` and fall back to local lexical ranking. Pinned records always remain eligible.
7. `prepare()` clips escaped UTF-8 safely, shares bytes across notes, and injects the result as untrusted background data on a request-only copy.

## State / persistence

- `InMemoryMemoryStore` partitions records by `(scope.kind, scope.id)` and lasts only for the store instance.
- `FileMemoryStore` hashes scope and key names to avoid path traversal, validates directory and file types, writes each record atomically, and keeps one JSON document per key. It uses last-write-wins semantics and requires a trusted writable directory.
- `AgentMemory` itself stores no transcript data. Remembered values persist only through the injected store.
- Spectra Code's existing Markdown files remain its source of truth; an SDK consumer can project them into a `MemoryStore` with stable application-defined keys and re-project after edits or deletions.

## Security

- Model-generated arguments never choose scope IDs; the host supplies scopes.
- Reads are limited to explicitly listed scopes, so shared stores do not expose another working scope by default.
- External index hits are advisory. They cannot resurrect a forgotten record or return a record outside the allowed store and scope.
- Recalled text is framed as background data and concatenated onto a request-only copy of the latest user message. This is prompt guidance, not an isolation boundary.
- `FileMemoryStore` rejects symlinked or hard-linked files and non-directory paths, uses hashed filenames, and writes with restrictive permissions.

## Errors

| Condition | Result |
| --- | --- |
| Empty or non-string scope ID, key, or value | `TypeError` |
| Invalid scope kind or non-finite timestamp | `TypeError` for scope, `TypeError` for timestamp |
| Negative or non-integer byte/result limits | `RangeError` |
| Invalid hybrid weights | `RangeError` |
| Both `score` and `search` configured | `TypeError` |
| Abort signal already aborted or aborted during work | Rejects with the signal's abort reason |
| External adapter throws or returns a non-array | `onError` receives the error; local lexical ranking is used |
| Malformed, stale, unknown, or out-of-scope hit | Ignored |
| Unsafe or unreadable file-store path/document | Store rejects; caller handles the error |

## Limitations

- Local lexical matching is term containment, not stemming or language-specific tokenization.
- Hybrid scores normalize against the highest external score returned for that call. Scores from separate queries are not comparable.
- The external adapter is called serially once per recall and is responsible for its own cancellation and batching.
- File storage is single-process, last-write-wins, and plaintext. Encrypt or replace it for multi-writer or sensitive deployments.
- Automatic injection carries at most 15% of the configured context window in bytes, capped at 8000 bytes; unknown windows use an 8192-token assumption.
- The SDK memory store is not automatically synchronized with Spectra Code Markdown files.

## Tests

- `packages/agent/src/__tests__/memory.test.ts` covers scope isolation, file restart, corrections and deletion, opt-out, UTF-8 budgeting, custom scoring, semantic and hybrid ranking, stale-hit filtering, adapter failure fallback, abort, and request-only injection through `Agent`.
- `packages/code/src/__tests__/sdk-memory-migration.test.ts` projects existing Markdown entries into SDK memory and verifies workspace isolation, legacy `§` files, edits, removals, and preservation of the source files.

## Related

- [Memory tool](memory-tool.md) — Spectra Code's Markdown and SQLite memory subsystem.
- [Context compaction](context-compaction.md) — request-size reduction that runs before optional memory recall.
- [Agent loop](agent-loop.md) — ordering of transform, compaction, memory, and model calls.
- `SDK.md` — consumer examples and migration notes.
