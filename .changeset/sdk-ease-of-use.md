---
"@mohanscodex/spectra-ai": patch
"@mohanscodex/spectra-agent": patch
---

Resolve canonical `openai` through the provider registry, read API keys from the environment for every registered provider, add `resolveModel()` (model strings plus catalog `contextWindow`/capability metadata), add `agent.generate()`/`agent.streamText()` with per-run `maxTurns`/`contextMessages` and schema-validated structured output, validate tool `outputSchema` with strict/warn modes, and let tools return plain strings or objects.
