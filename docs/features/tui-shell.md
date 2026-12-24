# TUI shell

> `launchTui()` mounts an OpenTUI React root and `App` owns the terminal interface: home and chat routes, the prompt bar, the streaming transcript, the overlay/dialog set, and per-session view state.

The [memory editor](memory-tool.md) manages profile, preferences, today’s workspace notes, project memory and legacy entries. Both session creation paths preload a bounded snapshot. Before a model call the TUI retrieves matching sections. Successful turns can retain recognized preference declarations.

## Source

- Entry: `packages/code/src/tui/index.tsx` — `launchTui()` creates the renderer, registers tree-sitter parsers, renders `App`, and waits for the renderer's `destroy` event.
- Shell: `packages/code/src/tui/app.tsx` — `App`, route state, overlay conditionals, child-session view switching, command registry construction, streaming render loop.
- Prompt: `packages/code/src/tui/prompt-bar.tsx` — `PromptBar`, attachment extmarks, paste handling, submit lifecycle.
- Hooks: `packages/code/src/tui/hooks/use-agent.ts` — per-session `Agent` construction/configuration/restore/abort; `packages/code/src/tui/hooks/use-chat-submit.ts` — submit, steering, `agent.run()` event projection.
- Chrome: `packages/code/src/tui/footer-status.ts` — pure footer status precedence and width budget; `packages/code/src/tui/ui/modal-frame.tsx` — absolute overlay frame.
- Home footer: `packages/code/src/tui/components/git-status.tsx` — `GitStatusSegment`; `packages/code/src/tui/utils/git-status-layout.ts` — pure layout/priority rules; `packages/code/src/tui/hooks/use-git-status.ts` — polling and dedupe; `packages/code/src/services/git-status.ts` — porcelain v2 reader.
- Links and math:
  - `packages/code/src/tui/utils/link-open.ts` — plain-left-click opens the link under the pointer; modified clicks are left to the terminal.
  - `packages/code/src/utils/platform.ts` — `openTarget` validates HTTP(S) URLs and existing files before handing them to the OS opener.
  - `packages/code/src/tui/utils/math.ts` — LaTeX-in-markdown to Unicode/terminal text.
  - `packages/code/src/tui/utils/markdown-render.ts` — Mermaid fences to ASCII diagrams, then LaTeX conversion; uses `beautiful-mermaid` (MIT).
  - `packages/code/src/tui/components/message.tsx` — assistant Markdown uses `internalBlockMode="top-level"` with explicit `fg`/`bg`; thinking uses the `code` renderable with `filetype="markdown"`.
- Collaborators:
  - `packages/code/src/tui/hooks/use-session-state.ts` — per-session UI state store (messages, loading, tokens, cost, pending queues).
  - `packages/code/src/tui/hooks/use-app-keyboard.ts` — key routing, including `dialogKeyHandler` ownership.
  - `packages/code/src/tui/hooks/use-permission-queue.ts` — serializes permission dialogs.
  - `packages/code/src/services/session-store.ts`, `session-manager.ts`, `snapshot-manager.ts` — transcript persistence, session lifecycle, pre-edit snapshots.
  - `packages/code/src/tui/commands.ts`, `command-types.ts` — palette items and slash registry.

## Registration / gating

- Launched by the CLI's default `$0` command: `packages/code/src/cli.ts:22-31` imports `./tui/index.js` and awaits `launchTui({})`.
- Renderer options are fixed at launch: `exitOnCtrlC: false`, `targetFps: 30`, `useMouse: true`, `screenMode: 'alternate-screen'` (`tui/index.tsx:30-35`).
- `TuiOptions.sessionId` exists but `launchTui(_options)` never reads it; every launch starts at the home route (`tui/index.tsx:8-11`, `app.tsx:94`).
- No config key gates the shell itself. Mount reads `loadConfig()` for custom providers, permission/security config, and `commands.shellExecution`, and `loadSavedConfig()` for the last model/provider.
- Permission profile: the shell performs no policy enforcement; tool calls are gated by the wrapper in `packages/code/src/tools/index.ts` (see [permissions.md](permissions.md)).

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `launchTui.sessionId` | `string` | no | Declared in `TuiOptions`; unused by the implementation. |
| `App.renderer` | `CliRenderer` | yes | Renderer created in `launchTui`; also used for `requestLive`/`dropLive` while streaming. |
| `PromptBar.onSubmit` | `(payload: { text, attachments }) => void` | yes | Receives prompt text with large pastes expanded and whitespace preserved, plus attachment records. `App` passes `handleSubmit`. |
| `PromptBar.onSubmitIntercept` | `(text) => boolean` | no | Returning `true` consumes the submit without sending (mid-text skill completion). |
| `PromptBar.inputKey` | `string \| number` | yes | Textarea remount key; includes `submitKey` and `navKey` and differs between home and chat, so submitting or changing routes resets the input. |
| `PromptBar.width` | `number \| 'auto'` | no | Home uses `min(68, termWidth - 8)`; chat uses `termWidth - 4`. |
| `GitStatusSegment.maxWidth` | `number` | yes | Space left of the version label; the segment drops sync, counts, branch, then truncates the path to fit. |
| `ModalFrame.width` / `height` / `top` | `number` / `number` / `'center' \| 'upper'` | yes | Overlay size and vertical placement; width is clamped to `termWidth - 4`. |

## Outputs

- Render tree: OpenTUI `box`/`text`/`textarea`/`scrollbox` nodes; the shell writes UI through the renderer rather than stdout.
- Overlays emitted in JSX order after the route body: command palette, slash/arg/file autocomplete, one `dialogStep` dialog, update dialog, message controls, permission dialog, ask menu, toast container (`app.tsx:1069-1492`).
- `MessageView` is memoized; only the message whose object changed re-renders. The transcript's scrollbox uses viewport culling.
- Tool headers share one right-edge status slot: an 80 ms braille spinner (`ToolSpinner`, frames from `theme.ts` `SPINNER`) while `msg.streaming` is set, then a green `✓` or red `✗` with a one-cell right margin once the tool finishes. `InlineTool`, `BlockTool`, and the bash, write, edit, todo, job, memory, skill, find_skills, web_search, and lsp views all use it, so completion does not shift the header.
- Tool glyphs and colors come from one `TOOL_ICONS` registry in `tui/utils/icons.ts` (`toolIcon(name)`), resolved with `hasNerdFont()` and a plain fallback. Browser actions share the globe; MCP tools share the puzzle piece; unknown tools fall back to the cog. Reading, execution, write, edit, task, job, LSP, web, memory, skill, todo and ask cards all consume the same registry.
- Bash and shell cards preview up to two command rows and the last ten output lines. The `expand` control sits below the output, directly above the Wall and Timeout row. A left click anywhere on the card toggles the full command and output on mouse release. A drag or a nonempty text selection suppresses the toggle. Only omitted output lines contribute to N. Both sections wrap inside the padded card. The same control changes to `collapse` in place. Controls use the accent color and successful output uses the main text color. Dragging across the text selects it without toggling the card.
- A settled background job renders as one transcript line, not a user-message envelope: `Background Job <n> <state> · <producer> · <jobId> · <elapsed>`. The model still receives the persisted `<task>` payload; `metadata.backgroundCompletion` drives the line and the raw envelope is not shown. `JobRecord.jobNumber` is monotonic and persisted; `producer` names the owning tool.
- Transcript messages are persisted through `SessionStore.addMessage`/`save`; assistant metadata gains `turnDurationMs`, `turnTokens`, `turnTotals`, `patch`, `contextUsage`, `turnStatus`, and `turnReason`. Assistant content stays untouched when a request fails or is interrupted, so partial text remains in the body.
- The assistant footer (agent · model · duration · tokens · done) renders only on the assistant message carrying `turnStatus`, which is set at `agent_end`. Intermediate tool-loop assistant messages keep their per-call usage but render no footer. The final footer uses aggregated `turnTotals` when present. Failed and interrupted turns render an inline outcome callout with the actual reason instead of replacing the response with `[error]` text.
- Terminal title is set at mount and on session load/switch (`setTerminalTitle`, `formatSessionTitle`).
- Home footer left segment: folder glyph + path (home shortened to `~`, separator-normalized), `›`, branch glyph + branch, ahead/behind, then `!conflicts`, `*changed`, `?untracked`. Refresh runs on mount, every 5 s, and when a turn finishes; it is asynchronous and never blocks the render loop. Transient git failures keep the last good status and only clear after three consecutive misses.
- Clipboard writes occur on Ctrl+C with a nonempty selection and when installing an update copies `UPDATE_COMMAND`.
- Markdown links and auto-detected URLs carry OpenTUI link metadata. A plain left click resolves the link under the pointer and opens it with the OS default browser/file handler; Ctrl/Cmd/Shift/Alt clicks are not intercepted.
- LaTeX math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) is converted to Unicode before markdown rendering; fenced and inline code are left untouched.

## Flow

The TUI shares model resolution, workspace tool discovery, request policy and agent construction with [headless execution](headless.md) and ACP. Interactive sessions add approval prompts, context attribution and compaction persistence.


1. `launchTui()` prefixes `console.error` output with `[spectra]`, installs rejection/exception loggers, registers parsers, creates the renderer, renders `App`, and resolves only when the renderer is destroyed (`tui/index.tsx:12-44`).
2. `App` reads `useTerminalDimensions()` for width/height and is state-driven: `route` is `'home' | 'chat'`; `home` renders `HomeTitle`, a centered `PromptBar`, hints, a stats row, `Tips`, and a git-aware footer; `chat` renders `ChatArea`, `PendingQueue`, the prompt (or `SubagentNav` in a child view), and `ActivityFooter` (`app.tsx:95`, `:902-1065`).
3. Prompt typing updates `draftText`/`draftCursor`; front-of-prompt slash input drives `SlashAutocomplete`, argument input drives `ArgAutocomplete` after `argCompleter`, and `@` drives `FileAutocomplete` (`app.tsx:755-805`).
4. `PromptBar.handleSubmit` strips attachment badge text, trims, syncs extmarks, runs the intercept hook, clears extmarks, then calls `onSubmit` (`prompt-bar.tsx:265-279`).
5. `handleSubmit` first tries slash dispatch when the text starts with `/` and has no attachments or folded pastes; unresolved heads produce a warning toast; otherwise it forwards to `submitPrompt` (`use-chat-submit.ts:781-810`).
6. `submitPrompt` snapshots the turn configuration from refs, creates a session on first send, persists the user message, marks the session loading, routes to chat, and resolves the per-session agent (`use-chat-submit.ts:234-450`).
7. Streaming projects `agent.run()` events into UI messages: assistant placeholder on `message_start`, text/blocks and partial tool arguments on `message_update`, final usage/duration/cost plus any structured `turnStatus`/`turnReason` on assistant `message_end`, tool rows on `tool_execution_start|update|end`, and `Ready`/`Error`/`Interrupted` on `agent_end`. Cancelling a live response persists the partial assistant message and its interruption reason before the UI is released (`use-chat-submit.ts`).
8. While `isLoading`, an 80 ms spinner interval advances `SPINNER` and calls `renderer.requestLive()`; cleanup calls `renderer.dropLive()` (`app.tsx:382-391`). Streaming deltas are coalesced on a 16 ms timer per turn, independent of animation frames; the renderer runs at 60 fps while a turn streams and returns to 30 fps when idle. Markdown renders live throughout. Streaming bash, write, and edit previews set `drawUnstyledText={false}` so OpenTUI keeps the previous syntax-highlighted frame visible until the next highlight completes instead of flashing unstyled text on every delta. Tool card headers reserve the right-side status badge (`Exit N`, running/done) with `flexShrink={0}` and `wrapMode="none"`; titles, descriptions, and file paths truncate with `…` instead of wrapping.
9. Overlays are gated by state: `showCmd`, `dialogStep`, `updateVersion`, `msgControls`, `permissionRequest`, `askRequest`; the prompt is unfocused while `showCmd`, `dialogStep`, `msgControls`, `permissionRequest`, or `askRequest` is set, and `updateVersion` does not affect focus (`app.tsx:922`, `:1039`).
10. Child view: `ChatArea.onTaskClick` calls `handleViewChildSession`, which records the parent id and `switchToChildSession` loads the child transcript/state, restores its agent history, resets read/doom-loop trackers, and retitles the terminal (`app.tsx:637-696`).
11. Child-view keys are handled before the main keyboard hook: `Esc` exits (ignored while streaming), `p` moves to the parent, `[`/`]` cycle siblings; overlay states suppress child keys (`app.tsx:699-752`).
12. Exit runs one idempotent `shutdown()`: save the draft, abort the streaming turn, close MCP servers, close the SQLite session store, cancel owned background tasks, then destroy the renderer (2 s fallback). Ctrl+C copies highlighted text first. Without a selection it clears a draft and exits on the second press within 500 ms; Ctrl+D exits. `/exit` remains renderer-driven (`tui/commands.ts:1025-1033`).

## Footer layout rules

- Repository: `folder path › branch-glow branch ahead behind !conflict *changed ?untracked`.
- Counts: `!` = conflicted, `*` = staged + modified, `?` = untracked.
- Detached HEAD shows the short oid plus `(detached)`; no branch segment outside a repository.
- Priority when narrow: version label, sync, untracked, changed, branch, path detail. Conflicts are never dropped.
- Glyphs come from `glyphFor()`; Nerd Font glyphs with plain fallbacks, never emoji.

## State / persistence

- Session transcripts live in `SessionStore`; `useSessionState` keeps UI-only per-session state (messages, loading, status, token usage, elapsed time, tokens/s, cost, pending steering/follow-up, selected model/provider/agent/effort, context usage).
- Streaming bookkeeping is scoped to the active turn: `activeTurns`, `isStreamingRef`, `toolMsgMap`, `toolArgsMap`, `partialToolJson`, and a queued 16 ms patch buffer (`use-chat-submit.ts`). A failed or interrupted turn stores `turnStatus` and `turnReason` in assistant metadata; outcome-only assistant records are excluded from model history by `services/session-history.ts` while remaining visible in the transcript after reopen.
- `useAgent` keeps one `Agent` per `sessionId:session` key plus compaction/attribution/fingerprint maps; `removeSessionAgent` resets and deletes all entries (`use-agent.ts:45-52`, `:375-395`).
- Template command definitions are loaded once at mount and stored in `templateDefinitions`; diagnostics are toasted once per unique `kind:path:message`.
- Restart restores transcripts through `SessionStore`; `dialogStep`, drafts, autocomplete selections, spinner frame, the viewed child session, and toast history are in-memory. The selected model/provider is re-read from saved config.

## Security

- The TUI does not authorize tools. Permission prompts, path safety, read-before-write tracking, SSRF blocking, and loop detection all run in `wrapExecute` (`tools/index.ts:64-230`).
- Permission requests are queued and shown one at a time; `PermissionDialog` offers Allow Once, Allow Always, and Deny, and `onClose` resolves as deny (`app.tsx:1456-1476`, `tui/ui/permission-dialog.tsx:27-29`).
- Ask requests resolve `undefined` when the turn's `AbortSignal` fires, so an interrupted run cannot hang on a question (`app.tsx:273-300`).
- Each turn calls `SnapshotManager.track()` before streaming and `patch()` at assistant completion, so revert metadata is attached per assistant message (`use-chat-submit.ts:409-415`, `:543-556`).
- Selecting terminal text copies it to the clipboard after a 2 s delay; failures are swallowed (`app.tsx:393-411`).
- Child view switching resets read/doom-loop tracking, so a child cannot inherit a parent's read-before-write credits (`app.tsx:669-670`, `:684-686`).

## Errors

| Condition | Result |
| --- | --- |
| Renderer creation or `root.render` throws | `console.error('TUI launch failed:', err)` then `process.exit(1)`. |
| Unhandled rejection / uncaught exception | Logged through the patched `console.error`; the UI keeps running. |
| Template load diagnostic | Warning toast per unique diagnostic; the offending template is not registered. |
| `agent.run()` throws | Partial assistant content is kept, status becomes `Error`, and the assistant metadata gets `turnStatus: 'error'` plus the normalized `turnReason`. If no assistant content arrived, an outcome-only record is appended. |
| `agent_end` carries `errorMessage` | Status `Error`, `turnStatus: 'error'`, and `turnReason` are recorded; otherwise `Ready`/`completed`. Provider failures with partial content preserve both the partial response and the failure reason on session reopen. |
| User interrupts a turn | The live partial response is frozen, `turnStatus: 'interrupted'` and `turnReason: 'Interrupted by user'` are persisted, pending tool calls receive synthetic error results, and the outcome is rendered after reopen. |
| Slash head does not resolve | Toast: "Select a slash command with tab or enter before submitting". |
| Command dispatch rejects | Not caught by `handleSubmit`; the promise rejects and the global `unhandledRejection` logger reports it. No toast is shown. |
| Provider/model not selected | Toast "Connect a provider to send prompts"; submission stops before session creation. |

## Limitations

- Math rendering is a Unicode approximation, not a layout engine: fractions become `(a)/(b)`, roots use `√(…)`, scripts use Unicode super/subscripts with `^(…)`/`_(…)` fallbacks. Matrices, aligned environments, and macros are not rendered.
- Link opening is user-gesture only. Bare URLs rely on the terminal's own link detection; markdown links use OpenTUI link metadata. Unknown URL schemes and nonexistent paths are refused.
- Mermaid fences render through `beautiful-mermaid` for flowcharts, state, sequence, class, ER, and XY charts. Unsupported or malformed diagrams fall back to the original fence. Diagram rendering is source-bounded (20k chars) and does not support interactive diagram features.

- `TuiOptions.sessionId` is accepted but ignored; there is no startup flag to open a specific session.
- The home stats row hardcodes the tool count (`'7 tools'`), so it does not track the actual registry (`app.tsx:958`).
- Only one session is visible. Background sessions continue streaming but their events are applied to that session's state, not the visible one.
- Exactly one `dialogStep` can be set at a time; the update dialog, message controls, permission dialog, and ask menu are independent booleans/objects and can render alongside a `dialogStep`.
- Overlay ordering is implicit JSX order; there is no explicit z-index or focus stack.
- The prompt editor has a scrolling viewport. Large pasted text uses expandable marks. File and image badges remain separate.
- Command execution errors are not converted into UI errors; they surface through the unhandled-rejection logger.
- Home-route `ActivityFooter` is only rendered for `Error`/`Interrupted`, with `runningTools={0}` and empty metrics.

## Tests

- `packages/code/src/__tests__/footer-status.test.ts` — status precedence (permission/question waits over tools), stale-notification suppression, tone selection, label truncation, and width-budget invariants for 0-240 columns.
- `packages/code/src/__tests__/prompt-bar-layout.test.ts` — explicit width keeps `rootWidth`/`bodyWidth`; omitted width stays `'auto'`.
- `packages/code/src/__tests__/prompt-submit-lifecycle.test.tsx` — extmarks are cleared before synchronous teardown, and the submitted payload is `{ text, attachments }`.
- `packages/code/src/__tests__/tui-input-lifecycle.test.ts` — permission dialogs own navigation keys ahead of stale message-control handlers; drafts typed during a stream survive completed, errored, and interrupted outcomes.
- `packages/code/src/__tests__/link-open.test.ts` — plain left clicks open the link under the pointer; modified clicks, drags, right clicks, and non-link cells are ignored.
- `packages/code/src/__tests__/math.test.ts` — fractions, roots, Greek symbols, super/subscripts, inline/display delimiters, currency protection, and code-block preservation.
- `packages/code/src/__tests__/markdown-render.test.ts` — Mermaid fences render to terminal diagrams, non-Mermaid/invalid fences stay intact, and math conversion still applies.
- `packages/code/src/__tests__/code.test.ts` — `openTarget` opens existing files and file URLs and refuses unknown schemes or missing paths.

## Related

- [commands-templates.md](commands-templates.md) — palette and slash dispatch consumed by `App`.
- [permissions.md](permissions.md) — dialog requests, path safety, loop detection.
- [doctor.md](doctor.md) — `/doctor` dialog content.
- [sessions.md](sessions.md), [snapshots.md](snapshots.md), `settings.md` — persistence, revert, and planned settings surface.

## Request sizing

The final tool registry controls built-in tool guidance, skill discovery hints and per-tool instructions. When the estimated fixed request exceeds 90% of the compaction threshold, the runtime uses shorter shared instructions and schema descriptions. Tool names, schema constraints and implementations stay available. Oversized project instruction files can be excerpted with their source paths for follow-up. The estimate is approximate. Large extension catalogs or a single very large user input can still exceed a model window.

## Separate cached and uncached turn usage

Turn footers sum uncached input (↑), generated output (↓), cache reads (⟳) and writes (↥) across calls. Context occupancy remains independent. `utils/turn-usage.ts` normalizes adapter usage for live and saved messages. `turn-usage.test.ts` covers inclusive and exclusive caches.

## Show live turn and subagent activity

`services/turn-meter.ts` tracks each run independently. The prompt shows wall time, uncached input, output and generation speed. Speed averages output between streaming updates, excluding connection time, tools and gaps of 1.5 seconds or more. It appears after 500 ms of samples and hides during pauses. A tilde marks estimates until reported usage arrives. The footer shows cache reads as a percentage of confirmed input including reads and writes across the turn. Child job rows update independently and exclude child calls from parent counters. See `turn-usage.test.ts`.

## Fold large text pastes and bound tool previews

Pastes over 10 lines or 1,000 characters use virtual editor marks. Click Expand last paste to edit the original. History and drafts retain expanded text and fold long entries on restore. The textarea scrolls after 30% of terminal height. Shell cards show up to two command rows and the last ten output lines. Click to expand or collapse. Generic tool output also clips wide lines. Only display text is shortened. See `overflow.test.ts`.

## Browse connected providers and models side by side

The model switcher uses the shared modal frame with a terminal-dependent size capped at 98 columns by 25 rows. Filtering and switching providers keep its dimensions stable. It remembers selection by provider. F2 swaps detail views within two rows when space permits. F3 toggles a favorite. See the model service contract for pricing and local metrics.

## Preview tool images inline on compatible terminals

`components/chat-area.tsx` renders tool images after any tool card, including reads and replayed image-only results. OpenTUI selects Kitty or Sixel. Other terminals show metadata. The first preview opens automatically and the others start collapsed. Click the label to toggle. Previews use embedded bytes up to 16 MiB and fit within 44 columns and 10 rows. User image and file badges remain separate. See `tool-images.test.ts`.

## Shortcut and command reference

`/help` opens a keyboard reference in the shared modal frame. The search field is separated from the result list by one blank row. Tab switches between shortcuts and commands. Typing searches both lists, with exact command names first. Arrow keys, Page Up, Page Down and the mouse wheel move through matches. Escape closes the dialog. The reference leaves turn status alone. Slash autocomplete skips identical suggestion updates to prevent repeated renders when the command registry refreshes.

## Keep the footer active through streaming and tool calls

The current session’s turn meter drives the prompt, footer and interrupt hint. A superseded stream cannot clear its replacement. The footer pulses a fixed activity glyph and highlights a moving section of its label. Thinking and composing cues rotate every eight seconds within the same phase. These cues are presentation text. The underlying activity comes from stream and tool events. Reading, searching and delegating have dedicated icons. Other tools use a wrench. Unicode mode uses monochrome symbols. Permission and question prompts take precedence. See `footer-status.test.ts` and `tui-input-lifecycle.test.ts`.

Active indicators share a 100 ms clock in `hooks/use-activity-clock.ts`. Only the footer, prompt counters, live jobs and tool spinners subscribe. The clock stops with its last subscriber. Busy labels reserve a fixed width so context, cost and cache stay aligned. Narrow terminals drop trailing metrics first. Context turns amber at 90% usage. Inline tools highlight filenames, ranges and patterns. Job rows distinguish agent, activity and duration. The prompt, job rows and completed turns share input and output colors. Cache counts and the footer hit rate use purple.

## Interrupt pending turns immediately and stream tool progress during execution

Escape cancels the current session's turn even during configuration or before the provider sends headers. The prompt timer stops immediately, queued previews flush, the consumer ignores late events, and any partial response plus interruption reason is persisted for session reopen. A third-party server can still take time to stop. Background jobs keep their independent lifecycle. See `tui-input-lifecycle.test.ts` for stalled setup, stalled response, partial-response persistence, draft retention and tool progress coverage.
