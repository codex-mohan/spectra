# LSP

> Language-server code intelligence plus automatic post-write formatting, diagnostics, and mid-conversation diagnostic injection.

## Source

- Tool: `packages/code/src/tools/lsp.ts` — schema, dispatch, read/write action classes.
- Actions: `packages/code/src/lsp/actions/{navigation,diagnostics,refactor,admin}.ts`.
- Client: `packages/code/src/lsp/client.ts` — lifecycle, document sync, push/pull diagnostics, `$/progress` readiness, registrations.
- Transport: `packages/code/src/lsp/connection.ts` — JSON-RPC over child stdio or a socket.
- Manager: `packages/code/src/lsp/manager.ts` — lazy clients, LRU cap, workspace edits, formatting, diagnostics.
- Mux: `packages/code/src/lsp/mux/{protocol,client,broker,daemon}.ts` — per-project daemon sharing servers across processes.
- Writethrough: `packages/code/src/lsp/writethrough.ts` — format → write → watched-file notify → inline/deferred diagnostics.
- Ledger: `packages/code/src/lsp/diagnostics-ledger.ts` — per-file dedupe and summary.
- Inbox: `packages/code/src/services/diagnostics-inbox.ts` — late diagnostics delivery to the active session.
- Linters: `packages/code/src/lsp/linters.ts` — Biome CLI diagnostics merged with LSP results.
- Servers/config: `packages/code/src/lsp/servers.ts` — 44 language defaults, filetype/root routing, settings merge.
- Executable resolution: `packages/code/src/lsp/executable.ts` — project-local bins first (`node_modules/.bin`, Python venvs, Ruby binstubs, Go `bin`), then `$PATH`; Windows launcher suffixes.
- Workspace checkers: `packages/code/src/lsp/checkers.ts` — project toolchain diagnostics when no language server is needed.
- Edits: `packages/code/src/lsp/edits.ts` — WorkspaceEdit text edits, file operations, diffs.
- Positions: `packages/code/src/lsp/positions.ts` — 1-based lines, `name#N` symbol columns.
- Post-write: `packages/code/src/lsp/post-write.ts`; registration in `packages/code/src/tools/index.ts`.

## Registration / gating

- Registered by `createBuiltinTools`.
- Permissions: read actions use `lsp`; write actions (`rename`, `rename_file`, `code_actions`, `format`, `reload`, `request`) use `lsp_write`. Both default to `ask`.
- Disabled with `tools.lsp.enabled: false`.
- Shared servers are on by default (`tools.lsp.shared`), falling back to a private process when the daemon or its entry is unavailable.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | enum | yes | `diagnostics`, `definition`, `type_definition`, `implementation`, `references`, `hover`, `symbols`, `rename`, `rename_file`, `code_actions`, `format`, `status`, `reload`, `capabilities`, `request`. |
| `file` | string | per action | File path; `"*"` runs a workspace diagnostics sweep. |
| `line` | number | no | 1-based line. |
| `symbol` | string | no | Text on the line; `name#N` selects the Nth occurrence. |
| `query` | string | no | Workspace symbol query, 1-based code-action index, or raw LSP method. |
| `new_name` | string | rename | New symbol or file name. |
| `apply` | boolean | no | Apply instead of preview (`rename`, `code_actions`). `format` applies by default. |
| `timeout` | number | no | Call deadline, 5–300 seconds. |
| `payload` | string | no | JSON payload for `request`. |

```jsonc
{
  "tools": {
    "lsp": {
      "enabled": true,
      "shared": true,
      "requestTimeout": 20000,
      "diagnosticsOnWrite": true,
      "formatOnWrite": false,
      "diagnostics": { "waitMs": 1500, "pull": true },
      "settings": {},
      "linters": { "biome": { "enabled": true, "command": "biome" } },
      "servers": {
        "kotlin": { "command": "kotlin-lsp", "filetypes": [".kt"], "rootMarkers": ["build.gradle.kts"], "languageId": "kotlin" }
      }
    }
  }
}
```

## Outputs

- Text: locations (`path:line:col`), hover, symbol trees, diagnostics, unified diffs, or JSON.
- `details`: `{ action, server, success, count?, files?, source? }`.
- Write/edit results include inline diagnostics; late results arrive as a compact `LSP` transcript note and as a message the model sees on its next turn.

## Flow

1. Resolve settings and return early when disabled.
2. Read actions request the server directly; write actions are gated by `lsp_write`.
3. Clients are lazy, keyed by `server:root`, shared through the mux daemon when available; the least recently used of four is disposed first. When several servers match a file (pyright/basedpyright/ty/ruff, `typescript-language-server`/deno), preference goes to one whose root markers apply, then to one whose binary is installed. Before spawning, the server command is resolved to an absolute executable: project-local bins are searched before `$PATH`, so a project-installed server works without a global install. A deterministic init failure is cached for three minutes; `reload` clears it.
4. Readiness is driven by the server's own `window/workDoneProgress/create` + `$/progress` notifications. A begin/report token whose title/message names indexing, initialization, analysis, loading, scanning, preparation or compilation is blocking; `end` releases it. Readiness-gated calls (`references`, workspace symbols, rename preparation/rename, code actions) and diagnostics wait for blocking progress to end, with a 10s deadline that returns degraded instead of hanging on a token that never ends. Non-indexing tokens (file watching) stay visible but do not block. Servers with no progress support keep the existing `waitMs`/cold-start fallback.
5. `diagnostics` prefers pull, then pushed diagnostics. A versioned publish for the current document is authoritative even if it arrived just before the wait began; an unversioned empty publish from a just-started server is treated as pre-analysis and never accepted for a versioned (post-write) check. `file:"*"` first runs the project's own toolchain checkers (`cargo check`, `npx tsc --noEmit`, `go build`, `pyright`) without needing a language server; if the workspace has no recognized marker it falls back to `workspace/diagnostic` and then to a single-window per-file sweep.
6. `status` lists live clients with their readiness state and active progress (`indexing · Indexing 50%`), plus configured-but-unstarted servers and recent init failures.
7. `rename` calls `prepareRename`, then previews or applies a WorkspaceEdit (text edits plus file operations). `code_actions` resolves actions when needed.
8. `format` requests formatting and applies the result.
9. Every successful `write`/`edit` runs the writethrough: optional format, document refresh/save, `workspace/didChangeWatchedFiles`, then diagnostics with a 500 ms inline budget.
10. Diagnostics that miss the budget are deduped per file and delivered to the inbox; the app appends them to the transcript and steers (streaming) or appends to agent history (idle).
11. Biome diagnostics are collected per file and merged with server diagnostics before dedupe.

## Transcript UI

- Call line: `⌕ lsp <action> <target> …` while running; no raw JSON.
- Result card: left border `c.info`, header `LSP`, action, target, rename arrow, summary, `✓/✗`.
- Diagnostics are grouped by severity (errors first), colored, and each line copies `file:line:col` on click.
- Navigation results are grouped by file with clickable locations.
- Hover renders markdown; rename/format previews use the diff component; clean diagnostics and empty results render inline.
- Late diagnostics use a distinguished `⌁ LSP · late diagnostics · HH:MM` note, expandable, and are injected into the model context.
- Home stats show `⌕ N LSP` while servers are running; stat glyphs use the Nerd Font set with plain fallbacks.
- Write actions prompt under `lsp_write` and include the file/symbol/rename target in the prompt details.

## Mux

- One daemon per project listens on `SPECTRA_LSP_MUX_SOCKET`.
- Each client link binds to a server key (`command`, `args`, `cwd`); one server process serves every link.
- Request ids are remapped per link; notifications are broadcast; server requests are forwarded to the first link.
- `initialize` results are cached; a released server lingers 5 minutes, the daemon exits after 15 minutes idle.
- A mux client owns only its socket, so `running` is derived from the socket connection and the daemon-owned server stays reusable: clients are not respawned between calls.
- `reload` and shutdown send `spectra/muxShutdown` to the daemon, which kills every server for that project (whole process tree on Windows, including `tsserver`/`typingsInstaller` children) before replying. If Windows taskkill fails, the daemon signals the direct server process. Descendant cleanup is best effort in that case. The daemon also stops its servers before exiting.
- `tools.lsp.shared: false` or `SPECTRA_LSP_MUX_DISABLE=1` forces private servers.

## State / persistence

- In-process clients/documents/diagnostics plus the mux daemon's server registry. No LSP state on disk.
- Diagnostics are keyed by the decoded filesystem path, not the raw URI. Servers differ in drive-letter case and percent-encoding (`file:///c%3A/...` vs `file:///C:/...`), so URI spellings and plain paths are normalized to one key before storage and lookup.
- Deferred diagnostics live in memory and are persisted as hidden system notes (`metadata.hiddenSystem`) when injected; session restore keeps them compact instead of rendering them as user prompts.

## Security

- Read/write action classes map to separate permissions.
- Edits and file operations are rejected outside the workspace root and checked by `PathSafety`.
- Raw `request`, `workspace/executeCommand`, and `reload` require `lsp_write`.
- Server stderr is retained for errors only.

## Errors

| Condition | Result |
| --- | --- |
| No server for extension | `No LSP server configured for <ext>` |
| Executable missing | `<server> is not available: "<command>" was not found in project bins or on PATH. Install it or configure tools.lsp.servers.` |
| Cached init failure | `<server> failed to initialize recently (<message>). Run lsp reload to retry.` |
| Rustup proxy without component | `rust is not available (LSP server exited: error: Unknown binary 'rust-analyzer.exe' ...). Run "rustup component add rust-analyzer".` |
| Binary/initialize failure | `<server> is not available (…). Install "<command>" or configure tools.lsp.servers.` |
| Timeout | `<method> timed out after Ns` (only when `timeout` is supplied; there is no implicit per-call deadline) |
| Rename refused | `the server refuses to rename this symbol` |
| Edit outside workspace | `Refusing to edit outside the workspace: <path>` |
| Unknown action | `LSP <action>: Unknown action …` |

## Limitations

- Multi-root workspaces are not supported; one root per client.
- Document sync is full-text `didChange`, not incremental ranges.
- Position encoding is advertised as UTF-16 only; servers that force UTF-8 are not converted.
- `file:"*"` prefers project toolchain checkers over LSP; partial-result streaming for `workspace/diagnostic` is not implemented. When the fallback LSP path advertises `workspace/diagnostic`, its result is authoritative: an empty workspace pull is reported as clean rather than falling back to a file sweep.
- Semantic tokens, signature help, inlay hints, code lens, call hierarchy, and document links are editor features and are not surfaced in the TUI.
- `rename_file` relies on `workspace/willRenameFiles` for reference updates; servers without it move the file without rewriting imports.
- Linter adapters currently cover Biome only; SwiftLint is not wired.
- Progress titles are not standardized. A blocking title that never ends degrades after the deadline; an unknown long-lived token is treated as non-blocking and only shown in status.

## Tests

- `packages/code/src/__tests__/lsp.test.ts` — navigation, hover, symbols, pull diagnostics, rename preview/apply, code actions, formatting, status/reload, writethrough inline/deferred/dedupe, Biome merge, mux server sharing, `$/progress` readiness (end, timeout/degraded, non-blocking watch tokens, status, diagnostics/workspace-symbol gating), cold-start diagnostics, single-window workspace sweep, abort handling, provisional-publish rejection, executable discovery, project-checker detection, configured-vs-running status, init-failure backoff, unsupported filetypes.
- `packages/code/src/__tests__/fixtures/fake-lsp.mjs` — framed fake server with diagnostics, navigation, rename, code actions, formatting, workspace pull, progress tokens, and shutdown.
- `packages/code/src/__tests__/fixtures/fake-biome.mjs` — JSON reporter fixture.

## Related

- [tool-registry.md](tool-registry.md), [permissions.md](permissions.md), [config.md](config.md)
