# Memory and automatic recall

Spectra Code sends a bounded selection of saved notes to the configured model when it constructs a session. Use `/memory` to review, add or remove notes. The editor manages the fixed scopes below. The memory tool also manages categorized Markdown documents. Successful TUI turns can retain a limited set of preferences automatically.

## Files and scope

Global files live under `$SPECTRA_HOME/memory` (default `~/.spectra/memory`). Workspace files live under `.spectra/memory` in the session directory.

| Target | Scope | File | Character limit |
| --- | --- | --- | ---: |
| profile | Global | profile.md | 8192 |
| preferences | Global | preferences.md | 8192 |
| project | Workspace | PROJECT.md | 2200 |
| recent | Workspace | recent/YYYY-MM-DD.md (UTC) | 8192 |
| user | Global | USER.md (legacy profile) | 1375 |
| memory | Global | MEMORY.md (general notes) | 2200 |

New files separate entries with a Markdown horizontal rule surrounded by blank lines. Existing files retain their section-sign delimiter. No migration is required. Limits count UTF-16 code units.

## Categorized documents

Choose `global` for knowledge shared by the user or `workspace` for the current project. Each uses the corresponding memory directory above. A document ID such as `research/attention/indexers` maps to `research/attention/indexers.md`. Choose one to five lowercase category components and a file stem. Letters, digits, hyphens and underscores are supported. The first character must be alphanumeric. The top-level `recent` directory is reserved.

`services/memory-documents.ts` stores a name, description, source, UTC update time and archive flag as Markdown frontmatter. The path is the ID. Moving a file changes its ID. Additional simple frontmatter fields survive saves. Use plain Markdown or one-line scalar metadata. A generated `INDEX.md` lists active documents. A custom index without the generator marker is preserved. Managed saves refresh the index. Use rebuild after editing files manually.

| Action | Inputs and behavior |
| --- | --- |
| save | Provide id, description and entry (the full Markdown body). Supply the revision from read to change existing content. |
| search | Supply query. Returns up to eight matching sections with document IDs. |
| list | Lists active documents. Pass section = archive to see archived IDs. |
| read | Provide id and optionally a heading in section. Includes revision and provenance. |
| reflect | Suggests reviewing identical bodies, long multi-section notes and notes over 90 days old. Leaves files unchanged. |
| split | Provide id, revision, a unique section heading and an unused destination ID. Writes the new note first. An interrupted move may leave a duplicate. |
| archive / restore | Provide id and revision. Archived files remain readable by ID and are excluded from normal retrieval. |
| forget | Provide id and revision. Deletes the file. Previously sent context and session history are unaffected. |
| rebuild | Regenerate the scoped directory and recreate the SQLite search index from Markdown. |

For example, ask the agent to save the following workspace note.

```json
{"target":"workspace","action":"save","id":"architecture/search","description":"File search choices","entry":"## Backend\nUse Branchcut for path queries."}
```

A later question about Branchcut can retrieve this section without a tool call. To consolidate notes, read the originals, save and verify the combined document, then archive redundant sources. A stale revision requires another read.

## Retrieval and retention

- `services/memory-search.ts` uses SQLite FTS5 in memory under Bun and Node. It indexes Markdown heading sections and weights IDs, names and descriptions using BM25. Newer update dates break ties. Each query checks document hashes. Up to four scoped indexes are cached. Restarting rebuilds them lazily without a second persistent copy of the notes.
- `services/memory-context.ts` uses the latest user text before model calls in the TUI, ACP and child agents. Up to two hits per scope share the existing byte budget with fixed notes. Excerpts include scope and ID. A search failure leaves fixed notes available. Catalog scans are synchronous and limited to 2,000 documents and 8 MiB of body text per scope. Each document is capped at 64 KiB. Very large collections can add latency.
- `services/memory-retention.ts` recognizes standalone declarations after a successful, attachment-free TUI turn. Examples include “I prefer short answers”, “I prefer Bun”, “I prefer Rust” and “This project uses Vitest”. It stores only recognized values under `learned/`, updates matching keys and skips duplicates, archived notes and notes with changed bodies. Test runner preferences stay in the workspace. These notes are preloaded even when the query does not mention them.
- Set `memory.autoCapture` to false to stop automatic saves. It defaults to true. Automatic capture does not parse arbitrary transcripts, tool results or assistant messages, and does not run an extra model. Other facts require an explicit save. ACP supports retrieval and tool operations without automatic capture.

## Request assembly

Both TUI paths in `packages/code/src/tui/hooks/use-agent.ts` and ACP session creation in `integrations/acp/server.ts` call `services/context.ts` to prepare the role and memory. Before dispatch, the role stays in developer context. The runtime prefixes the latest user input with labeled, JSON-escaped background notes on a request-only copy. The stable system prompt and stored chat messages stay separate. The TUI counts the notes toward context usage. Subagents in `tools/task.ts` automatically receive only workspace notes. This limits preload, not what their allowed tools can explicitly read.

`services/memory-context.ts` reads the newest entries first and up to two days of recent notes from the last seven UTC dates. It shares the available space among sections, redistributing spare bytes and clipping UTF-8 safely. The limit is 15% of the context window number in **bytes**, capped at 8000 bytes. At four bytes per estimated token, an 8192-token window allows about 307 tokens. Unknown windows use 8192. Exact provider token counts vary.

Empty, unavailable or disabled memory adds no message. The main TUI and ACP refresh recall before model calls. Start a new session to clear earlier conversation history.

## Registration and operations

`tools/index.ts` registers `tools/memory.ts`. The agent selects a target and action. Use `list` for usage, `read` for all entries, `add` for an entry, and `replace` or `remove` for an exact trimmed match. Replacement also requires `replacement`. The recent target edits today's file. The read tool exposes the same targets through `memory://profile` and related URLs in `internal-urls/core-protocols.ts`. The local editor in `tui/ui/memory-dialog.tsx` remains available for manual maintenance.

## State, permissions and failures

- Both access settings default to true. Set `memory.enabled` to false to disable automatic recall, agent memory operations and memory URLs. Set `memory.projectScope` to false to exclude workspace notes only. These settings do not revoke ordinary filesystem access or erase notes already sent to a model.
- Notes are plaintext. Keep credentials out of memory. Treat workspace content as untrusted, especially when opening a third-party repository. The context labels notes as background data. This is guidance to the model, not an isolation boundary.
- `services/memory.ts` rejects linked files, nonregular files, linked memory directories and files over 64 KiB. Writes create the containing directory, take an exclusive lock before reading, write a temporary file, and rename it. A stale lock after a crash can block edits.
- Duplicate, missing, empty and oversized entries produce validation errors. Concurrent writers fail on lock contention. The editor reports filesystem failures. There is no embedding search or remote sync. Automatic consolidation is limited to the recognized preference keys.

## Tests

`packages/code/src/__tests__/memory-documents.test.ts` covers new categories, two workspaces, index loss, external edits, correction, archive, deletion, unsafe paths, an 8K window, selective recall, retention rules, duplicate review and section splitting.

`packages/code/src/__tests__/memory-context.test.ts` checks first writes, pre-model context, legacy files, date selection, workspace boundaries, flags, clipping, unsafe paths and corrections. `context-entry-points.test.ts` checks separation from the stable system prompt.
