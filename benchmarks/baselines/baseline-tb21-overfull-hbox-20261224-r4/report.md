# SMOKE BASELINE (NOT RANKING ELIGIBLE)

Run: `baseline-tb21-overfull-hbox-20261224-r4`
Generated: `2026-12-24T14:46:45.835Z`

> Smoke set. These numbers validate the harness and must not be used for ranking claims.

## Summary

| Metric | Value | Notes |
| --- | --- | --- |
| Pass@1 | 33.3% | 1/3 valid attempts; 95% Wilson CI 6.1% to 79.2% |
| Pass@3 / three-attempt reliability | 100.0% | 1/1 tasks; 95% Wilson CI 20.7% to 100.0% |
| Cost per solve | $0.0000 | Total cost $0.0000 |
| Tokens | 1171151 | Across valid attempts |
| Tool calls / turns | 72 / 57 | Across valid attempts |

## Coverage

- Selected tasks: `terminal-bench/overfull-hbox`
- Observed tasks: 1
- Expected / observed attempts: 3 / 3 (3 valid, 0 excluded)
- Complete tasks: 1; incomplete: 0
- Sample size for Pass@3: 1 task(s) with three valid attempts

## Failure Classes

| Class | Count |
| --- | ---: |
| `none` | 1 |
| `task_failure` | 0 |
| `verifier_failure` | 0 |
| `timeout` | 2 |
| `budget_exhausted` | 0 |
| `policy_denied` | 0 |
| `agent_error` | 0 |
| `infrastructure_error` | 0 |
| `cancelled` | 0 |

## Exclusions

No trials were excluded.

## Provenance

- Repository commit: `97783c74c6c7a6da970767552ffadabdd943767f` (dirty working tree)
- Source digest: `aa69d2094a5848d0ccabcba6ce6662f2b92a491648173ee004b0f84dce5586c0`
- Spectra: `0.6.2`; build command `bun run --cwd benchmarks build:linux`; binary `benchmarks/harbor/bin/spectra-linux-x64`; SHA-256 `68afadadf6188206ff4d7e255bd72a585d793448625b0154876f7495eb01afc7`
- Branchcut binary: `benchmarks/harbor/bin/branchcut-linux-x64`; SHA-256 `37df236b18eec72c9967e1d74ae618a7681698c83683a1585a0102297cc2e8ab`
- Harness: Harbor `0.30.0` (`harbor==0.30.0`)
- Dataset: `terminal-bench/terminal-bench-2-1@sha256:1543354db618c694f7a02c4bcfa21040f5adac7ef7af9a660a846e66ffc5b7ba`
- Model: `opencode-go/deepseek-v4.1-flash`, effort `none`
- Budgets: turns 30, time 300000 ms, cost n/a
- Conditions: spectra-code-builtins; tools read, write, edit, glob, grep, bash, web_fetch, web_search, lsp, memory, task, job, todo; network public; verifier shared; unattended true
- Command: `C:\Users\wwwmo\.bun\bin\bun.exe C:\Users\wwwmo\Development\Major-Projects\spectra\benchmarks\run.ts --dataset terminal-bench/terminal-bench-2-1@sha256:1543354db618c694f7a02c4bcfa21040f5adac7ef7af9a660a846e66ffc5b7ba --task terminal-bench/overfull-hbox --trials 3 --model opencode-go/deepseek-v4.1-flash --effort none --max-turns 30 --max-time-ms 300000 --network-mode public --verifier-mode shared --harbor benchmarks/.cache/harbor-venv/Scripts/harbor.exe --harbor-config C:\Users\wwwmo\AppData\Local\Temp\spectra-harbor-uv-mirror.json --run-id baseline-tb21-overfull-hbox-20261224-r4 --output benchmarks/results`
- Command: `benchmarks/.cache/harbor-venv/Scripts/harbor.exe run --dataset terminal-bench/terminal-bench-2-1@sha256:1543354db618c694f7a02c4bcfa21040f5adac7ef7af9a660a846e66ffc5b7ba --config C:\Users\wwwmo\AppData\Local\Temp\spectra-harbor-uv-mirror.json --include-task-name terminal-bench/overfull-hbox --agent spectra_agent:SpectraAgent --model opencode-go/deepseek-v4.1-flash --effort none --n-samples 3 --jobs-dir C:\Users\wwwmo\Development\Major-Projects\spectra\benchmarks\results\baseline-tb21-overfull-hbox-20261224-r4\harbor --job-name baseline-tb21-overfull-hbox-20261224-r4 --n-concurrent 1 --yes --ak max_turns=30 --ak max_time_ms=300000 --ak agent=build --ak approval_mode=yolo --ak binary_path=C:\Users\wwwmo\Development\Major-Projects\spectra\benchmarks\harbor\bin\spectra-linux-x64 --ak branchcut_binary=C:\Users\wwwmo\Development\Major-Projects\spectra\benchmarks\harbor\bin\branchcut-linux-x64 --ak auth_file=C:\Users\wwwmo\.spectra\auth.json`
- Note: SMOKE SET: results are not ranking eligible.
- Note: Small sample: confidence intervals are wide and unstable.

## Raw Evidence

- `terminal-bench_overfull-hbox__attempt-01`: `2c07365e804f14bb58dbe300b89e4d26ed2fb98b94220b0e5c291742d1e5b912`
- `terminal-bench_overfull-hbox__attempt-02`: `5e06ba5b98d600c9214fd8f9d06445e6b0bfc851a68c7c506715d68c78272831`
- `terminal-bench_overfull-hbox__attempt-03`: `b74c8e511a446fb36a999adf002fec36d6a288c406decd39088cbe093071b211`
