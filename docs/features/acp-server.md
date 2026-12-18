# ACP server

> Runs Spectra as a JSON-RPC 2.0 agent server over stdio for Agent Client Protocol clients, started with `spectra acp`.

## Source

The [headless CLI](headless.md) and TUI share model resolution, tool discovery, role policy, request preparation and session construction with ACP. ACP omits interactive questions and proposal review.

- Entry: `packages/code/src/integrations/acp/server.ts` — `ACPAdapter`, JSON-RPC dispatch, session creation, prompt streaming.
- Entry: `packages/code/src/cli.ts:470-479` — `acp` CLI command instantiates the adapter and calls `start()`.
- Collaborators:
  - `packages/code/src/integrations/acp/index.ts` — re-exports `ACPAdapter`.
  - `packages/code/src/agents/registry.ts` — `AgentRegistry.setConfig` updated for each session.
  - `packages/code/src/agents/index.ts` — agent catalog and `filterToolsByAgent`.
  - `packages/code/src/services/context.ts:16-18` — `buildAcpSystemPrompt` wraps `loadContext`.
  - `packages/code/src/services/auth-store.ts`, `services/model-service.ts` — credentials and provider headers.
  - `packages/code/src/integrations/mcp/client.ts` — `connectAllServers` on session creation.

## Registration / gating

- Registered by: the yargs command `acp` (`cli.ts:470-479`); it is a process mode, not a tool.
- Enabled by: invoking `spectra acp`. No config key gates it.
- Each session gets a workspace security manager. The adapter has no permission dialog. Calls requiring interaction return a denial before execution.
- Transport: newline-delimited JSON on `stdin`/`stdout`; a startup line is written to `stderr` (`server.ts:58`). stdout is reserved for protocol messages.

## Inputs

### JSON-RPC methods

| Method | Params | Result |
| --- | --- | --- |
| `initialize` | none | `{ protocolVersion: "0.1.0", serverInfo: { name: "Spectra Code", version }, capabilities: {} }`. |
| `session/new` | `{ sessionId?, cwd? }` | `{ sessionId, serverInfo }`; creates an `Agent`. |
| `session/prompt` | `{ sessionId, message: { role, content } }` | `{ status: "accepted" }`, then streamed `session/update` notifications. |
| `session/cancel` | `{ sessionId }` | `{ status: "cancelled" }`; aborts and deletes the session if present. |
| `shutdown` | none | Process exits with code 0 and no response. |

- `session/new` config resolution: `config.agent || "build"`; `config.model || "anthropic/claude-sonnet-4-20250514"` split on the first `/` into provider and model id; API key lookup through the auth store; headers through `resolveProviderHeaders`. Missing agent definition returns `Unknown agent: <name>` with code `-32603` (error code delivered in-band as a JSON-RPC error).
- `session/prompt` accepts `message.content` as a string, or anything else via `JSON.stringify`.
- `spectra run` accepts `--workspace`, `--agent`, `--model`, `--reasoning-effort`, `--max-time`, `--max-turns`, and `--max-cost`.

## Outputs

- Responses are written as single-line JSON with the request `id`.
- Notifications use method `session/update` with `{ sessionId, status?, content?, toolCall?, message?, error? }`:
  - `status`: `running`, `thinking`, `done`, `error`.
  - `content`: `{ type: "text" | "thought" | "toolcall", text: <delta> }` for assistant text, reasoning, and partial tool-call arguments (`server.ts:211-231`).
  - `toolCall`: `{ id, name, args?, result?, status: "running" | "completed" | "error" }` on tool execution start/end (`server.ts:233-251`).
  - `message`: the last assistant message `{ role, content, stopReason }` on `agent_end` (`server.ts:253-266`).
- Errors use JSON-RPC error objects with codes `-32601` (method not found), `-32602` (session not found), `-32603` (internal/session creation failure).

## Flow

1. `start()` reads stdin line by line, parses each line as a JSON-RPC request, and dispatches it; malformed JSON is ignored without a response (`server.ts:57-79`).
2. `initialize` reports protocol version `0.1.0`, server name `Spectra Code`, `APP_VERSION`, and empty capabilities (`server.ts:98-104`).
3. `session/new` resolves the catalog, plugin host, model settings, context window and security policy for the requested workspace. The role controls the turn limit and reasoning setting. There is no implicit ten-turn limit. The adapter shares instruction preparation and automatic compaction with the coding runtime.
4. `session/prompt` looks up the session, responds `accepted`, notifies `running`, then iterates `agent.run({ role: "user", content, timestamp })`, translating every `AgentEvent` into `session/update` notifications and stopping at `agent_end` (`server.ts:174-209`).
5. `session/cancel` aborts the agent and removes the session from the in-memory map (`server.ts:274-283`).
6. When stdin closes, all sessions are aborted, the map is cleared, and the process exits 0 (`server.ts:74-78`).

## State / persistence

- Sessions are an in-memory `Map<string, AcpSession>` (`server.ts:55`); nothing is written to the session database and there is no `session/load` or resume.
- Session ids are client-supplied or `crypto.randomUUID()`; they are not validated for uniqueness beyond `Map.set`.
- `AgentRegistry.setConfig` is process-global and overwritten by each `session/new`.
- MCP connections are process-global and shared across sessions.

## Security

- Built-ins use the workspace permission wrapper. MCP and custom tools have explicit approval gates. Their implementations and configured plugin code still run with host privileges.
- The client declares no capabilities and is never asked to perform filesystem or terminal operations; all tool execution is server-side.
- Credentials are read from the local auth store and model headers are constructed server-side; they are not sent to the ACP client.
- Trust boundary is the stdio pipe: any process able to write to stdin can create sessions and run tools with the user's privileges.
- `shutdownAllServers` is imported but never called (`server.ts:10`), so MCP child processes are not explicitly closed before exit.

## Errors

| Condition | Result |
| --- | --- |
| Unknown method | Error `-32601`, `Method not found: <method>`. |
| Prompt for unknown/cancelled session | Error `-32602`, `Session not found: <id>`. |
| Unknown configured agent | Error `-32603`, `Unknown agent: <name>`. |
| Session setup exception (providers, config, auth) | Error `-32603` with the exception message. |
| Agent stream throws while streaming | `session/update` with `status: "error"`; while `agent.isStreaming`, the error notification is suppressed. |
| Malformed JSON line | Ignored; no response. |

## Limitations

- Protocol support is a small subset of ACP: only `initialize`, `session/new`, `session/prompt`, `session/cancel`, and `shutdown`. No `session/load`, `session/list`, permission requests, or client capability negotiation.
- `capabilities` is always `{}`, so clients cannot discover features.
- Requests without an `id` are handled with non-null assertions (`req.id!`); a notification-shaped request can emit a response with `id: undefined`.
- `shutdown` exits without replying, so a client waiting for a response sees EOF.
- No concurrency control per session; a second prompt while one runs is passed straight to the agent.
- No session persistence, history export, or token accounting beyond what the agent events carry.
- The stdio client is trusted. Permission decisions are application checks and do not sandbox extensions or authenticate clients.
- MCP servers are connected per `session/new` and never shut down; the shared registry rejects a second `connectServer` for the same name, which surfaces as a logged failure.

## Tests

- `packages/code/src/__tests__/acp.test.ts` — `AcpTestClient` buffers stdout into complete lines, matches responses by request id, rejects on timeout with captured stderr, and always kills the child in `afterEach`. No retry wrapper.
- Architecture assertions are static imports: the ACP adapter, tool system, and builtin agent catalog resolve before any process starts.
- Process tests cover `initialize` (`0.1.0`, `Spectra Code`, version, `{}` capabilities), `-32601` for unknown methods, malformed JSON ignored, `session/new` session ids (including client-supplied), and `session/cancel` returning `cancelled`.
- `packages/code/src/__tests__/context-entry-points.test.ts:75-86` — ACP system prompt contains project instructions but not the agent role prompt; the agent role and [saved memory](memory-tool.md) travel separately as request context. Matching sections refresh before each model call. Automatic preference capture is TUI-only.
- `workspace-policy.test.ts` exercises the adapter with a fake provider over eleven model steps and verifies all ten read results. It also tests allowed, denied and unattended approval policies. Live model behavior is unmeasured.

## Related

- [mcp-client.md](mcp-client.md), [agent-loop.md](agent-loop.md), [providers.md](providers.md), [sessions.md](sessions.md), [config.md](config.md)
