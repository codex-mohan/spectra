---
"@mohanscodex/spectra-agent": patch
---

Add opt-in `schemaStrict` for OpenAI structured generation: normalize the Zod JSON schema to the strict subset (all properties required, `additionalProperties: false`, nullable unions, stripped unsupported keywords) and send `strict: true`. Strict mode is off by default and rejects schemas it cannot normalize losslessly.
