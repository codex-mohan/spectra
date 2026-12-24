# Search tools

> Exposes `glob` for file discovery and `grep` for content search. Both use Branchcut 0.4.0, preferring the `@branchcut/node` binding for path discovery and the unified CLI for content search or fallback.

## Source

- Entry: `packages/code/src/tools/glob.ts` — `createGlobTool()` validates arguments and formats discovered paths.
- Entry: `packages/code/src/tools/grep.ts` — `createGrepTool()` validates arguments and formats content matches.
- Entry: `packages/code/src/services/search.ts` — `@branchcut/node` 0.4.0 and Branchcut 0.4.0 CLI backend selection, glob normalization, JSONL parsing, cancellation, and typed search errors.
- Tool helpers: `packages/code/src/tools/utils.ts` — text results, error results, and structured backend details.
- Collaborators:
  - `packages/code/src/tools/index.ts` — registers both tools in `createBuiltinTools()` and applies permission tiers.
  - `packages/code/src/security/index.ts` — extracts `args.path` for file-tool checks and external-directory approval.

## Registration / gating

- Registered by: `createBuiltinTools()` in `packages/code/src/tools/index.ts`.
- Enabled by: always. No config key disables either tool, and the toolset is filtered by the selected agent profile normally.
- Permission profile: read. Both tools declare `capabilities: { reads: true, writes: false }`.
- Approval tier: `read` in `approvalTier()`.
- A supplied `path` is checked through the file-tool path pipeline, including `external_directory` approval when it leaves the workspace. With no `path`, the tool name (`glob` or `grep`) is the permission identity.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `pattern` | `string` | yes | For `glob`, a glob pattern such as `**/*.ts` or `*.{ts,js}`. For `grep`, a regular expression evaluated with Branchcut `-E`. |
| `path` | `string` | no | Directory to search. Resolved relative to the tool's workspace `cwd`; defaults to `cwd`. |
| `maxResults` | `number` | no | Positive result cap. `glob` defaults to 100; `grep` defaults to 50. Fractions are floored and non-positive or non-finite values use the default. |
| `include` | `string` | no | `grep` only. A glob filter passed to Branchcut `--glob`; a leading `!` becomes an exclusion (`--exclude`) instead. Short globs such as `*.ts` are normalized to `**/*.ts`. |

`ContentSearchRequest` also supports a service-level `context` line count. The current `grep` tool does not expose it.

## Outputs

- `glob`: newline-separated absolute paths sorted lexicographically. No matches return `No files matched the pattern.` Truncation appends `... (<total> results, truncated at <limit>)`.
- `grep`: newline-separated `path:line:text` matches. No matches return `No matches found.` Truncation appends `... (truncated at <limit> results)`.
- Tool `details`: `backend` (`branchcut-native` or `branchcut-cli`), `backendReason`, optional `binaryPath`, optional `nativeModule`, optional `fallbackFrom`/`fallbackReason`, and `truncated`/`total`. Errors add a stable `error` code and, when applicable, `attemptedPaths`.
- Events: none beyond normal tool execution events emitted by the agent loop.
- Files: none. Search is read-only.

## Flow

1. `createGlobTool()` and `createGrepTool()` resolve the workspace, sanitize the result limit, and call `discoverFiles()` or `searchContent()`.
2. `normalizeSearchGlob()` prefixes patterns without `/` with `**/`, preserving `*.ts` and `*.{ts,js}` as recursive patterns while leaving explicit paths such as `src/*.ts` unchanged.
3. `discoverFiles()` first tries `@branchcut/node` when native use is enabled. Resolution order is an injected `nativeLoader`, `SPECTRA_BRANCHCUT_NODE_PATH`, bare `@branchcut/node`, then bundled `branchcut-node` directories next to the executable or package roots.
4. A native `Query` is compiled with the normalized glob, `**/.git/**` exclusion, hidden-file inclusion, and ignore rules enabled. Yielded relative paths are resolved against the search directory, sorted, and capped. If native traversal fails before yielding anything, the service records the failure and falls back to the CLI explicitly. A failure after yielding results becomes `SEARCH_TRAVERSAL_ERROR`.
5. `searchContent()` always selects the Branchcut CLI with `fallbackFrom: "branchcut-native"` and a reason explaining that the native query API exposes paths only and cannot return content matches or line numbers. Regex content search (`-E`) uses the unified Branchcut 0.4.0 `branchcut` executable.
6. Binary resolution checks an explicit `binaryPath`, `SPECTRA_BRANCHCUT_PATH`, the directory beside the Spectra executable, and packaged `binaries/<platform>-<arch>/branchcut(.exe)` locations.
7. `glob` runs `branchcut find --json --hidden --ignore --exclude **/.git/** --glob <pattern> --cwd <dir>`.
8. `grep` runs `branchcut grep --json -E --hidden --ignore --exclude **/.git/** [--glob <include> | --exclude <include>] [--limit <n>] [--context <n>] --cwd <dir> -e <pattern>`.
9. Both paths parse JSON Lines, reject malformed lines or incomplete records as protocol errors, surface Branchcut error records and exit codes above 1 as traversal errors, and accept exit code 1 as a normal no-match result. Branchcut 0.4.0 match and context records include `schema_version`, `byte_offset`, `text_start`, and `spans`; the parser reads `path`, `kind`, `line`, `column`, `text`, and `spans` and ignores additional fields.
10. Content matches and context records are sorted by absolute path, line, and column. `grep` formats only match records; context records remain available through `searchContent()`.

## State / persistence

- Stateless. Every CLI call starts one child process and no results are cached on disk.
- The native module is loaded lazily by the JavaScript runtime; each call constructs a fresh query.
- An abort signal kills and closes the child process before rejecting. No temporary files are created.

## Security

- Both tools are read-only and route through the shared file-tool permission layer. External paths require approval according to the active approval mode.
- Search directories and patterns are checked for null bytes before spawning a backend.
- The CLI is invoked with an argv array, never through a shell, so patterns and paths cannot inject commands.
- `--hidden` includes dotfiles inside the searched tree. `--ignore` honors Git ignore sources and `.ignore` rules, and the service explicitly excludes `**/.git/**`.
- Branchcut is expected to be present in the package or configured through `SPECTRA_BRANCHCUT_PATH`. The tool reports the attempted paths instead of silently falling back to an unrelated `rg` binary.
- Cancellation terminates the child process and removes the abort listener.

## Errors

| Condition | Result |
| --- | --- |
| Neither the native module nor a CLI binary is available | `Search backend unavailable: ...`; `details.error = "SEARCH_BACKEND_MISSING"` and `attemptedPaths`. |
| Branchcut returns an error record or exits above 1 | `Glob search failed: ...` / `Search failed: ...`; `details.error = "SEARCH_TRAVERSAL_ERROR"`. |
| Malformed JSONL or a record missing required fields | `...: Invalid JSONL from Branchcut CLI: ...` or missing-field message; `details.error = "SEARCH_PROTOCOL_ERROR"`. |
| Abort signal fires before or during a search | `Search cancelled.`; `details.error = "SEARCH_CANCELLED"`. |
| Pattern or path contains a null byte | `SEARCH_INVALID_REQUEST` error. |
| No paths or matches | Normal text result (`No files matched the pattern.` or `No matches found.`), not an error. |
| Unexpected spawn failure | `Glob search failed: ...` / `Search failed: ...`; `details.error = "SEARCH_FAILED"` or a more specific `SearchError` code. |

## Limitations

- The native binding currently lists paths only. Content search and line-number reporting always use the CLI.
- Verified against Branchcut 0.4.0 and `@branchcut/node` 0.4.0. The 0.3.0 archive shipped regex support in a separate `branchcut-regex` executable, so `branchcut grep -E` requires the unified 0.4.0 CLI.
- `grep` collects JSONL records in memory before returning its final capped result. `--limit` is passed to Branchcut, but a result with exactly the requested number of matches is conservatively marked truncated because the CLI does not report whether more matches exist.
- `glob` collects all native/CLI paths before applying `maxResults`.
- `grep` uses Branchcut regular-expression syntax through `-E`; replacement, multiline matching, and configurable encodings are not exposed.
- The CLI fallback requires the platform Branchcut binary to be staged under `packages/code/binaries/<platform>-<arch>/`, placed beside the Spectra executable, or selected with `SPECTRA_BRANCHCUT_PATH`. The optional `@branchcut/node` binding is used only when its native module can be resolved.
- Non-UTF-8 path buffers and NUL-delimited output are not exposed by the tool wrappers.
- No symlink-following, metadata, or context-line options are exposed by `grep`.

## Tests

- `packages/code/src/__tests__/search.test.ts` — glob normalization, native query selection, explicit CLI fallback, missing binaries, JSONL protocol/traversal errors, cancellation, null-byte rejection, tool formatting, and structured details.
- Manual fixture verification against the Branchcut 0.4.0 Windows and Linux builds covered hidden files, `.gitignore`/`.ignore`, Unicode paths, regex, context lines, no matches, cancellation, and traversal errors.
- Native binding verification against `@branchcut/node` 0.4.0 covered Bun and Node module loading, native file discovery, and explicit content-search CLI fallback.

## Backend parity comparison

`bun benchmarks/search-parity.ts <branchcut-cli> <branchcut-node-package-dir> [iterations]` generates a deterministic corpus, runs the legacy `rg` commands and both Branchcut paths, asserts equal sorted file lists and equal `path:line:text` matches, and reports median timings. On Windows x64 on 2026-12-24 with ripgrep 15.1.0 and Branchcut 0.4.0, `*.ts` discovery plus `NEEDLE_[0-9]+` content search over 1,202 discovered files and 5 matches was identical across all three paths:

| Path | Files | Matches | Calls | Estimated tokens | Glob median | Grep median | Locate median |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `rg` legacy path | 1,202 | 5 | 2 | 25,678 | 31.5 ms | 73.9 ms | 146.5 ms |
| `@branchcut/node` discovery + CLI grep | 1,202 | 5 | 2 | 25,599 | 182.9 ms | 112.5 ms | 352.7 ms |
| Branchcut CLI discovery + CLI grep | 1,202 | 5 | 2 | 25,599 | 50.7 ms | 112.6 ms | 198.1 ms |

The legacy `rg` path count was 1,202 after ignoring the fixture's ignored directories. The two Branchcut paths returned the same files and matches, with slightly fewer estimated tokens because of shorter absolute path formatting. Calls are one `glob` discovery plus one `grep` content search, and estimated tokens use `ceil(output characters / 4)` over the combined tool output. Timings include process startup per call and are platform-dependent.

## Related

- [permissions.md](permissions.md)
- [tool-registry.md](tool-registry.md)
- [agent-loop.md](agent-loop.md)
