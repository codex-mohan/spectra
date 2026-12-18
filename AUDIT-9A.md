# Spectra Code request audit · Phase 9A

17 December 2026 · TypeScript coding harness · Windows · local working tree including Phase 9C

## Phase 9B verification update

The runtime now uses workspace-bound tools, permission gates in ACP, inherited role restrictions and budget-aware instructions. Re-running the fixture measures the updated code. The original audit follows this update.

The shared runtime regression test now captures requests from the TUI session factory, ACP adapter and headless runner using the same workspace and test provider. It compares model metadata, role, tool schemas, instructions and recalled memory after normalizing the session start timestamp. An unattended write is denied in all three hosts. The CLI suite separately exercises streamed HTTP requests, SQLite resume and execution limits. These checks use synthetic responses and do not measure live provider performance.

| First request | Original | Updated |
| --- | ---: | ---: |
| TUI Build, 8K | 8,385 | 5,755 |
| TUI Build, 128K | 8,547 | 8,846 |
| ACP Build, 8K | 6,646 | 4,100 |
| Explore child, 8K | 6,890 | 4,753 |

The 8K Build fixture retains all 24 tool names and executable handlers. It preserves detailed guidance for memory, reading, editing, LSP and delegation. For larger windows, the full schemas remain and previously omitted tool guidance increases the estimate. The latest fixture counts recalled notes inside a copied user message, so the memory column is a subset of history in the numeric report. Paths and platform can shift these estimates.

The [workspace policy tests](packages/code/src/__tests__/workspace-policy.test.ts) cover workspace isolation, ACP permission decisions, mixed read/write tools, long project files, loopback compaction and an eleven-step ACP run with a fake provider. No live model quality benchmark has been run. Extremely large extension catalogs, individual tool results and user inputs can still exceed a window.

## Follow-up review of ae9fe52

The review covered the 84-file change across SDK primitives, app session wiring, host setup, workspace permissions, tools, memory, tests, release notes and feature contracts. The [installed SDK fixture](SDK.md) isolates package behavior from host policy. The original request measurements below remain historical.

| Finding | Correction and regression evidence |
| --- | --- |
| The import script rewrote source manifests and instantiated an invalid model string. Importing Code opened SQLite immediately. | Stage publishable files outside the repository, validate the public examples, then check all package imports and verify no jobs database appeared. |
| An override could consume the reply reserve. Restored summaries could hide newly pinned content. | Account for fixed inputs, preserve reply capacity and revalidate cached and restored pins. See `compaction.test.ts` and `agent-convenience.test.ts`. |
| A finished response exactly at the spending cap was classified as exhausted. | Allow completion at equality and still block additional work. The CLI fixture checks exact completion, overshoot, pending tools and resumed spend. |
| User skills could alter proposal test results. | Isolate compatibility roots as well as the application home in `propose-skill.test.ts`. |

The review used synthetic providers and Windows tests. Live model quality, OS sandboxing, unattended workflows and the reproducible harness baseline remain outside this evidence.

## Original findings

**Fix permission and workspace consistency first. Then make the initial request fit.** The 8K Build fixture exceeds its window before the model can reply. Removing memory alone would leave only 114 estimated tokens for output. Changing the summarizer cannot shrink the system prompt or tools.

## Findings in order of impact

| Priority | Observed behavior | Required regression check for 9B |
| --- | --- | --- |
| P0 | ACP session creation calls `createAllToolsWithExtensions` without a security manager. The identical synthetic project-memory read returned a permission error through TUI and child wrappers and returned the fixture note through ACP. Plugin hooks and tool-local checks still apply. The wrapper gap also covers shell, writes, MCP and custom tools. | Share the permission path. In a noninteractive client, deny operations needing unavailable approval. Recheck permission, path safety and output before and after a denied operation on each surface. |
| P0 | The environment names the session directory. Read and memory receive it, while write, grep, glob and default shell use process cwd. Edit supports a cwd but the registry passes only snapshots. ACP also discovers custom tools, plugins and roles from process cwd. | Open two sessions from a third launch directory. Read, search, edit and write the same relative name and assert isolation, including permission targets and config. |
| P0 | Plan and Explore promise read-only access. Their deny lists still expose LSP mutations, memory saves, browser interactions and delegation to a full General child. Permissions may still block individual calls. Debug retains shell. | Intersect role and parent capabilities per action, including MCP, plugins and children. Deny unknown mutations. Exercise read and write variants of each mixed tool. |
| P0 | `resolveCompactionBudget` reserves at least 16,384 tokens, capped at window minus one. At 8,192 it reserves 8,191 and sets both threshold and recent history target to **1**. A single message has no cut point. With more history it can attempt summaries almost every step. Keyless local sessions skip the summarization call. | Size reserve and recent history against the actual window. Budget fixed inputs before dispatch. Verify useful completion space at 8K, 16K, 32K and 128K, with and without a key. |
| P1 | The base prompt always advertises seven tools, including edits and bash in restricted roles. It omits guidance for many enabled tools. `ask`, `todo` and `propose_skill` supply `promptGuidelines` but SDK `Agent.buildContext` copies only name, description and parameters. | Render concise guidance from the final allowed registry once. Test that unavailable names disappear from instructions and that each remaining rule reaches the provider. |
| P1 | ACP adds a ten-turn fallback, omits automatic compaction, ignores TUI effort selection and uses only explicit model config for memory sizing. Child creation does not install the TUI transform or query refresh. The TUI registry model can lack the separately resolved window. | Use a shared resolved model, explicit turn policy and documented child inheritance. Compare actual request options and test the eleventh step. |
| P1 | Untrusted workspace notes share the role's developer channel. Google folds them into system instructions. Repository instructions and plugin text are concatenated directly into the system prompt. Source labels alone cannot enforce authority. | Separate policy from background data. Exercise contradictory project text, tool output and memory in each serializer. Ensure none can expand permissions. |
| P1 | Tool alias `WebSearch` normalizes to `web_fetch` while the registered search tool is `web_search`. Empty allowlists are treated as unrestricted. The SDK indexes tools by name, so collisions can replace earlier tools. | Test allow and deny aliases, explicit empty lists, duplicate extension names and hidden roles. |
| P2 | Todo view, job reads and IRC list receive write-tier classification. Disabled memory still occupies a schema slot and rejects the call at execution. The skill hint uses discovered skill count before role filtering. | Compute visibility and cost after filtering. Split read and mutation tiers. Keep the execution check for stale requests. |

## Reproducible request measurements

Run from `packages/code` in PowerShell after building workspace dependencies.

```powershell
$env:SPECTRA_AUDIT_REPORT = '1'
bun run test src/__tests__/request-audit.test.ts
Remove-Item Env:SPECTRA_AUDIT_REPORT
```

The [fixture](packages/code/src/__tests__/request-audit.test.ts) constructs the three configurations from production factories, uses the real SDK loop and intercepts its provider stream. It loads a synthetic instruction, profile and workspace note. The fake assistant calls memory, receives a result, then stops. A second user turn receives a forced compacted prefix from the real history reducer. For ACP and children this last step is a comparison against supplied history. Neither has the TUI's automatic summary path. No real client launch, external provider, live credentials or model quality measurement is involved. The report emits counts and public identifiers only.

| Surface and window | Base | Environment + file | Role | Memory | Schemas | First | Follow-up | After summary |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| TUI Build 8,192 | 1,979 | 186 | 519 | 307 | 5,328 | **8,385** | 8,421 | 8,337 |
| TUI Build 128,000 | 1,979 | 186 | 519 | 469 | 5,328 | 8,547 | 8,583 | 8,499 |
| ACP Build 8,192 | 1,979 | 186 | 519 | 307 | 3,589 | 6,646 | 6,679 | 6,598 |
| ACP Build 128,000 | 1,979 | 186 | 519 | 469 | 3,589 | 6,808 | 6,841 | 6,760 |
| Explore child 8,192 | 1,979 | 186 | 322 | 39 | 4,298 | 6,890 | 6,926 | 6,842 |
| Explore child 128,000 | 1,979 | 187 | 322 | 39 | 4,298 | 6,891 | 6,927 | 6,843 |

The first five columns add up to the fixed request estimate. History adds 66 for the first user turn, then 15 for the tool call and 21 for denial or 18 for success. The summary and new request add 12 + 6 instead. The tests reconcile every row with `services/context-usage.ts` before provider usage arrives. It estimates UTF-8 bytes divided by four, rounded up, with message framing and OpenAI-style tools. Paths, platform and tokenizer change the numbers. After a response, the meter uses reported prompt usage when available, subtracts estimated fixed costs with a zero floor, then adds the assistant estimate. Provider framing, caching and schema conversion can change the actual bill.

Optional examples measured separately were 129 for find_skills, 128 for skill, 51 for a synthetic MCP lookup and 35 for a minimal plugin tool. These exclude the TUI hint, plugin prompt text, references and returned content. Real tool catalogs vary. The repository's own AGENTS.md is 28,138 bytes on this checkout, roughly another 7,035 tokens before wrapping if loaded in full. The synthetic fixture excludes ancestor and personal instructions.

## Instruction ownership and precedence

Paths below are relative to `packages/code/src` except where indicated.

1. `utils/platform.ts` provides identity, environment defaults, seven tool descriptions, tool selection, coding style, Git safety, tone, uncertainty and verification workflow. Build and General repeat read-first, style and edit rules. The base forbids unrequested commits, while this repository's AGENTS.md directs automatic commits and repeats its CI section. The prompt has no explicit arbitration for such conflicts. The Windows shell rule mixes cmd built-ins with PowerShell, and POSIX execution uses the platform shell without guaranteeing Bash.
2. `services/context.ts` appends model, paths, home, shell, session timestamp and date, then available reference directories, plugin sections and instruction files. `utils/paths.ts` discovers global configuration followed by ancestors from root to cwd, including AGENTS, CLAUDE, SPECTRA, INSTRUCTIONS and compatibility directories. Imports default to depth five and a million characters per file. Exact content duplicates prefer project scope, nearer depth and then source priority. Different conflicting text survives in discovery order. No aggregate model-sized instruction limit exists.
3. `agents/catalog.ts` merges Markdown definitions over built-ins. Nonempty bodies replace prompts and supplied lists replace tool policies. `agents/tool-filter.ts` applies a nonempty allowlist then subtracts denied names. Build (519) and General (450) retain all 24 fixture tools. Plan (473) and Explore (322) drop bash, edit, write and propose_skill. Debug (492) drops the last three. Hidden Title (182) has a one-turn limit and retains 16 tools if this filter is used. These are registry measurements, not evidence that title generation actually invokes them.
4. `tui/hooks/use-agent.ts` adds the skills hint to the stable prompt. `buildContextMessages` emits role then bounded notes. `services/memory-context.ts` refreshes TUI and ACP notes before each call using the latest user text. Fixed notes, learned preferences and up to two section hits per scope share the byte budget. Children preload workspace notes only. Explicit tool reads still need separate scope policy.
5. `packages/agent/src/agent.ts` transforms history before the request hook, merges configured and per-run context, then serializes registered tool definitions. `services/compaction.ts` asks a separate call to preserve goals, decisions, files, errors, progress and next steps, then inserts a user-role summary and intact recent history only if smaller. The summary is generated text. It should never grant authority. The TUI's standalone constructor omits the main path's safety option and per-request usage snapshot refresh.
6. `integrations/acp/server.ts` omits proposals because it lacks review UI. `tools/task.ts` reuses secured tools, with no interactive ask handler or discovered skill tools. `ask` in either noninteractive host returns an unsupported-session message as ordinary text. Omitting interactive features is reasonable. Advertising an unusable operation wastes context.

## Provider boundary

| TypeScript adapter under packages/ai/src/providers | Delivery and caveat |
| --- | --- |
| openai-completions | System first. Native OpenAI and Codex use developer items before the last user message. Other compatible endpoints, including OpenRouter via this adapter, receive a tagged user message. Function tools use nested parameters. |
| openai-responses | System becomes developer on reasoning models. Role and memory are developer items before the last user input. Function calls and outputs have distinct item types. Codex wraps this adapter. |
| anthropic | Separate system field and input_schema tools. Context tags prefix the final user content, with a synthetic user fallback. A tool result is represented as user content, so placement can differ on follow-ups. |
| google and Vertex | System and trimmed context join systemInstruction. Roles map to user/model, tools to function declarations and results to function responses. |

Completions and Responses map requested reasoning effort through separate branches. Responses gates reasoning on model metadata. Anthropic and Google use numeric thinking budgets. A TypeScript cast cannot validate endpoint support. The harness may omit reasoning metadata even when an effort is selected. The fixture exercises both OpenAI message converters, Anthropic message lowering and Google tool conversion. Provider unit tests supplement these checks. Full HTTP bodies, endpoint acceptance and actual tokenizer counts remain unmeasured.

## Tool contracts

`tools/index.ts` creates 24 TUI tools with a parent configuration. ACP Build carries 19 of those, excluding propose_skill, todo, task, job and irc. It also loads custom tools. The secured path adds connected MCP and plugin tools. TUI separately discovers skills. Each number below estimates a single OpenAI-style schema, so individual rounding differs from the combined cost.

Every built-in has a fixture that passes its SDK argument parser. For each action/op enum the fixture checks all declared values and rejects an unknown one. This is deliberately a parser test. Conditional requirements, permissions and output depend on execution. The denied-read test runs through the real SDK. Other operations below combine handler inspection with existing focused tests. Destructive actions and remote calls were not replayed.

| Owner under tools/ | Tool and estimate | TUI gate | Execution contract and remaining gap |
| --- | --- | --- | --- |
| shell.ts | bash 210 | exec | Command, timeout and optional workdir. Streams and combines output. Exit status lives in details and error flag. The base promise of separate stdout, stderr and exit code overstates model-visible output. |
| read.ts | read 314 | read | Path, selectors or pagination. Returns text, file blocks or artifact references. URL and internal protocols make a read broader than a local file. See read-tool tests. |
| write.ts | write 142 | write | Creates parents and overwrites. Returns change information. Read tracker and path checks depend on the wrapper. Cross-directory isolation is unverified. |
| edit.ts | edit 260 | write | Exact old/new replacement or exclusive hashline patch. Zod refinement rejects combinations the flat schema permits. Patch snapshots must match the read workspace. See edit-match and hashline suites. |
| grep.ts, glob.ts | grep 176, glob 157 | read | ripgrep content matches or file paths. Defaults to 50 and 100 results respectively. Rely on process cwd. Verify missing binary and clipping behavior before replacing discovery. |
| web-fetch.ts | web_fetch 130 | network | Guarded fetch returns Markdown, JSON formatting, plain text or a URL/HTTP error. The base description promises Markdown alone. |
| web-search/index.ts | web_search 202 | network | Query, recency and limit produce ranked snippets. Requires configured provider credentials. Alias defect above. See web-search tests. |
| lsp.ts and lsp/actions | lsp 383 | read or write | diagnostics, definition, type_definition, implementation, references, hover, symbols, status and capabilities query servers. rename, rename_file, code_actions, format, reload and request use the write gate, including previews. Action-specific fields are checked later. Format applies by default. |
| memory.ts | memory 459 | read or write | read/list/search/reflect are read tier. add/replace/remove are fixed-file mutations. save/archive/restore/forget/rebuild/split manage documents. Target and operation are independent enums, so unsupported combinations reach the handler. Revision and per-scope checks are essential. See both memory suites. |
| propose-skill.ts | propose_skill 420 | write | create and evolve produce pending proposals. Evolve requires an existing ID. Review stays in TUI. See propose-skill tests. |
| ask.ts | ask 182 | read | Questions and options yield structured answers, cancellation or an unsupported message. The schema permits empty options and an out-of-range recommendation. See ask-tool tests. |
| todo.ts | todo 595 | write | init, add_phase, add, start, done, drop, update, move, view and clear act on the session tree. Operation-specific fields remain optional in the advertised schema. Largest single definition. |
| task.ts | task 396 | write | Single prompt, task array or resume ID. Returns results or job IDs. Requires parent ownership and a subagent definition. Empty arguments pass shape validation. See task-tool tests. |
| job.ts | job 234, irc 99 | write | Job list/status/probe/transcript/wait inspect work. send/pause/resume/restart/cancel control it. IRC list/send addresses peers. IDs and ownership are runtime concerns. See job-registry tests. |
| browser.ts | browser_open 224, browser_observe 161, browser_click 119, browser_type 109 | browser | Open checks the URL host with a security manager. Other operations use session tabs, references or selectors. The generic permission call is skipped for browser tools. Test navigation after clicks and submits independently of opening. |
| browser.ts | browser_extract 101, browser_wait 83, browser_screenshot 106, browser_close 81 | browser | Extract text or attributes, wait for a condition, return an image, close one or all tabs. Require session context. See browser-tools, browser-network and browser-tab suites. |

### Extensions and outputs

- `packages/agent/src/define-tool.ts` converts Zod to provider JSON, validates prepared input and normalizes results. Tool details and UI labels are separate from model content. `tools/index.ts` applies plugin hooks and output guards. A plugin can replace the result. Large text can become a local artifact. The generic guard defaults to 200,000 bytes, far beyond an 8K prompt.
- `tools/mcp-tool.ts` maps scalar fields and string enums but generalizes arrays and objects. Nested constraints can disappear. Text extraction drops non-text blocks. TUI wraps MCP calls with a permission check. ACP only applies the output guard here.
- `plugins/host.ts` contributes system sections, tool definitions and hooks. Custom tools are loaded by the extensions factory. Their actual cost, authorization and result shapes depend on the installation. No user extension code was needed for this fixture.
- `packages/agent/src/tool/skill.ts` provides discovery and loading. Full instructions arrive as tool output after selection. Discovered skills are absent from ACP and child factories. Verify names against the final role before adding a discovery hint.

## Closure criteria for the next phase

1. Centralize workspace, tool policy and role intersection. Make denied operations return consistent errors before side effects. Remove the current ACP characterization expectation once the gap closes.
2. Keep a small always-visible coding tool set and make optional tools discoverable on demand. Validate discovery with real tasks. Cap combined instructions, history, memory and output against each model window. Compare success, invalid calls and retries alongside token savings.
3. Replace reconstructed host configurations with tests against the shared factory. Capture synthetic outbound HTTP bodies per adapter, exercise real compaction triggers and check keyless execution. Preserve the current numeric fixture as the before measurement.
