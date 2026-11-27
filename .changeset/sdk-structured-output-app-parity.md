---
"@mohanscodex/spectra-ai": patch
"@mohanscodex/spectra-agent": patch
"@mohanscodex/spectra-app": patch
---

Reliable structured generation: OpenAI-family models use native JSON-schema response formats, invalid output gets one repair retry (`schemaRetries`), and per-run `streamOptions` are supported. Tool `outputSchema` now types `details`, and `toModelOutput` maps rich results to compact model payloads. `spectra-app` accepts model strings and engine defaults, returns generate-shaped results (`text`, `usage`, `toolCalls`, `toolResults`, `stopReason`, validated `object`), and adds `streamText()`.
