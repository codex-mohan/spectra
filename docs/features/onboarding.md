# Onboarding

> First-run setup that connects a provider, picks a model, records approval defaults, and chooses terminal symbols; re-runnable from `/onboarding` or `spectra onboarding`.

## Source

- Entry: `packages/code/src/services/onboarding.ts` — version gate, usable-setup detection, environment provider detection, config writes.
- UI: `packages/code/src/tui/ui/onboarding-dialog.tsx` — welcome, approvals, symbols, and done dialogs.
- Provider flow: `packages/code/src/tui/ui/provider-connect-flow.tsx` — shared provider/model state machine with Setup n/5 titles and one-step Escape; `provider-connect-state.ts` owns the back/step rules; `provider-dialog.tsx` is the standalone wrapper.
- Wiring: `packages/code/src/tui/app.tsx` — step flow, provider/model reuse, completion; `packages/code/src/tui/index.tsx` — launch gate and glyph initialization; `packages/code/src/cli.ts` — `onboarding` command and `--no-onboarding`.
- Collaborators: `model-switcher.tsx`, `nerd-font.ts` (glyph preference), `config.ts` (global config shape).

## Registration / gating

- Auto-runs only when: interactive TTY, no `SPECTRA_SKIP_ONBOARDING`, `onboarding.version` missing/stale, and no usable model, credential, or provider environment key.
- Existing setup with no stored version is stamped silently once.
- Forced by `/onboarding`, `/setup`, or `spectra onboarding`; disabled by `--no-onboarding`.
- Non-TTY never opens the wizard; the CLI command prints an error and exits.
- Permission profile: none; the wizard only writes config and reuses existing auth flows.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `forceOnboarding` | `boolean` | no | Launch option that bypasses the version gate. |
| `onboarding` | `boolean` | no | `false` disables automatic setup. |
| Provider selection | UI | step 2 | Existing provider connect flow: API key, OAuth, custom provider, model selection. |
| Approvals | `always-ask \| write \| yolo` | step 4 | Persisted to `tools.approvalMode`. |
| Symbols | `unicode \| nerd` | step 5 | Persisted to `ui.glyphs`. |

## Outputs

- Config: `onboarding.version`, `onboarding.completedAt`, `tools.approvalMode`, `ui.glyphs` in the global `spectra.json`.
- State: selected model/provider are saved through `saveModelConfig`; credentials remain in `auth.json`.
- UI: on completion the home screen refreshes with the selected model.

## Flow

1. Launch resolves the gate; fresh installs open the welcome step with Unicode symbols.
2. Welcome offers an environment provider, keep-current, connect-provider, or skip.
3. Steps 2 and 3 use the shared provider connect flow with Setup 2/5 and Setup 3/5 titles; Escape walks back one step and returns to Welcome from the provider list. Selecting a model advances to approvals.
4. Approvals writes `tools.approvalMode`.
5. Symbols writes `ui.glyphs`, applies it to the running UI, and advances.
6. Done stamps `onboarding.version` and returns home.
7. Esc on Welcome/Skip stamps completion; Esc inside a step returns to Welcome.

## State / persistence

- Global config only; project config is not modified.
- `onboarding.completedAt` is informational; the version gates future steps.
- Glyph precedence: `SPECTRA_NERD_FONT` / `NO_NERD_FONT` environment overrides > `ui.glyphs` > legacy Nerd default.

## Security

- API keys are entered only through the existing provider flow and stored in `auth.json` with 0600 permissions.
- Environment keys are detected but never copied into config.
- YOLO approvals are presented with an explicit warning and safe default focus.
- No network validation is required to finish; provider errors remain in the existing auth UI.

## Errors

| Condition | Behavior |
| --- | --- |
| Non-TTY `spectra onboarding` | Prints an error and exits 1. |
| Config write failure | Setup cannot complete; the error surfaces from the service. |
| Provider auth failure | Existing provider dialog handles retry/cancel; Back returns to Welcome. |
| No usable setup after skip | App remains browsable; `/onboarding` can be re-run. |

## Limitations

- Provider and model remain separate screens owned by the shared flow; they are not a single scrolling form.
- Theme/glyph beyond Unicode/Nerd, MCP, web search, and skills setup are not part of onboarding.
- Nerd Font coverage cannot be detected programmatically; the symbols step relies on the user's preview.

## Tests

- `packages/code/src/__tests__/onboarding.test.ts` — gate matrix, migration stamping, config persistence, environment detection.
- `packages/code/src/__tests__/onboarding-dialogs.test.tsx` — welcome/approvals/symbols/done selection and Escape/back semantics, plus provider-flow step numbering and back rules.
- `packages/code/src/__tests__/nerd-font.test.ts` — glyph precedence and environment overrides.
