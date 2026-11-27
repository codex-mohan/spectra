---
"@mohanscodex/spectra-ai": patch
"@mohanscodex/spectra-agent": patch
"@mohanscodex/spectra-app": patch
---

Reliable structured generation: OpenAI-family models use native JSON-schema response formats, invalid output gets one repair retry (`schemaRetries`), and per-run `streamOptions` are supported. Tool `outputSchema` now types `details`, validates explicit `ToolResult.details`, and `toModelOutput` maps rich results to compact model payloads with typed args. `spectra-app` accepts model strings and engine defaults, returns generate-shaped results (`text`, `usage`, `toolCalls`, `toolResults`, `stopReason`, validated `object`), adds `streamText()`, accepts options without a session id, and loads `better-sqlite3` lazily so the package root never requires the optional native driver.
