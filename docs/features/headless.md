# Headless coding runtime

Run one coding task without a terminal. For a machine-readable result, pipe the task to `spectra run --jsonl`.

## Source

`packages/code/src/cli.ts` parses options. `runtime/headless.ts` owns execution and output. The TUI, ACP and CLI use `runtime/assembly.ts`, `tools/index.ts` and `runtime/session.ts` for model selection, workspace tools, request preparation and agent construction.

## Registration / gating

The `run` subcommand loads the selected workspace's configuration and agent catalog. Configure provider credentials before launching it. Use a trusted workspace because extensions and MCP servers can execute code.

## Inputs

```sh
spectra run "Review the tests" --workspace . --agent plan --max-turns 5
echo "Summarize the source tree" | spectra run --model openai/gpt-4o-mini --jsonl
```

A positional prompt takes precedence over stdin. `--reasoning-effort` overrides the role setting. `--max-time` takes seconds, `--max-turns` takes a positive integer and `--max-cost` takes USD. `--resume` takes a saved session ID.

## Outputs

Plain mode prints assistant text. Diagnostics go to stderr. Each JSONL event has version 1, type `event` and the SDK event in `event`. A final record has type `terminal`, a status and, when available, the session ID, text, turn count or error.

| Status | Exit | Meaning |
| --- | --- | --- |
| completed | 0 | The agent finished |
| denied | 1 | A tool reported a policy denial |
| error | 1 | Setup, resume or provider failure |
| budget_exhausted | 1 | Turn or cost cap reached, or spending cannot be verified |
| interrupted | 130 | Deadline, SIGINT or cancellation |

Invalid input or limits detected by the runner exit with 2. Command-line syntax errors can be rejected by yargs before execution.

## Flow

An exact cost match can complete the final response. A pending tool call or resumed run at the cap stops before additional work. An overshoot always reports budget exhaustion.


1. Resolve the workspace, agent and provider. Check resume compatibility before dispatch.
2. Build permission-wrapped tools, role instructions, memory recall and model-aware compaction. The role supplies the default turn cap.
3. Save completed messages and check usage before further tool or model work. A recoverable tool failure goes back to the model.
4. Release the session store, connections opened by this run, listeners and timeout.

## State / persistence

Resume restores the stored transcript once. The workspace, role, model and provider must match. A missing ID fails without creating a replacement. Previous priced assistant turns count toward the cost cap. The time and turn caps apply to this invocation.

## Security

Unattended approvals fail closed. The TUI can ask questions and review skill proposals. Headless and ACP omit those interactive tools. ACP keeps sessions in memory. The CLI writes local sessions and the TUI also tracks context usage. Keep JSONL logs private because they contain messages and tool results.

## Errors

The runner distinguishes structured tool denials from execution failures. Missing usage or unknown model prices prevent a cost-limited run from continuing.

## Limitations

Costs are checked after responses. An in-flight request can exceed the cap. The ledger covers the main transcript and cannot account for separate provider requests by extensions. Deadlines rely on cooperative cancellation. Workspace policy does not isolate native processes.

## Tests

`headless-cli.integration.test.ts` runs Bun against a loopback streaming provider with a temporary home and workspace. It covers input, JSONL, twelve turns, recovery, denial, limits, interruption, malformed streams and persisted history. On Windows the fixture emits SIGINT inside the child to exercise the registered handler. `headless-runtime.test.ts` checks injected cancellation. `workspace-policy.test.ts` compares outbound model requests and write decisions across the TUI session factory, ACP and headless execution.

## Related

[Permissions](permissions.md), [sessions](sessions.md), [ACP](acp-server.md), [compaction](context-compaction.md), [memory](memory-tool.md).
