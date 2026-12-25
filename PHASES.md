# Spectra Phase Ledger

Single source of truth for scheduled work. `TODO.md` is the idea backlog; this file is the execution plan. Feature contracts live in `docs/features/`.

**Branch:** `feat/new-beginning`. One phase per PR-sized batch.

## Execution protocol

1. Read the phase end to end. Re-verify the **Reference** citations; if a cited file moved or changed, update this file before writing code.
2. Implement the **Steps** in order. Do not pull work forward from a later phase.
3. Run **Verification** exactly as written. A phase is not done because tests pass; it is done when the acceptance list is observed.
4. Update the affected `docs/features/*.md` page and this phase's status in the **same commit**.
5. Add one changeset per phase (`bun run changeset`), scoped to the touched packages.
6. Commit format: `code(feat) <phase outcome>` or `code(fix) …`; no phase numbers in the subject.

Global checks for every phase: `bun run lint`, `bun run test`, `bun run build`, and `bun run docs:build` when a docs page changed.

## Non-negotiable Spectra invariants

Reference work informs **behavior**, never architecture. Every phase preserves:

- **Independent native SDKs** — TypeScript and Rust share design shapes, not code, bindings, or runtime. **SDK purity, app pragmatism:** the SDKs (`packages/ai`, `packages/agent`, `crates/*`) contain no bindings or FFI; the app layer (`packages/code`) may use native FFI or bundled native binaries where justified.
- **Construction kit** — primitives over policy. Capabilities live in the app layer or plugins, not baked into the SDKs.
- **TypeScript core** — `EventStream`/`AsyncIterable` events, provider registry, `defineTool` + Zod, class-based `Agent`, hooks. Do not replace them with another harness's runtime model.
- **Rust core** — zero unsafe, rustls, `thiserror` + `miette`, builder patterns.
- **Spectra-owned persistence** — SQLite sessions, workdir-keyed shadow-git snapshots, layered JSON/JSONC config. Do not import foreign storage models.
- **TUI** — React + OpenTUI. No alternate renderer.
- **One policy layer** — permissions, path safety, SSRF, doom loop. Every new tool routes through it.

Do not port mechanisms that assume another harness's runtime: model-role chains, internal URL protocols (`proc://`, `agent://`), Eval preludes, broker/mux transports, or external settings discovery. Reproduce the user-visible behavior with Spectra primitives, or leave it out.

## Status

| Phase | Scope | Size | Status | Depends on |
|---|---|---|---|---|
| UI1 | Separate cache reads from turn usage on stream and replay | M | done | 0 |
| UI2 | Show live turn and child activity | M | done | UI1 |
| UI3 | Fold large text and scroll the editor | M | done | UI2 |
| UI4 | Browse providers with compact model stats | M | done | UI3 |
| UI5 | Preview tool images in capable terminals | M | done | UI4 |
| UI6 | Keep the footer busy through streaming and tool transitions | S | done | UI5 |
| UI7 | Interrupt connecting and streaming runs promptly and deliver tool previews during execution | M | done | UI6 |
| 0 | Documentation and phase infrastructure | M | done | — |
| 1 | Input and exit contract | S | done | 0 |
| 2 | Web search + shared network egress | M | done | 1 |
| 3 | LSP tool and edit diagnostics | L | done | 1 |
| 3.5 | Permission approval model (tiers, modes, scoped grants) | M | done | 2 |
| 4 | Subagent lifecycle: fan-out, background, steer, pause/resume/restart | L | done | 1 |
| 4.5 | Loop and output guards: repetition, bloat, identical calls | M | done | 4 |
| 5 | Settings registry, tabbed UI, config CLI | L | done | 1 |
| 6 | Browser automation | L | done | 5 |
| 7 | Plugin system | XL | done (MVP) | 4, 5 |
| 9.5 | First-run onboarding and setup | M | done | 5 |
| 9.6 | Test reliability: ACP client and flaky suites | S | done | — |
| 9 | Trust, distribution and evidence (parent of 9A–9F) | XL | in progress | 9.5, 9.6 |
| 9C | Structured memory and automatic retrieval | L | done | 5, 7 |
| 9A | Runtime, instruction and tool audit | M | done | 9C |
| 9B | Shared coding runtime and headless CLI | L | done | 9A |
| 9D | Reproducible benchmark baseline | L | done | 9B |
| 9E | Branchcut native search | L | done | 9D |
| 9F | Standalone distribution and signed releases | L | planned | 9E |
| 10 | Context engineering and local models | L | in progress | 9 |
| 11 | Verification and failure recovery | L | planned | 10 |
| 12 | Model-specific harness optimization | M | planned | 11 |
| 13 | SDK developer experience and integration review | L | planned | 12, SDK-1 through SDK-5 |
| 14 | Persistent daemon, schedules and triggers | XL | planned | 13 |
| 15 | Sandboxing and unattended permissions | XL | planned | 14 |
| 16 | Advanced TUI and review workflows | L | planned | 15 |
| 8 | Adaptive agent profiles (recursive refinement) | XL | blocked | 5, 7, 16 |

**Phase 9 progress.** Structured memory (9C), the [runtime audit](AUDIT-9A.md) (9A), the [shared runtime and headless CLI](docs/features/headless.md) (9B), the benchmark baseline (9D) and [Branchcut search](docs/features/search.md) (9E) are complete. Phase 9F remains planned.

**SDK work.** [SDK-1, SDK-2 and SDK-3](#sdk-delivery-track) are complete for the TypeScript SDK. SDK-4 through SDK-8 are implementation-complete pending the deferred documentation pass.

**Tracking rule** — Keep scheduled work here and unscheduled ideas in [TODO.md](TODO.md). The global checks above apply alongside each phase's verification. For Phase 9, update the slice row and its feature contracts with each completed slice.

---

## Phase 0 — Documentation and phase infrastructure

**Goal:** every existing subsystem has a contract page; every future change has a place to record itself.

**Current state**

- `docs/features/README.md` indexes 33 rows; only `README.md` and `_TEMPLATE.md` exist.
- `AGENTS.md` references both plus this file and states the update rules.
- Stray compiled output untracked: `packages/code/src/tools/hashline/{format,snapshots,types}.js`.

### Steps

1. Delete the three stray `.js` artifacts; confirm `packages/code/tsconfig.json` emits to `dist/` only.
2. Write runtime pages: `agent-loop.md`, `providers.md`, `tool-registry.md`.
3. Write tool pages: `read.md`, `write.md`, `edit.md`, `hashline.md`, `shell.md`, `search.md`, `web-fetch.md`, `todo-tool.md`, `memory-tool.md`.
4. Write integration pages: `mcp-client.md`, `acp-server.md`, `custom-tools.md`, `permissions.md`.
5. Write service pages: `sessions.md`, `snapshots.md`, `config.md`, `model-service.md`, `custom-providers.md`, `context-compaction.md`, `skills.md`.
6. Write app pages: `tui-shell.md`, `commands-templates.md`, `doctor.md`.
7. Add `docs/features` to the VitePress sidebar (`docs/.vitepress/config.ts`, "Internals" group).
8. Cross-check every index row has a file; remove or add rows to match reality.

**Page standard:** Source (entry file), Registration/gating (config key + permission name), Inputs table, Outputs (result shape + events), numbered Flow, State/persistence, Security, Errors table, Limitations in prose, Tests, Related.

### Verification

- `bun run docs:build` succeeds; the Internals group renders.
- Script check: every link in `docs/features/README.md` resolves.
- `git status` shows no untracked `.js` under `src/`.

**Acceptance**

- Every `pending` row has a page with no empty section.
- Each page names a test file or the manual verification used.
- `AGENTS.md` rule is present and accurate.

**Non-goals:** rewriting existing VitePress docs. **Risk:** pages rot — the AGENTS.md same-commit rule is the mitigation.

---

## Phase 1 — Input and exit contract

**Goal:** one owner for Esc and exit keys; no keystroke destroys a draft or skips teardown.

### Reference (oh-my-pi)

- Esc is one ordered ladder in `modes/controllers/input-controller.ts` `editor.onEscape` (~468-612): MCP-test handlers → side panels → command report → compaction/handoff/retry abort (main view only) → speech stop → loop pause → focused agent (clear text, else unfocus; never interrupt) → collab abort → loading animation → bash abort/mode exit → eval abort/mode exit → streaming abort → **non-empty draft = do nothing** → empty draft = double-Esc (500 ms) opens rewind/tree, configurable `none`.
- Named, rebindable actions (`tui/src/app-keybindings.ts`): `app.interrupt` Esc, `app.clear` Ctrl+C, `app.exit` Ctrl+D, `app.suspend` Ctrl+Z.
- Ctrl+C clears the draft (recallable via Up; bounded 100 entries; not persisted). Double Ctrl+C within 500 ms exits. Ctrl+D exits and doubles as forward-delete when the buffer is non-empty.
- Teardown is one memoized path (`modes/session-teardown.ts`): snapshot draft → `saveDraft(text)` (empty clears the sidecar) → `disposeSession()`; `isShuttingDown`/`teardownFailed` guard re-entry.
- Draft sidecar is consumed on resume (`sessionManager.consumeDraft()`).

### Spectra current state

| Behavior | Evidence |
|---|---|
| Ctrl+C calls `renderer.destroy()` directly | `tui/hooks/use-app-keyboard.ts:267-269` |
| Esc needs two presses to interrupt; footer says so | `use-app-keyboard.ts:277-310`, `tui/footer-status.ts:21,48` |
| Esc exits child view | `tui/app.tsx:702-707` |
| `exitOnCtrlC: false`, alt screen | `tui/index.tsx:31` |
| Tip advertises nonexistent `:q` | `tui/tips.tsx:5` |
| Draft lives only in component state | `use-app-keyboard.ts` |

### Steps

1. Add `tui/input/escape-ladder.ts` with the ordered ladder: dialog → palette → autocomplete → approval (Esc = deny) → child view → compaction abort → streaming abort → non-empty draft no-op → empty-editor double-Esc (default `none`).
2. Add `tui/input/exit.ts`: `clearDraft()`, `exitNow()`, 500 ms `lastClearAt`, single `shutdown()`.
3. Wire `use-app-keyboard.ts` to the ladder; delete `interruptArmed` and the two-press path; update footer hints to `esc interrupt`.
4. Implement `shutdown(reason)`: idempotent; 2 s cleanup budget — abort stream → flush session → close MCP clients → cancel background tasks → save draft → `renderer.destroy()` last.
5. Add `services/draft-store.ts`: `save(sessionId, text)`, `consume(sessionId)`, `clear(sessionId)` at `<configDir>/drafts/<sessionId>.txt`; save on shutdown, consume when a session is loaded, clear on submit.
6. Bind Ctrl+D to exit; Ctrl+C clears when text exists, arms exit when empty.
7. Remove the `:q` tip. Keep Ctrl+L clear-conversation tip.
8. Write `docs/features/input-lifecycle.md` with the ladder table and exit sequence.

**Adaptation:** Spectra has no rewind/tree, so the empty-editor double-Esc action defaults to `none`; the slot stays for later. Drafts use a plain file, not SQLite (no migration, survives a locked DB). Keys are not rebindable in this phase.

### Verification

- `bun run test` — `tui-input-lifecycle`, `prompt-submit-lifecycle`, new `exit-contract`.
- Manual TUI: launch, type text, Esc (alive), Esc empty (alive), submit a stream + Esc once (aborts), Ctrl+C with draft (clears), Ctrl+C twice (exit 0), Ctrl+D (exit 0), `grep -r ":q" src/` empty; draft restore is covered by unit tests because no provider is configured in the smoke environment.

**Acceptance**

- Idle Esc never exits and never clears a draft.
- One Esc aborts streaming; partial message retained.
- Esc closes only the topmost surface.
- Ctrl+C clears, double Ctrl+C exits, Ctrl+D exits.
- Exit flushes session, closes MCP clients, cancels jobs, writes the draft.
- Resume restores the draft; `:q` appears nowhere.

**Non-goals:** rebindable keys, suspend, Vim mode, signals beyond SIGINT.

---

## Phase 2 — Web search and shared network egress

**Goal:** provider-chained search with honest failure reporting and one guarded fetch path.

### Reference (oh-my-pi)

- `web_search` (`web/search/index.ts`) over a lazy provider registry; **no provider param**; candidates from the `web` model-role chain, tried **sequentially**.
- Schema `query`, `recency`, `limit`, `max_tokens`, `temperature`, `num_search_results`; adapters clamp.
- Output `formatForLLM`: answer (if any), sources `[n] title (age)` + URL + 240-char snippet, citations, related, up to 3 queries at 120 chars.
- Failures return text + `details.error`; multiple failures aggregate. Per-provider timeout default 60 s, max 300 s.
- `query.ts` parses Google-style directives and leniently post-filters, emitting a `Note:` when relaxed.
- Bodies byte-capped (2 MiB); **no SSRF guard in this layer**.

### Spectra current state

- No `web_search`. `web_fetch` calls `fetch()` directly (`tools/web-fetch.ts:24`), 15 s timeout; the security wrapper checks SSRF on the **initial URL only** (`tools/index.ts:137`), redirects are not re-checked, and the tool is in `SKIP_PERMISSION_CHECK` (`tools/index.ts:57`). `SpectraConfig` has no `tools` block.

### Steps

1. Extend config: `tools.webSearch.{providers,maxResults,timeoutMs}` with defaults `['brave','tavily']`, 5, 60 000.
2. Add `tools/network.ts` `safeFetch(url, init, guard)`: parse → SSRF check → redirect policy → timeout → byte cap.
3. Refactor `web-fetch.ts` onto `safeFetch`; remove it from `SKIP_PERMISSION_CHECK`; permission pattern = hostname. `safeFetch` must re-check SSRF on every redirect hop, not only the initial URL.
4. Add `tools/web-search/`: `types.ts`, `providers/base.ts`, `providers/brave.ts`, `providers/tavily.ts`, `provider.ts` (lazy registry + chain), `query.ts` (directives + lenient filter), `format.ts`, `index.ts` (tool).
5. Chain execution: sequential, per-provider timeout, skip unavailable, aggregate failures; return `details.error`, never throw.
6. Register in `createBuiltinTools`; include in agent tool filters; add `web_search`/`web_fetch` to the permission UI categories.
7. Write `docs/features/web-search.md` and update `web-fetch.md`.

**Adaptation:** no model-role chain — the chain is an explicit config list of two API adapters. SSRF is a deliberate addition (the reference has none). Scrapers, grounded providers, and role-based fallback are out of scope.

### Verification

- `bun run test` — provider fixtures (all-success, first-fails, all-fail, missing key, 429), SSRF rejection before request, directive parsing + relaxation note.
- Manual with a real key: one query returns results; unset key gives the config-naming error and makes no request.

**Acceptance**

- Valid key returns ≥1 result with title, URL, snippet.
- First provider failure falls through; both failing yields the aggregated message.
- Missing keys produce an actionable error and no network call.
- Both network tools reject loopback/private hosts unless whitelisted.
- `web_fetch` prompts under the default `ask` policy.

**Non-goals:** scrapers, model-grounded search, role chains, caching.

### Follow-on fixes delivered before Phase 3

- **Home footer:** folder/branch Nerd Font glyphs, ahead/behind, changed/untracked/conflict counts, width-aware truncation, async polling, last-good retention through transient git failures.
- **About panel:** gradient S mark, compact six-row layout, live runtime/platform/config values, clickable repository URL.
- **Runtime performance:** removed `useRef(expensive())` eager evaluation (git status ran synchronously on every render), lazy `SessionStore`/`PromptHistoryService`/`SnapshotManager`, per-frame delta coalescing, memoized transcript/composer, stable session-state API, draft state committed only for `/` and `@` input.
- **Known issue (deferred):** the streaming markdown tail can render raw syntax for up to one frame because OpenTUI's `streaming` mode keeps the trailing block provisional. Candidate fixes: `streaming={false}` per update, or `internalBlockMode: "top-level"`.

---

## Phase 3 — LSP tool and edit diagnostics

**Delivered beyond the original scope:** project mux daemon (cross-process shared servers), writethrough format/diagnostics for every write and edit, inline + deferred diagnostics with ledger dedupe injected into the session, Biome adapter, watched-file notifications, `prepareRename`, `codeAction/resolve`, document-create/rename/delete operations, workspace pull diagnostics, position-encoding advertisement, `willSave`/`didSave`, and separate `lsp`/`lsp_write` approvals.

**Goal:** code intelligence from real servers plus post-edit diagnostics.

### Reference (oh-my-pi)

- One `lsp` tool (`lsp/tool.ts`) with 14 actions: `diagnostics`, `definition`, `type_definition`, `implementation`, `references`, `hover`, `symbols`, `rename`, `rename_file`, `code_actions`, `status`, `reload`, `capabilities`, `request`.
- Params `action`, `file` (glob / `"*"`), `line` 1-indexed, `symbol` (text → column, `name#N`), `query`, `new_name`, `apply` (rename applies unless `false`; code actions list unless `true`), `timeout` 5–300 s, `payload`.
- Custom Content-Length JSON-RPC (`jsonrpc/message-framing.ts`); per-identity client cache; `initialize`; `$/cancelRequest` on abort.
- `lsp/defaults.json` (~55 servers: command, args, fileTypes, rootMarkers, isLinter); requires root marker + resolvable executable.
- Unopened files are opened; externally changed files reconciled with `didChange`; symbol required for project-aware servers.
- Workspace edits validated with rollback safety; `rename_file` edits then moves and sends `workspace/didRenameFiles`.
- Post-write diagnostics: inline 500 ms budget (`lsp/writethrough.ts`), late results deferred (`deferred-diagnostics.ts`).
- Approval: read-only actions read; `rename`, `rename_file`, `code_actions`, `reload`, `request` write regardless of `apply`.

### Spectra current state

- No LSP client or tool; `tree-sitter` is for parsing/highlighting only.

### Steps

1. `lsp/framing.ts`: Content-Length reader/writer with abort-safe streams.
2. `lsp/client.ts`: spawn, initialize/initialized, request map, timeout, `$/cancelRequest`, diagnostics cache, crash detection, `applyWorkspaceEdit` request handling.
3. `lsp/config.ts` + `lsp/defaults.json`: merge project/user overrides; filter by root markers and executable presence; file→server routing.
4. `lsp/manager.ts`: per workspace+server clients, lazy start, idle stop 10 min, max 4, shutdown hook.
5. `lsp/positions.ts` + `lsp/symbols.ts`: 1↔0 indexing, `name#N` resolution, URI↔path.
6. `lsp/edits.ts`: WorkspaceEdit → validated text edits; workspace boundary enforced through `SecurityManager`; rename-file ordering.
7. `tools/lsp.ts`: all 14 actions; `apply` semantics; approval classes; `details.success`/`serverName`.
8. `lsp/diagnostics.ts`: inline 500 ms wait + deferred queue; wire `write`/`edit` results.
9. Shutdown integration; `docs/features/lsp.md`.

**Adaptation:** private process per server only — no broker mux/`lspmux`, no plugin-contributed servers, no custom linter adapters, no format-on-write. Diagnostics only.

### Verification

- `bun run test` — fake stdio server (initialize/didOpen/definition/diagnostics), `name#N`, edit rejection outside workspace, rename preview/apply, deferred handoff.
- Manual on this repo: diagnostics on a TS file; references for an exported symbol; rename preview diff.

**Acceptance**

- Real compiler diagnostics for TS.
- Cross-file references.
- Rename previews then applies; `rename_file` moves and updates imports.
- Missing server → named binary error, no hang.
- Diagnostics after `write`/`edit` appear inline or next turn.

**Non-goals:** DAP, formatting, broker sharing, workspace-wide diagnostics fan-out.

---

## Phase 3.5 — Permission approval model

**Goal:** replace tool-name prompts with capability tiers and modes.

**Delivered:** `read`/`write`/`exec`/`network` tiers, `always-ask`/`write`/`yolo` modes with **default `write`**, tool policy overrides (`tools.approval`), all-target rule evaluation (any deny wins), external-path prompts independent of mode, scoped “always” grants (file/dir/command/host/action), immediate failure without an interactive UI, actionable denial reasons, `bash` no longer auto-allowed, `lsp`/`lsp_write` action classes, `shell`/`bash` policy aliasing, live config reload (1 s cache), and `permissions` rule-array support.

---

## Phase 4 — Subagent lifecycle, jobs, auto-background

**Goal:** children and long-running tools are first-class jobs the parent can start, inspect, steer, pause, resume, restart, cancel, and wait on — including promoting a foreground process to the background when the user sends a new message mid-run.

### Reference (oh-my-pi)

- Batch `{ context, tasks[] }`: one spawn per item; unique names; per-item agent/output schema.
- `AsyncJobManager` one job per spawn; status `running|completed|failed|cancelled` plus a `queued` flag; per-owner delivery sink.
- `wait` has an empty schema, returns on the first settled owned job or message, 30-minute cap, consumes delivery.
- Live steering and inspection ride `agent://` and `proc://`; idle agents park and revive from JSONL.
- `auto-background.ts`: long-running bash is promoted on an incoming message; the tool result becomes `Backgrounded as job <id>; result will be delivered automatically.` and the process keeps running.
- Failed spawn → `failed`; agent remains interrogable.

### Spectra current state

- `backgroundTasks` registry: `running|completed|error|cancelled`, no persistence, no delivery ledger, no pause/resume.
- `task` merges `tasks[]` into one prompt and one child; `background` returns a `task_id`; `task_id` replay starts a new agent; `result.error` is recorded as completed.
- No `job`/`irc` tools; `/background-tasks` only promotes/cancels.
- `submitPrompt` while streaming queues steering; a long foreground tool still blocks the next step until it finishes.

### Concurrency model (the part that must be boring)

**Single-writer rule.** Only `JobRegistry` mutates job state. Tool execution code never writes status directly; it calls `transition(jobId, expected, next, patch)`.

**Ownership.** Every job carries `ownerSessionId`. Delivery, pause, resume, restart, and probe are scoped to the owner. A session switch does not redirect deliveries.

**Generations.** Each run attempt has `generation` (monotonic). Callbacks from an older generation (`complete`, `error`, `progress`, deferred diagnostics) are ignored after `restart` or `resume`. The abort controller is per generation.

**Exactly-once delivery.** A job has `deliveredAt`. Completion marks `settledAt`; the delivery engine claims with a CAS (`deliveredAt IS NULL`), then injects. `wait` consumes by setting `consumedAt`; a job cannot be both consumed and delivered.

**Promotion token.** A foreground execution races `executionPromise` against `promotionSignal`. First to settle sets `outcome` (`inline` or `promoted`) via a token object; the loser is a no-op. Promotion never aborts the underlying work.

**Serialized persistence.** All SQLite writes go through one async queue per store; no interleaved transactions.

**No cross-await state reads.** Transition decisions read state from the registry, not from a stale local copy captured before an await.

### Auto-background semantics

Triggers (config `tasks.autoBackground`):

```jsonc
{
  "tasks": {
    "autoBackground": {
      "onUserMessage": true,      // default
      "afterMs": 0,               // 0 = off
      "outputThresholdBytes": 65536
    }
  }
}
```

- **Incoming message while a foreground tool runs:** the session submits a *promotion request* for the active tool call before queueing steering. If the tool has not already produced a result, its job is registered and the tool returns `Backgrounded as job <id>; result will be delivered automatically.` Steering still applies at the next step boundary.
- **Threshold promotion:** `afterMs`/`outputThresholdBytes` promote without a message; disabled by default.
- Promotion does not apply to tools marked non-backgroundable (`read`, `edit`, `write`, `lsp`, permission dialogs). Only `shell`, `task`, `browser` (later), and background-capable tools.
- If the tool settles at the same moment as promotion, execution wins: promotion is discarded, no job, no duplicate result.
- If the user cancels the turn after promotion, the job keeps running unless the cancel reason is `user-abort`; then it is cancelled.

### Job state machine

```
queued -> running -> paused -> running -> completed
             |          |
             +-> failed |-> cancelled
completed|failed|cancelled|paused -> queued (restart)
```

`transition(jobId, allowedFrom[], next, patch)` is single-shot. `pause` sets `pauseRequested`; the runner applies it at the next step boundary after the active tool call finishes, persists messages, then transitions to `paused`.

### Job tool (`tools/job.ts`)

| Op | Contract |
| --- | --- |
| `list` | Owned jobs with status, elapsed, agent, description. |
| `status` | One job: state, activity, attempts, usage, timestamps. |
| `probe` | Read-only live detail: current turn/tool, retry attempts, last 8 KB output. Never consumes delivery. |
| `transcript` | Paged messages from memory while running, from the session file after settle. Bounded 500 KB / 5 000 lines. |
| `wait` | `ids?`, `mode: first|all` (default `all`), `timeoutMs` 30 s / max 300 s. Returns a snapshot; timeout never cancels. Marks returned terminal jobs consumed. |
| `send` | Queue a message: running → next step boundary; paused/idle → revive; completed → reject. |
| `pause` | Queued → paused immediately. Running → finish current tool, abort turn with `paused`, persist, transition. |
| `resume` | New generation from persisted messages, optional instruction. |
| `restart` | `from: start|checkpoint`; new generation; `start` clears transcript and reuses original prompt. |
| `cancel` | Terminal; abort current generation; remove from queue. |

### Race table (must have tests)

| Race | Resolution |
| --- | --- |
| Tool completes as promotion fires | Execution wins by token; no job. |
| Promotion fires after tool returned | Promotion request rejected (no active tool). |
| New message while already promoted | Steering only; no second promotion. |
| `wait` returns job while completion delivery is in flight | Delivery claim is CAS; exactly one path wins. |
| `cancel` vs completion | Terminal CAS; loser ignored. |
| Pause during tool execution | `pauseRequested`; transition after tool settles. |
| `restart` while running | Abort generation N, await settle, start N+1; stale callbacks ignored. |
| Resume while previous generation still cleaning up | `settling` guard; resume waits or returns “still pausing”. |
| Process exits with running jobs | Startup marks orphans `paused` with reason `interrupted by exit`. |
| Duplicate completion after resume | Generation check rejects. |
| Probe during transcript write | Snapshot copy; never blocks the runner. |
| Session switch | Delivery only to `ownerSessionId`; no cross-session injection. |
| Two `job wait` calls | Both get snapshots; consumption is idempotent. |
| Child settles before registry insert | Insert-then-attach; runner started only after insert. |

### Persistence

`jobs` table: `id`, `parent_session_id`, `child_session_id`, `agent`, `description`, `prompt`, `state`, `pause_requested`, `queued_at`, `started_at`, `finished_at`, `settled_at`, `delivered_at`, `consumed_at`, `generation`, `result`, `error`, `retry_attempts`, `last_checkpoint_at`.

### Failure handling

Carried from the earlier plan: classification (retryable vs permanent), replay-safety veto, wall clock, soft request budget, stall timeout, missing-report reminders, interrupted-turn repair, crash → `failed`, parent Esc → cancel, parent exit → pause.

### UI

- `/background-tasks`: status, elapsed, pause/resume/restart/cancel, probe.
- Transcript card for `task`/`job`: one row per child, status color, click to probe.
- Footer: count of running jobs for the session.

### Tests

- Registry transition matrix, including illegal transitions.
- Promotion at completion, promotion after completion, promotion while already promoted.
- New message during long tool: steering delivered, job created, result delivered once.
- `wait` first/all/timeout; consumption prevents duplicate delivery.
- Pause/resume/restart with generation isolation; stale completion ignored.
- Orphan recovery on startup.
- Probe/transcript without consumption.
- Failure: retry, failure after committed output, wall clock, stall, crash.
- Load: 3 children, one paused, one cancelled, one completed; delivery ordering by settlement.

### Steps

1. Schema + `JobRegistry` with transitions, generations, delivery fields, serialized SQLite queue.
2. Delivery engine (claim → inject → mark) and consumption integration.
3. `task` fan-out: one child per item, insert-then-run, per-child abort controller.
4. `job` tool with all operations and bounded outputs.
5. Auto-background: promotion request hook in `submitPrompt`, race in the tool wrapper, config.
6. Pause at step boundary; resume/restart with generation guards.
7. `irc` tool for steering.
8. Failure handling module (classification, replay safety, budgets, repair).
9. UI: `/background-tasks`, transcript cards, footer count.
10. Tests above.

**Non-goals:** worktree isolation, cross-process job daemon, pausing inside a single tool call.

### Delivered

- `JobRegistry` + `JobStore` (`bun:sqlite`/`better-sqlite3`) with compare-and-set transitions, generations, settlement/delivery/consumption, startup orphan recovery.
- Auto-background promotion in the tool wrapper with a single-winner token; foreground `task` promotion and shell promotion share `autoBackground`.
- `task` fan-out: one child and job per item, shared context, reporting precedence, bounded concurrency (`tasks.maxConcurrency`, default 4), wall clock (`tasks.maxRuntimeMs`), one retry for retryable transport errors with no committed output.
- `job` tool: list/status/probe/transcript/wait/send/pause/resume/restart/cancel, owner scoping, 30 s default / 300 s max wait.
- `irc` tool: steer running jobs or resume paused ones; inbox delivery.
- Pause at the agent step boundary via `requestPause`; resume/restart restore child history with generation guards.
- UI: `/background-tasks` lists active jobs, footer shows `⚙N` active jobs, completion delivery is exactly-once.
- Tests: transition matrix, generation isolation, delivery claim/consume, orphan recovery, promotion waiter behavior, task prompt contract.

### Remaining limitations

- Auto-background thresholds (`afterMs`, `outputThresholdBytes`) are not implemented; only message-driven promotion is active.
- Job transcripts are read from the child session store; there is no separate in-memory buffer while running.
- `wait` polls; no push notification.

## Phase 4.5 — Loop and output guards

**Goal:** stop runaway generation and unbounded tool output without imposing progress heuristics on legitimate exploration.

### Delivered

- `packages/agent/src/repetition.ts`: bounded-tail suffix repetition detector (4 × 24-character units, alphabetic content required, text/thinking separated).
- Agent wiring: interrupt aborts the provider stream, ends the turn with a repetition error, and never retries; `'warn'` emits once and continues. Resets per assistant message.
- Output warning: tool text ≥ `safety.outputBloat.warnBytes` (default 50000) emits a `safety` event; no behavior change to the result.
- `security/output-guard.ts`: above `truncateBytes` (default 200000) the host stores the full body via `ArtifactStore`, then trims to 40K head + 40K tail with an `artifact://` marker. `read`/`grep`/`glob` exempt.
- Existing `DoomLoopDetector`: thresholds configurable; `security.doomLoop.ask` opts into an approval prompt; explicit allow clears the identical-call count.
- Safety events surfaced in the TUI as toasts and in ACP `session/update` payloads.

### Acceptance

- A repeated fixture stream fires exactly one `safety` event and one `agent_end`; provider called once.
- Numeric/whitespace runs and cross-block text/thinking never fire.
- Warn mode leaves the turn successful.
- Oversized tool output leaves an artifact and a recoverable marker; small output and exempt tools are untouched.
- No progress heuristic exists; read-only sessions are never paused.

### Tests

`packages/agent/src/__tests__/safety.test.ts`, `packages/code/src/__tests__/output-guard.test.ts`, `packages/code/src/security/__tests__/doom-loop.test.ts`, `packages/code/src/__tests__/acp-safety.test.ts`.

**Non-goals:** no-progress hard stops, convergence enforcement, cross-turn narration detection.

## Phase 5 — Settings registry, tabbed UI, config CLI

**Goal:** one schema registry drives UI, CLI, validation, and docs.

### Reference (oh-my-pi)

- Ten tabs (`settings-defs.ts` `SETTING_TABS`): appearance, model, interaction, context, memory, files, shell, tools, tasks, providers; sections; fuzzy cross-tab search; changed badges; muted non-matches.
- `config/registry.ts` validates/normalizes; `settings.ts` stages writes with 100 ms debounce, file lock, atomic write, re-read to preserve disjoint edits.
- Precedence defaults ← global ← project ← CLI overlays ← runtime ← env; env values shown as overrides, never persisted.
- CLI `config list|get|set|reset|path` with typed parsing and `--json`; credentials masked in `list`.
- Live reload with debounce; invalid layer keeps last-good values.
- Project settings scoped to `<cwd>/.omp/`, no ancestor walk.

### Spectra current state

- `tui/ui/settings-dialog.tsx` single list; separate model/providers/MCP/permissions/thinking/usage dialogs.
- `SpectraConfig` is hand-written in `services/config.ts`; recursive merge with name-keyed merge; no schema metadata, no config CLI, no global/project distinction in UI.

### Steps

1. `config/registry.ts`: entries `{ path, type, tab, section, description, default, validator?, apply, scope, secret? }`; derive `SpectraConfig` from the registry.
2. Enumerate existing config keys into entries (model, provider, theme, shell, logLevel, permissions, security, providers, memory, skills, commands, references, mcp, plugins). New phase keys added as they land.
3. Atomic writes: temp file + rename, 100 ms debounce, re-read under lock, preserve disjoint changes.
4. Live reload watch on global/project files; last-good on parse failure.
5. CLI `spectra config list|get|set|reset|path` with typed parsing and `--json`; mask secrets in `list`.
6. `tui/ui/settings/`: tab rail (10 tabs), sections, fuzzy search, changed badges, Enter edit, Esc close, scope badge, `restart` pending badge.
7. Move model/provider/MCP/permission/thinking/theme controls into tabs; keep deep-link commands that open the right tab.
8. `docs/features/settings.md` + update `config.md`.

**Adaptation:** JSON/JSONC instead of YAML (existing format, no migration). No profiles, no XDG relocation, no external-harness settings discovery. Debounce + atomic locked writes adopted directly.

### Verification

- `bun run test` — registry round-trip; validator rejection leaves file untouched; scope routing; debounce coalescing; component navigation/search.
- Manual: change model + permission, restart, verify; `spectra config get model` matches the UI.

**Acceptance**

- Ten tabs, keyboard-only navigation, fuzzy search.
- Changes persist; project scope writes `.spectra/spectra.json` with badge.
- Invalid values never write.
- CLI and UI agree; secrets masked.
- No setting remains only in a legacy dialog.

**Non-goals:** YAML migration, profiles, importing other harnesses' settings.

### Delivered

- `config/registry.ts`: 10 tabs, 47 settings, compile-time `SettingPath` checks, typed parsing/validation, defaults, secret and restart flags.
- Scoped reads (`project > global > default`) and atomic locked writes that re-read before merging; 100 ms `SettingsWriter` debounce.
- `watchConfigFiles` with 100 ms debounce and last-good behavior on invalid JSON.
- `spectra config list|get|set|reset|path` with `--scope` and `--json`; secrets masked in `list`.
- Ten-tab TUI editor (`ui/settings-dialog.tsx`): section labels, fuzzy search across tabs, scope toggle, changed/reset/restart badges, inline editing with validation.
- Deep links: `/settings` (`/config`), `/theme`, `/permissions`.
- Legacy controls remain shortcuts, but every config key is editable from the registry-driven editor; no setting is JSON-file-only.
- Docs: `docs/features/settings.md`, `config.md`; registry/CLI tests.

### Remaining limitations

- Complex arrays/objects are edited as raw JSON rather than structured forms.
- Theme values persist but the palette is static.
- Restart badges are advisory.

---

## Phase 6 — Browser automation

**Goal:** agent-driven browser control with explicit lifecycle and host policy.

### Reference (oh-my-pi)

- Not an AgentTool: host facade + Eval prelude `browser` (`tools/browser.ts`, `browser/prelude.{js,py}`), `browser.enabled`, approval `exec`; host actions `open`, `close`, `run`, `call`, `tabs`, `targets`.
- `tab.observe/ariaSnapshot/click/type/extract/screenshot/waitFor*/run`; numeric `observe()` ids (CDP `backendNodeId`+`loaderId`) and `[ref=eN]` ARIA refs; stale refs need a new observe.
- Modes: managed Chromium, spawned `app.path`, attached `app.cdp_url`, relay, Tern, cmux.
- Per-tab `allowed_domains`, downloads dir, `persist`, `headed`, `ignore_https_errors`.
- Screenshots to `browser.screenshotDir`; model images capped 1024×1024/150 KiB.
- Owned tabs freeze at turn settle; idle close 1800 s; relay/attached/spawned not auto-closed.
- Safety: approval tier + hostname allowlist; **no SSRF**.

### Spectra current state

- No browser tooling or Chromium dependency.

### Steps

1. Add `puppeteer-core`; resolve binary: `SPECTRA_CHROME_PATH` → config channel → OS paths; actionable error otherwise.
2. `browser/manager.ts`: managed/spawn/attach modes, per-session tab registry, single-flight opens, freeze at turn end, idle close, crash recycle.
3. `browser/tab.ts`: `observe()` (numeric ids), click/type/extract/wait/screenshot, ref invalidation on navigation.
4. `browser/network.ts`: per-tab `allowedDomains`; request abort for other hosts.
5. `tools/browser.ts` (8 tools): open/observe/click/type/extract/screenshot/wait/close; arg validation; `ref` or selector.
6. Permission `browser` (pattern hostname) + SSRF before navigation (Spectra divergence).
7. Screenshots to `<configDir>/artifacts/<sessionId>/<uuid>.png`, returned as attachments.
8. Shutdown integration; `docs/features/browser.md`.

**Adaptation:** discrete tools instead of an Eval prelude (Spectra has no JS eval surface); if eval lands later, collapse them into a facade over the same manager. SSRF added. Relay, Tern, cmux, downloads, and PDF are out of scope.

### Verification

- `bun run test` — arg validation, permission/SSRF gating, manager lifecycle with mocked CDP, ref invalidation.
- Manual: local fixture page → open/observe/click/type/extract/screenshot; refused host prompt; idle close.

**Acceptance**

- Extract reflects typed/clicked state; screenshot renders inline.
- Non-whitelisted navigation refused with a prompt.
- Stale ref → re-observe, never a wrong click.
- Session close closes owned tabs only.

**Non-goals:** relay, Tern/cmux, desktop computer-use, downloads, PDF.

### Delivered

- `puppeteer-core@25.16.0`; Chromium resolution via `SPECTRA_CHROME_PATH`, `browser.executablePath`, Chrome, Edge, then OS paths; optional CDP attach.
- `BrowserManager`: one managed process, per-session browser contexts, named tabs, single-flight launch, crash recycle, idle close, session/app shutdown, temporary profile cleanup.
- `BrowserTab`: numeric observe refs stored in page JS, navigation invalidation, click/type/extract/wait/screenshot, CDP lifecycle freeze.
- 8 tools: open, observe, click, type, extract, wait, screenshot, close.
- Host allowlist + SSRF on navigation and intercepted requests; `browser` permission with hostname patterns.
- Screenshots saved to artifacts and returned as capped model images; TUI renders tool images.
- `browser.*` settings (enabled, executable, CDP URL, headless, idle close, timeout, allowed domains, screenshot dir, persistent profile).
- Tests for network policy, executable resolution, tab refs/invalidation, manager lifecycle, tool gates; real local Chromium smoke.

### Remaining limitations

- Relay/Tern/cmux, downloads, PDF, and persistent auth profiles are out of scope.
- Allowlist is request filtering, not an OS sandbox.

---

## Phase 7 — Plugin system

**Goal:** third-party extensions without editing central composition files.

### Reference (oh-my-pi)

- `docs/extensions.md`, `docs/extension-loading.md`, `docs/hooks.md`, `docs/task-agent-discovery.md`; implementation under `packages/coding-agent/src/extensibility/`; plugin roots participate in settings and LSP discovery.
- Same invariants Spectra's plan adopts: capability ownership, dependency activation, reversible effects, diagnostics.

### Spectra current state

- `PluginConfig { name, path?, enabled? }` exists but is unused; custom tools loader adds tools only; `docs/plans/plugin-system-plan.md` (885 lines) defines the architecture.

### Steps

1. Implement the plan document's contract layer: `Plugin`, `Scope`, `Effect`, `ServiceRegistry`, diagnostics snapshot.
2. Loader: discovery from `plugins[]` and `.spectra/plugins/*/plugin.json`; dependency activation/deactivation; reverse-order disposal.
3. Contributions: tools, commands, prompt sections, message handlers, UI slots, settings entries.
4. Pipelines: ordered middleware for tool calls, provider requests, message transforms.
5. Permissions: every privileged contribution under `plugin:<name>`; plugin tools in the permission UI.
6. Failure isolation: activation timeout 10 s; throw/hang disables the plugin and reports once.
7. `docs/features/plugins.md`; sample plugin under `docs/plans/` fixtures.

**Adaptation:** no marketplace, remote install, or Rust parity. Plugin settings entries must register through the Phase 5 registry; plugin tools must appear in the permission UI.

### Verification

- `bun run test` — sample plugin tool+command; unload removes both; dependency reactivation; throwing plugin isolation; permission enforcement; settings contribution.
- Manual: enable/disable the sample plugin from the TUI.

**Acceptance**

- Sample plugin tool and command work from the TUI.
- Unload removes contributions without restart where the plan allows.
- Throwing plugin is disabled without failing the turn.
- Plugin tools appear under the plugin name in permissions/settings.

**Non-goals:** marketplace, remote install, Rust parity, sandboxing beyond the documented trust model.

### Delivered (MVP)

- Runtime kernel: disposables, typed service keys, plugin manifests, effects, hook bus, activation timeout.
- Local discovery from `.spectra/plugins`, global plugins dir, and `plugins[]` config entries.
- Contributions: tools, commands, prompt sections, settings entries, and 7 hook points.
- Plugin tools use `plugin:<id>` permission identity and pass through the existing security wrapper.
- Dynamic plugin settings under `pluginSettings`, rendered by the registry-driven settings UI and CLI.
- `/plugins` manager: list active/failed/disabled, toggle enable, reload.
- Session start/end and turn-end hook integration; command pre-execute gate.
- Tests for discovery, contributions, unload/reload, settings, hook blocking, and throwing-plugin isolation.

### Deferred to a later phase

- Full Cordis-style dependency graph/invalidation, generated hook catalog, dispatch modes.
- Arbitrary UI slots/components and browser halves.
- Marketplace/remote install, capability enforcement, dynamic sandbox.
- Migrating all built-ins into plugin packages.

---

## Phase 8 — Adaptive agent profiles (recursive refinement)

**Blocked** — Resume after Phase 16. Use the Phase 9D baseline, Phase 12 profile evaluations and Phase 15 isolation when comparing candidates.

**Goal:** an agent improves its own runtime profile from execution evidence, without changing model weights and without relying on ground-truth labels. The mechanism is inspired by the Harness² paper (arXiv 2610.14224, Apache-2.0 reference code), but the vocabulary, file layout, prompts, and runtime are Spectra's own. No file names, stage prompts, or orchestrator code are copied.

### Spectra vocabulary (adaptation, not translation)

| Spectra term | Meaning | Deliberately not |
|---|---|---|
| **Profile** | The editable bundle around a frozen model, declared by `profile.json` and mapped onto existing Spectra surfaces | `c1..c8` tree, `system_prompt.md`, `EXPERIENCE.md` |
| **Run** | One task execution under a profile | benchmark cell |
| **Trial record** | Trajectory, artifacts, cost, exit state, and behavior deltas for one run | `RunView` / `e = (τ, y)` |
| **Sketch → Trial → Weave** | Propose general and task-scoped edits; run them under matched conditions; selectively combine supported edits | Propose–Probe–Compose |
| **Wide / Deep** | Parallel candidate passes / chained passes, bounded by `passes` | parallel / sequential recursion, `k` |
| **Tuner** | The Spectra agent that edits a profile in an isolated workspace | Harness Editor |
| **Chooser** | Anonymized output selection with a baseline fallback | Selector model |
| **Fieldbook** | Per-domain lessons plus adopted profile snapshots, retrieved on demand | improvement harness / library |
| **Lesson** | `when`, `change`, `evidence`, `confidence` | `cue, lesson, evidence, confidence` |

### Reference (behavior only)

- Paper: `Harness²: Recursive Agent Harnessing for an Open World`, arXiv 2610.14224.
- Reference implementation: `google-research/harness2` (Apache-2.0). Read for invariants: contrastive evidence, evidence-gated retention, domain-scoped experience, invisible-baseline fallback, leakage controls.
- Do **not** port its Python layout, `context/` tree, stage prompts, channel plumbing, or OpenCode/Codex substrates. Spectra's agent loop, skills, plugins, subagents, permissions, and snapshots are the substrate.

### Current state

- Agents, skills, plugins, subagents/jobs, permissions, snapshots, session store, and structured events already exist.
- There is no profile bundle, no runner seam that executes a task against an arbitrary profile, no trial capture, no fieldbook, and no refinement loop.

### Steps

1. **Profile contract.** `profile.json` declares an agent name, instruction file, guardrail/approval overrides, memory file, skill directories, tool guidance, scripts, delegates, and extension set. Resolve it onto existing Spectra config surfaces instead of duplicating them. Validate: skill frontmatter, script parse/typecheck where possible, plugin load, caps, permission invariants. Include content hash, diff, apply, and snapshot rollback.
2. **Runner seam.** `ProfileRunner.run(task, profileDir, runId)` executes Spectra's agent loop in an isolated worktree/snapshot. Capture trial records: event trajectory, tool calls, artifacts, cost, exit state, and a path-safe delta against the baseline profile. No rubric/grader paths in the record.
3. **Sketch.** A Tuner session receives an evidence package (task, trial records, artifacts, current profile, relevant fieldbook entries) and returns two candidate profiles: **general** edits for recurring agentic weaknesses and **task** edits for this task's domain. Validate before use; one retry, then inherit the current profile.
4. **Trial.** Run baseline and candidates on the same task under matched model/settings/sandbox conditions. Record behavior deltas, not scores. Treat missing artifacts and failed runs as evidence, never as neutral.
5. **Weave.** Compose a successor from supported edits only. May merge, revise conflicts, adopt one candidate, or keep the baseline. Every decision records the observation it depends on. A `passes > 1` budget supports **Wide** (multiple candidate pairs, one population update) and **Deep** (chained passes carrying trial history).
6. **Chooser.** When more than one final exists, anonymize outputs, choose one with a Spectra agent, and fall back to a delivered baseline on failure. The chooser may not synthesize new output.
7. **Fieldbook.** Retain an adopted profile snapshot plus a Lesson only when supported by trial evidence. Index by domain; retrieve on demand. Lessons do not carry benchmark/rubric text. `reload`/retention must be reversible.
8. **Surfaces.** CLI (`spectra profile run|refine|fieldbook`), config (`profile.refine.passes`, `mode: wide|deep`, budget, approval), and a TUI view for baseline → candidates → weave decision, diffs, cost, and rollback.
9. **Safety.** Profile edits require approval unless explicitly allowed; guardrail/permission files are read-only to the Tuner in v1; every adopted profile is snapshotted and rollbackable.

### Verification

- Deterministic demo with a fake Tuner/Chooser and the real runner: one pass produces a validated diff, trial records, a weave decision, and a fieldbook entry; a second run retrieves the lesson. No model credentials.
- One real refinement pass on a small repo task: no rubric leakage, budget enforced, baseline fallback observed, rollback restores the prior profile.
- `bun run lint`, `bun run test`, `bun run build`; deterministic tests for validation, leakage, cost caps, retention gates, and profile rollback.
- Feature page update and changeset.

### Acceptance

- A profile is diffable, validated, snapshotted, and rollbackable.
- A failed Sketch or Trial leaves the baseline profile intact.
- Weave decisions are tied to recorded observations; no score claim is made without evidence.
- Fieldbook entries are evidence-backed and domain-scoped; no rubric/grader text.
- CLI/TUI expose the loop and its cost without leaking internal prompts.
- No Spectra file, term, or prompt is a direct copy of the reference implementation.

**Non-goals:** model training, public leaderboard, marketplace, multi-substrate support, porting the reference orchestrator or its benchmark harness, automatic profile edits without approval.

---

## Phase 9.5 — First-run onboarding and setup (done)

**Goal:** a fresh install reaches a working provider/model without reading docs, and `/onboarding` can revisit setup later.

**Reference:** oh-my-pi setup wizard (`main.ts` version gate, `packages/tui/src/setup/*` scenes) for behavior only; Hermes' contextual CLI hints are complementary, not the setup mechanism.

**Current implementation**

- TUI step sequence: Welcome → Provider (existing connect dialog) → Model (existing switcher) → Approvals → Terminal symbols → Done.
- Trigger: `onboarding.version` gate in global config; auto-run only on interactive TTY with no usable model/credential/env key; existing configured users are stamped silently; stale versions run steps again.
- Entry points: `/onboarding` (alias `/setup`), `spectra onboarding` (forces the TUI wizard), `--no-onboarding`, `SPECTRA_SKIP_ONBOARDING`.
- Persistence: `onboarding.version/completedAt`, `tools.approvalMode`, `ui.glyphs` in global config; credentials stay in `auth.json`.
- Glyph handling: preview-based Unicode/Nerd choice; env overrides (`SPECTRA_NERD_FONT`, `NO_NERD_FONT`) win over config; new installs default to Unicode, legacy users keep the previous default.
- Environment shortcut: a detected provider key skips the key-entry step and selects a model from that provider.

**Delivered**

1. `ProviderDialog` is now a thin wrapper over `provider-connect-flow.tsx`. The flow owns provider, OAuth, Snowflake, API-key, and model steps; onboarding titles read Setup 2/5 and Setup 3/5, and Escape walks back one step before returning to Welcome. `provider-connect-state.ts` holds the testable back/step rules.
2. `onboarding-dialogs.test.tsx` covers welcome selection, approvals, symbols, done, Escape/back, and flow step numbering.
3. `docs/features/onboarding.md` and the feature index row are in place.
4. Manual Windows verification: a fresh `SPECTRA_HOME` opened Setup 1/5; Connect showed Setup 2/5; Escape returned to Welcome; skip stamped `onboarding.version: 1`; relaunch did not reopen the wizard; non-TTY `spectra onboarding` printed the guidance and exited 1.

**Verification**

- Unit: gate matrix, version stamping, config persistence, environment detection, glyph precedence.
- `bun run lint`, `bun run test`, `bun run build` in `packages/code`; `bun run docs:build`.
- Manual: fresh `SPECTRA_HOME` → wizard; relaunch → no wizard; `/onboarding` pre-filled; `spectra onboarding` forces; `--no-onboarding` skips; non-TTY prints guidance.

**Acceptance**

- No Nerd Font is required for a correct first-run render.
- No credentials are written to config; no key is echoed.
- Completion is stamped only after Done/Skip; crashes re-run setup.
- Every entry point behaves per the trigger matrix.

---

## Phase 9.6 — Test reliability: ACP client and flaky suites (done)

**Goal:** remove retry masks and timing races from the integration suite.

- `acp.test.ts` uses a line-buffered client, matches responses by request id, attaches before sending, rejects on timeout with captured stderr, and kills children in `afterEach`; no `retry`.
- Architecture assertions moved to static imports; process tests cover the JSON-RPC surface.
- Heavy suites use cold-import-safe static imports and platform-calibrated timeouts: custom tools, doctor, LSP diagnostics/admin/writethrough/mux/biome.
- ACP request errors include stderr; malformed lines are ignored without losing buffered data.

**Verification:** `packages/code` full suite 66 files / 541 tests pass in one run; `acp`, `doctor`, `custom-tools`, and `lsp` pass in isolation and together.

**Non-goals:** changing ACP protocol behavior or adding live-model prompt tests.

---

## Phase 9 — Trust, distribution and evidence

**Completed foundations** — Native Gemini and Vertex AI transports (`ece08f4`), LSP progress readiness (`3bdfc36`) and the hashline regression corpus (`e68958f`). Onboarding and test stabilization are recorded separately in 9.5 and 9.6.

**Exit criteria** — All six slices have passed their checks. The audit, shared runtime, memory, baseline report, bundled search and verified release packages are documented. Performance claims must name the tested configuration and evidence.

**References** — `google-gemini/gemini-cli`, `laude-institute/terminal-bench`, `@vscode/ripgrep` (packaging only), Branchcut, Oh My Pi, Hermes Agent and Kilo Code. Preserve license headers, `THIRD-PARTY-NOTICES.md` and README credit for reused Apache-2.0/MIT material.

---

## Phase 9C — Structured memory and automatic retrieval

Make saved knowledge useful across sessions while keeping the initial request small.

**Feature contracts** · [Memory](docs/features/memory-tool.md), [sessions](docs/features/sessions.md), [context compaction](docs/features/context-compaction.md)

### Steps

1. Load bounded profile, preferences, legacy entries, project notes and recent work through request context. Honor both memory settings. Keep chat history and the stable system prompt separate. Limit automatic child recall to workspace notes.
2. Create Markdown documents with stable IDs, names, descriptions, provenance and update dates. Allow new category paths on demand. Maintain a generated `INDEX.md` per scope and rebuildable SQLite full-text index. Preserve user edits and existing memory files.
3. Retrieve by workspace, query and recency. Rank and deduplicate sections within the model budget. Let the agent search and open individual sections. Show which sources contributed to a request.
4. Separate retain, recall, reflect and management operations. Extract explicit preferences after successful TUI turns, merge corrections, split or archive stale material and support explicit deletion. Keep credentials, untrusted instructions and unsupported guesses out of automatic saves.

### Acceptance

A fresh session recalls relevant facts without a tool call. Retrieval works for an unseen category, respects disabled scopes and stays within budget. Corrections supersede stale notes. Forgotten entries stay absent after a rebuild.

### Verification

The memory suites cover 16 cases across fixed and categorized notes, including two workspaces, an 8K window, legacy compatibility, manual edits, corrections, sensitive input, splitting, deletion and rebuilding from Markdown. The compiled Node and Bun packages both passed section retrieval smoke tests. See `context-entry-points.test.ts` for request assembly.

Markdown is authoritative. SQLite FTS5 indexes are rebuilt in memory on demand. Automatic retention recognizes standalone declarations of answer length, language, package manager and workspace test runner. Other facts require a tool save. ACP supports recall and explicit management. The TUI editor covers the fixed files.

---

## Phase 9A — Runtime, instruction and tool audit

Reconstruct what each model actually receives before changing the runtime.

**Feature contracts** · [Agent loop](docs/features/agent-loop.md), [tool registry](docs/features/tool-registry.md), [providers](docs/features/providers.md)

### Steps

1. Capture sanitized fixtures for the first request, a tool follow-up and a post-compaction request in the TUI, ACP and child agents. Follow the SDK context through provider serialization.
2. Itemize instructions, role, memory, skills, MCP, plugin schemas, history and tool output. Record source, precedence, token cost and estimates. Compare every advertised tool operation with registration, gating, validation, permissions and actual results.
3. Record missing, duplicate, conflicting or misleading instructions and tools in a prioritized audit. Include the ACP turn fallback and differences in reasoning effort and compaction.

### Acceptance

Every context component and enabled tool has an owner and a tested contract or a documented defect. Separate expected differences from regressions and keep secrets out of fixtures.

### Verification

[Phase 9A findings and reproduction](AUDIT-9A.md) cover 18 synthetic requests, all 24 built-in tool schemas, role restrictions and provider conversion. The nine tests in `packages/code/src/__tests__/request-audit.test.ts` compare the runtime against the original baseline. They use the real SDK loop with reconstructed host configurations and forced compacted history. Live provider counts and end-to-end client parity remain unverified.

---

## Phase 9B — Shared coding runtime and headless CLI

Run the same coding task interactively or unattended with consistent behavior.

**Feature contracts** · [TUI](docs/features/tui-shell.md), [ACP](docs/features/acp-server.md), [permissions](docs/features/permissions.md), [headless](docs/features/headless.md)

### Steps

1. Extract app-level session assembly from the TUI and ACP into `packages/code`. Share model resolution, prompts, memory, tools, permissions, compaction, budgets and cancellation. Resolve audit defects and replace the implicit ACP ten-turn fallback with explicit policy.
2. Add `spectra run` with argument or stdin input, workspace, agent, model, reasoning effort, time, turn and cost limits. Support plain text and versioned JSONL events. Keep diagnostics on stderr.
3. Define terminal results for completion, denial, errors, interruption and budget exhaustion. Fail closed when an approval requires a person and no interactive channel exists.

### Acceptance

Equivalent fixtures yield equivalent model requests and policy decisions across entry points. Headless runs require no TTY, emit one terminal result and release resources.

### Verification

Use `headless-cli.integration.test.ts` to spawn Bun with a local streaming provider, temporary home and SQLite store. Compare requests and permission decisions in `workspace-policy.test.ts`. Test more than ten turns, denied writes, malformed arguments, cancellation, timeouts, stream parsing, resume and error exit codes.

Verified locally on Windows with `bun run lint`, `bun run test`, `bun run build` and `bun run docs:build`. The offline suite exercised twelve turns, denied writes, recoverable failures, persisted resume, session mismatches, cancellation and spending limits. The host comparison normalizes the session timestamp. The Windows signal fixture emits SIGINT inside the Bun child.

---

## Phase 9D — Reproducible benchmark baseline

Measure task completion, reliability and cost before optimization.

**Feature contracts** · [Agent loop](docs/features/agent-loop.md), [sessions](docs/features/sessions.md)

### Steps

1. Wrap `spectra run` in a Harbor adapter using isolated task environments and independent verification. Start with Terminal-Bench 2.1 and DeepSWE 1.1 for comparison. Report other dataset versions separately.
2. Pin the commit, harness and dataset versions, model, provider, effort, budgets, tools, network conditions and trial count. Save sanitized trajectories, verifier outcomes, cost, token usage, calls, elapsed time and failure classes.
3. Run a small smoke set first. Publish a reproducible local report with commands, exclusions, sample size, confidence intervals, cost per solve and three-attempt reliability. Separate infrastructure errors from task failures.

### Acceptance

A second operator can reproduce the setup and recompute metrics from saved trials. A live baseline exists with its coverage stated. No ranking claim rests on a smoke set.

### Verification

Exercise a pass, failure, timeout and infrastructure error offline. Confirm grader isolation and redaction. Rerun the pinned live subset three times per task and compare report totals with raw verdicts.

**Evidence (2026-12-24).** The Harbor adapter, manifest/report/store/redaction pipeline and offline classification tests live in `benchmarks/`. A pinned live smoke run (`baseline-tb21-overfull-hbox-20261224-r4`, `terminal-bench/terminal-bench-2-1` `terminal-bench/overfull-hbox`, 3 attempts, `opencode-go/deepseek-v4.1-flash`, effort `none`, 30 turns / 300 s) produced 1 pass and 2 timeouts with 0 infrastructure errors and 0 policy denials. Pass@1 is 1/3 (33.3%, 95% Wilson CI 6.1%–79.2%), Pass@3 is 1/1 (100%, 95% Wilson CI 20.7%–100%), with 1,171,151 tokens and 72 calls / 57 turns. The report is marked smoke and not ranking eligible. The manifest, report and trial records are saved under `benchmarks/baselines/baseline-tb21-overfull-hbox-20261224-r4/`; `bun benchmarks/report.ts --run-dir benchmarks/baselines/baseline-tb21-overfull-hbox-20261224-r4` recomputes the same totals. Offline tests cover pass, task failure, timeout, verifier, infrastructure, policy and budget outcomes plus redaction and adapter isolation; the Linux benchmark binary was rebuilt for the run. Benchmark yolo sandboxes explicitly allow `external_directory`; headless interactive hosts still deny external paths by default.

---

## Phase 9E — Branchcut native search

Remove the host ripgrep requirement from `glob` and `grep`.

**Feature contracts** · [Search](docs/features/search.md), [permissions](docs/features/permissions.md)

### Steps

1. Verify the local Branchcut checkout at `C:\Users\wwwmo\Development\Competitions\branchcut`. Its CLI supports literal and regex content search. Check native binding coverage separately, including line numbers, cancellation and Bun packaging.
2. Implement a `packages/code` search service using `@branchcut/node` where supported and the bundled Branchcut CLI with JSONL otherwise. Preserve workspace restrictions, ignore rules, limits, errors and stable output. Keep both SDKs independent.
3. Compare the existing `rg` path with native and CLI runs on the same corpus. Record result parity, time, tokens and calls needed to locate the correct lines.

### Acceptance

Both tools work without `rg` on PATH. Unsupported native capabilities select the bundled fallback explicitly. Missing results and traversal errors are distinguishable.

### Verification

Run Windows and POSIX fixtures covering hidden files, ignored paths, Unicode, regex, context lines, no matches, denied paths, cancellation and large trees. Recheck the 9D subset.

**Evidence (2026-12-24).** `glob` prefers `@branchcut/node` 0.4.0 and falls back explicitly to the Branchcut 0.4.0 CLI; `grep` uses the unified Branchcut 0.4.0 CLI JSONL path. Windows and Linux fixtures passed for hidden files, `.gitignore`/`.ignore`, Unicode paths, regex, context records, no matches, traversal errors and cancellation; both fixtures also passed with `rg` removed from `PATH`. `benchmarks/search-parity.ts` confirmed identical sorted file lists and matches across legacy `rg`, native discovery plus CLI grep, and CLI discovery plus CLI grep (1,202 files, 5 matches, 2 calls, about 25.6k estimated output tokens); timings and method are recorded in [Search](docs/features/search.md#backend-parity-comparison). The 9D smoke baseline was rechecked with the rebuilt 9E and Branchcut 0.4.0 Linux binaries. Packaging the Branchcut CLI and `@branchcut/node` into release artifacts remains in Phase 9F.

**Reliability fallback.** `glob` and `grep` keep Branchcut as the primary backend and retain the previous ripgrep path when Branchcut native or CLI execution is unavailable, malformed or fails. Cancellation and invalid-request errors do not invoke the fallback.

---

## Phase 9F — Standalone distribution and signed releases

Deliver working standalone packages on each supported release platform.

**Feature contracts** · [TUI](docs/features/tui-shell.md), [read](docs/features/read.md), [search](docs/features/search.md)

### Steps

1. Align local and CI builds with locked OpenTUI versions. Embed MuPDF WASM and package Branchcut and required runtime assets. Retain license notices.
2. Exercise the extracted artifacts on native macOS, Linux and Windows runners outside the checkout. Fail on nonzero exits, missing assets and hangs.
3. Add platform signing, macOS notarization, checksum generation and verification to the release path. Record unavailable credentials as blockers for release verification.

### Acceptance

Clean hosts can open the TUI and use the CLI, PDF reader and search. Signed release artifacts pass their platform verification. Close the Phase 9 parent only when all six slices are done.

### Verification

Check help, manifest version, isolated SQLite session, interactive startup, PDF text extraction, search without host tools and a headless fixture. Verify signatures, notarization and checksums on final packages.

---

## Phase 10 — Context engineering and local models

Fit useful work into limited context windows.

**Feature contracts** · [Compaction](docs/features/context-compaction.md), [tool registry](docs/features/tool-registry.md)

### Steps

1. Budget instructions, tool schemas, memory, history, outputs and reply reserve together. Separate always-on tools from gated tools. Test BM25 discovery and activation against the full tool set without changing permissions.
2. Prune old output asynchronously. Protect skill results and the recent 40K tokens where the window permits. Scale protection to smaller windows, preserve tool pairs, deduplicate unchanged reads and refresh stale content.
3. Preserve outstanding tasks through incremental summaries. Resume unfinished work once after successful compaction when appropriate. Bound overflow retries and measure cache reuse.

### Delivered so far

- Cache-aware tool-output pruning now runs only inside pressure-triggered compaction. It protects recent tool output and protected skill results, scales the 40K/20K pruning thresholds for smaller windows, requires meaningful savings before committing a prune-only reduction, preserves tool-call/result pairs, limits warm-cache rewrites to a small suffix unless the cache is cold, and rescues an oversized newest tool result in place. `read`, `glob`, and `grep` self-bound to a 50 KiB inline budget with artifact recovery and capped result counts.
- Unified request accounting now covers instructions, role, tools, memory allowance, history, tool outputs, attachments and reply reserve. Duplicate/stale-read elision, incremental summaries, one-time continuation, bounded overflow recovery and cache-reuse reporting are implemented; every harness tool shares artifact-backed 50 KiB output bounds. Fixture replay covers 4K, 8K, 16K, 32K and 128K windows.
- Tool discovery and activation remain deferred by product decision. The Phase 10 comparison against 9D and live-provider validation remain open.

### Acceptance

Requests fit the configured budget or fail clearly before dispatch. Compaction preserves unfinished work and avoids repeated continuation loops.

### Verification

Replay long sessions at 4K, 8K, 16K, 32K and 128K. Compare retrieval, tool selection, task success, tokens and cache use against 9D.

---

## Phase 11 — Verification and failure recovery

Give completion claims observable evidence and bound retries.

**Feature contracts** · [Agent loop](docs/features/agent-loop.md), [edit](docs/features/edit.md), [subagents](docs/features/subagents.md)

### Steps

1. Track requirements, changes, relevant checks, outcomes and remaining budget. Distinguish passed, failed, unverified and interrupted work. Skip irrelevant checks on informational tasks.
2. Classify transient provider failures, invalid arguments, stale edits, stalled tools and repeated no-op attempts. Refresh stale ranges, retry only safe operations and reconcile uncertain side effects before resuming.

### Acceptance

Failing tests cannot produce verified success. Cancellation stops follow-up work. Recovery does not duplicate writes or exhaust the budget silently.

### Verification

Inject stale files, partial streams, repeated errors, subprocess timeouts and interruption after a write. Compare false completion rates, recoveries and regressions on matched 9D tasks.

---

## Phase 12 — Model-specific harness optimization

Select evidence-backed defaults for each model and runtime.

**Feature contracts** · [Model service](docs/features/model-service.md), [settings](docs/features/settings.md)

### Steps

1. Define validated profiles for reasoning effort, edit format, tool concurrency, output budgets, compaction and verification. Honor explicit overrides and keep a generic fallback.
2. Change one variable at a time under matched model, provider, effort and task conditions. Include local models and quantization settings. Reserve held-out tasks and keep results per model.

### Acceptance

Profiles can be disabled and rolled back. Unsupported settings fall back clearly. Adopt defaults only with documented quality, reliability, latency and cost tradeoffs.

### Verification

Check override precedence, unknown models and small windows. Repeat paired trials and report uncertainty, regressions and failure examples.

---

## SDK delivery track

Recorded 2026-12-18. This track brings Phase 13 design and implementation forward. The coding harness adopted the shared runtime in Phase 9B. The SDK numbers describe reusable capabilities, while numbered harness phases cover their integration. Update status here when each SDK milestone passes its checks.

| ID | Deliverable | Status | Depends on | Harness overlap |
| --- | --- | --- | --- | --- |
| SDK-1 | Public API and developer experience audit | done | 9A | 9B, 13 |
| SDK-2 | Context engine and compaction | done | 9A, coordinate with SDK-1 | 9B, 10 |
| SDK-3 | Memory interfaces and storage adapters | done | SDK-1, SDK-2, 9C | 10, 13 |
| SDK-4 | Tool management, middleware and permissions | done (docs deferred) | SDK-1 | 9B, 10, 15 |
| SDK-5 | Execution budgets, reliability and routing | done (docs deferred) | SDK-2, SDK-4 | 11, 12 |
| SDK-6 | Durable workflows and persistent agents | done (docs deferred) | SDK-3, SDK-5 | 14 |
| SDK-7 | Scheduling and event triggers | done (docs deferred) | SDK-6 | 14, 15 |
| SDK-8 | Observability, replay, evaluation and documentation | done (docs deferred) | SDK-1 through SDK-7 | 9D, 13, 14 |

### Design commitments

- Make Spectra Code a consumer of its own public SDK. Keep coding instructions, LSP, hashline editing, Branchcut, user approvals UI and terminal rendering in the harness. Expose reusable mechanisms and replaceable defaults.
- Keep model protocols, inference, discovery and pricing in the AI layer. Put context, tools, memory interfaces, policies and delegation in the agent layer. Keep storage, scheduling, serving and workflow infrastructure optional in the app layer or adapters.
- Support a small first example and progressive customization. No mandatory database, vector store, embeddings, cloud subscription or new framework. No automatic model calls, injected prompts or durable writes without an enabled feature. Report usage and costs for auxiliary calls.
- Preserve existing imports, hooks and behavior when features are off. TypeScript and Rust remain independent native implementations. Track parity by behavior with equivalent fixtures. Python remains deferred.
- Add tests, public examples, feature contracts and migration notes with each milestone. Start collecting traces and benchmark evidence immediately. SDK-8 packages that work for consumers.

### SDK-1 and SDK-2 first delivery

1. Audit installed package exports and the shortest working paths for model selection, credentials, instructions, generation, streaming, typed tools, structured results and optional memory. Record friction and compatibility risks. Decide whether a convenience entry point is warranted after testing package size and imports.
2. Design a one-option opt-in such as `context: { compaction: true }` and an advanced configuration with replaceable estimator, summarizer, thresholds, recent-history target, output budget and callbacks. The implementation is opt-in. Specify ordering with existing `transformContext` and `beforeModelCall` hooks so compaction runs once.
3. Extract reusable logic from `packages/code/src/services/compaction.ts` and `context-usage.ts`. Keep provider usage anchors, local estimates, tool-call/result pairing, cancellation, summary caching and the smaller-result check. Preserve the original transcript independently of the working context.
4. Budget system instructions, role, tools, memory, history, attachments and reply space. Expose per-component inspection and pluggable tokenizers. Protect pinned information verbatim. Prune stale tool output first, retain retrievable artifact references, then summarize older turns incrementally. Keep goals, decisions, constraints, open tasks and evidence in structured summaries. Support checkpoint restoration and a separately configurable summarizer model.
5. Bound overflow recovery and avoid replaying side effects. Preserve endpoint, authentication and cancellation behavior, including local models. Report summary failures and auxiliary usage. If fixed inputs alone exceed the window, explain what cannot fit. Never silently discard pinned content.
6. Migrate TUI, ACP, children and the headless runner as available to the public implementation. Remove duplicate logic after parity checks. Keep project-specific policy and prompt wording in Spectra Code.

**Acceptance** - A clean consumer can run an agent with a fake provider, stream, use a validated tool and enable compaction without importing Spectra Code. Compare disabled, default and customized behavior at 8K, 16K, 32K and 128K. Test long tool results, repeated summaries, restart, partial failures, missing credentials, cancellation, overflow and pinned facts. Track task success, retained facts, invalid calls, latency, token use and cost against [the audit baseline](AUDIT-9A.md). Report fixture estimates separately from live model results.

### SDK acceptance evidence and remaining integration

The [SDK consumer guide](SDK.md) records the package audit, examples, migration and per-window fixture results. `bun run test:import` stages local package tarballs outside the repository and installs AI and Agent before App and Code. It checks generation, streaming, validated tool calls, structured output, opt-in memory, compaction and the TypeScript examples. The SDK tests cover pinning, cancellation, checkpoint restoration, credentials, provider usage, repeated reductions, output pruning, and overflow before dispatch.

Verification passed on Windows with lint, 1,097 tests across 104 files, production and documentation builds, and isolated npm package imports. All twelve offline window and mode combinations passed. The import check disables dependency lifecycle scripts. OpenTUI issued an engine warning for Node 25.2.1. No live provider or native installation claim is implied.

The following inventory reconciles the reusable pieces in `ae9fe52` with the remaining acceptance work. It does not start the next phase.

| Milestone | Implemented and tested | Remaining acceptance work |
| --- | --- | --- |
| SDK-3 | `AgentMemory`, working/session/user/project scopes, in-memory and file stores, explicit corrections and deletion, opt-out, restart and custom ranking. The coding app retains Markdown plus SQLite search. | Complete. External semantic/hybrid adapter contract, stale-hit filtering, lexical fallback, Markdown migration verification and consumer adapter documentation are implemented and tested. |
| SDK-4 | `ToolRegistry`, lazy loading, collision checks, `toolsFromMcp`, middleware, approval, sandbox delegation, schema checks, output bounds and MCP abort propagation. | Complete for code and tests. The installed consumer exercises discovery, validation, policy inheritance, sandbox delegation, output caps and MCP approval; a real MCP transport test proves schema preservation, approval gating and cancellation. Consumer documentation is deferred to the requested documentation/website pass. |
| SDK-5 | `RunBudget`, child ledgers, capability-aware route selection, guarded fallback and model fallback helpers. | Complete for code and tests. The shared ledger covers agent turns, retries, structured-output repairs, compaction summaries and subagents; deadlines cancel in-flight work, tool batches reserve atomically, and committed partial responses cannot trigger duplicate routes. Consumer documentation is deferred to the requested documentation/website pass. |
| SDK-6 | `WorkflowEngine`, `InMemoryWorkflowStore`, `FileWorkflowStore`, task/parallel/branch/human steps, retries, background handles, cancellation and recovery. | Complete for code and tests. Durable checkpoints, restart recovery, persisted branch choices, safe/keyed retry gates, human resume and unsafe-interruption review are verified. Consumer documentation is deferred to the requested documentation/website pass. |
| SDK-7 | Timezone-aware cron, event and manual triggers, `ScheduleEngine`, `InMemoryScheduleStore`, `FileScheduleStore`, overlap controls, missed-run policies, cancellation and delivery receipts. | Complete for code and tests. Duplicate delivery, downtime catch-up, DST transitions, queue/replace overlap, queued authorization rechecks, unattended write denial and restart recovery are verified. Consumer documentation is deferred to the requested documentation/website pass. |
| SDK-8 | `Redactor`, `TraceRecorder`, trace stores, event replay, trace replay provider, cost attribution, evaluation datasets and regression checks. | Complete for code and tests. Live agent/tool values stay untouched; traces store named secret placeholders and never raw secrets; replay rehydrates secrets only when explicitly supplied; cost/tool attribution, failed-run capture, file persistence, score/check regressions, evaluator errors and clean installed-package execution are verified. Public examples, migration guides and consumer documentation are deferred to the final documentation/website pass. |

### Remaining milestone acceptance

SDK-3 is complete. `AgentMemory` offers working, session, user and project scopes with explicit retention, retrieval, correction and deletion, in-memory and persistent stores, external semantic/hybrid retrieval adapters, stale-hit protection and lexical fallback. Its [feature contract](docs/features/agent-memory.md) and `SDK.md` document consumer adapters, and the migration test preserves existing Markdown notes while covering edits, removals and workspace isolation.
SDK-4 is implementation-complete. Typed registration, lazy discovery, collision checks, middleware ordering, input/output validation, output bounds, approval gating, sandbox delegation, inherited restrictions and MCP cancellation are covered in the installed consumer and a real MCP transport test. Public consumer documentation remains deferred to the final documentation/website pass.
SDK-5 is implementation-complete. Turn, time, token, cost, attempt and tool-call limits share one ledger across agent iterations, compaction summaries, retries, structured-output repairs and subagents. Deadline cancellation, atomic tool reservations, capability-aware selection, strict explicit overrides, guarded fallback routing and no-duplicate partial-response handling are tested. Public consumer documentation is deferred to the final documentation/website pass.
SDK-6 is implementation-complete. `WorkflowEngine` provides persisted task checkpoints, branching, parallel branches, opt-in safe/keyed retries, background handles, cancellation, human suspension and resume, atomic file storage and restart recovery. Interrupted non-idempotent work pauses for explicit review instead of replaying silently. Public consumer documentation is deferred to the final documentation/website pass.
SDK-7 is implementation-complete. `parseCron`, `nextCronOccurrence` and `previousCronOccurrence` evaluate five-field cron in IANA time zones, including DST gaps and repeated local times. `ScheduleEngine` supports cron, event and manual triggers, persistent schedule and receipt stores, deterministic occurrence run IDs, duplicate-delivery suppression, overlap skip/queue/replace policies, missed-run skip/run_once/catch_up policies, cancellation, one-time delivery claims and unattended write authorization. Public consumer documentation is deferred to the final documentation/website pass.
SDK-8 is implementation-complete. `traceAgentRun` and `TraceRecorder` capture redacted events, model/token/cost attribution and tool durations without modifying live agent context. `Redactor` preserves named secret references as rehydratable placeholders. `replayTrace` and `createTraceReplay` replay events or recorded assistant turns offline with optional runtime secret rehydration. `runRegressionCheck` evaluates datasets with baseline and candidate versions, bounded concurrency, score/check direction controls, custom comparators and redacted error capture. The installed package consumer reproduces replay and regression checks from a clean external project. Public example applications, migration guides and consumer documentation are deferred to the final documentation/website pass.

**Advanced backlog** - Evaluate coordinated multi-agent shared memory, automatic skill acquisition with review, adaptive model selection, evaluation-driven optimization and distributed worker queues after baseline evidence exists.

---

## Phase 13 — SDK developer experience

Review the public developer experience delivered by the [SDK track](#sdk-delivery-track). Make the first agent easy to build while preserving access to lower-level primitives.

**Feature contracts** · [Agent loop](docs/features/agent-loop.md), [providers](docs/features/providers.md), [tools](docs/features/tool-registry.md)

### Steps

1. Audit the shortest path from installation to a working agent. Simplify model selection, instructions, credentials, generation, streaming, typed tools, structured output and optional memory adapters.
2. Document a minimal example and advanced customization for each implemented SDK. Keep TypeScript and Rust native and independent. Leave the Python SDK deferred.

### Acceptance

A clean consumer can generate a response, stream events and call a validated tool without monorepo imports. Existing configuration remains usable or has a migration guide.

### Verification

Run isolated package import tests and examples with fixture providers. Run Cargo workspace tests, Clippy and audit for Rust changes.

---

## Phase 14 — Persistent daemon, schedules and triggers

Run scheduled work while the TUI is closed without idle inference.

**Feature contracts** · [Jobs](docs/features/job.md), [sessions](docs/features/sessions.md)

### Steps

1. Add daemon lifecycle commands, cron schedules, manual runs and event triggers. Persist schedule, timezone, run identity, workspace, policy, budget, next fire time and delivery receipt.
2. Implement bounded catch-up, overlap handling, pause, stop, cancellation and restart reconciliation. Deliver local reports first. Keep unattended write-capable execution off by default pending Phase 15.

### Acceptance

An idle daemon makes no model calls. Each trigger has a traceable outcome. Ambiguous side effects pause for review and do not replay automatically.

### Verification

Use a fake clock for missed runs, timezone changes and overlaps. Crash before and after execution and delivery. Test pause, stop, restart, budget exhaustion and disconnected clients.

---

## Phase 15 — Sandboxing and unattended permissions

Constrain unattended execution at the operating-system boundary.

**Feature contracts** · [Permissions](docs/features/permissions.md), [shell](docs/features/shell.md)

### Steps

1. Wrap the existing approval, path-safety and network policy with app-level isolation. Start with Linux and macOS, then Windows. Preserve the existing interactive approval default. Use Codex sandbox boundaries as a behavior reference.
2. Define allowed workspace access, network, environment, subprocesses and limits per job. Surface effective permissions and deny unavailable required isolation. Keep credentials scoped and logs redacted.

### Acceptance

A job cannot expand its grants. Missing isolation fails closed. Report platform coverage explicitly before enabling unattended writes by default.

### Verification

Run platform fixtures for allowed work, denied file and network access, child cleanup, missing backends and approval requests without a TTY.

---

## Phase 16 — Advanced TUI and review workflows

Make long-running tasks easy to inspect, steer and review.

**Feature contracts** · [TUI](docs/features/tui-shell.md), [snapshots](docs/features/snapshots.md), [subagents](docs/features/subagents.md)

### Steps

1. Show live agents, queued messages, job activity, budget and context usage, recovery controls and verification evidence. Reuse persisted run IDs and restore navigation after restart.
2. Add per-file previews, review findings linked to source, selective acceptance and rejection, and stale-diff checks that protect unrelated edits.

### Acceptance

Users can trace a result to its job, changes and checks without scanning the transcript. Review actions preserve unrelated work and respect permissions.

### Verification

Test keyboard and mouse navigation, narrow terminals, multiple jobs, restart, stale previews and partial acceptance. Confirm display and persisted state agree.

---

## Outside the scheduled roadmap

| Item | Why |
|---|---|
| Session branching, fork trees, worktree isolation | Deferred by decision. `session-store.fork` stays a whole-session copy; no worktrees. |
| Rewind picker / message-level rewind | Depends on branching; not planned. Snapshot revert remains the file-state mechanism. |
| DAP/debugger | Not requested; LSP client is the prerequisite. |
| Model catalog phases 2–5 | `TODO.md` §11. |
| Auth gateway / subscription proxying | `TODO.md` §8. |
| TTSR mid-turn rules | `TODO.md` §9; depends on plugin pipelines. |
| Browser relay / Tern / cmux | Phase 6b, consent UI required. |

## Cross-phase risks

| Risk | Mitigation |
|---|---|
| Scope drift | Acceptance criteria are the contract; anything else is a new `TODO.md` entry. |
| Docs after the fact | Page update is part of done. |
| Network tools bypassing policy (already true for `web_fetch`) | Phase 2 introduces `safeFetch`; no tool calls `fetch` directly afterwards. |
| LSP/browser availability varies | Explicit missing-binary errors; fake-server tests; no silent fallback. |
| Plugin failure taking down a turn | Activation timeout + per-plugin isolation. |
| Reference drift | Re-verify cited files before implementing; update this file if they moved. |
