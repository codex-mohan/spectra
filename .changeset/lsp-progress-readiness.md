---
"@mohanscodex/spectra-code": minor
---

Gate LSP diagnostics, workspace symbols, references, rename and code actions on the server's own `$/progress` state instead of a fixed cold-start sleep. Indexing tokens block until `end`; timeouts report degraded; non-indexing watch tokens are visible but non-blocking; `lsp status` shows the active progress.
