---
"@mohanscodex/spectra-ai": patch
"@mohanscodex/spectra-code": patch
---

Rework the custom-provider manager into a responsive split/stack UI. The add/edit form now grows model rows dynamically, validates ids, URLs, and duplicates inline, masks stored keys, preserves per-model metadata on edit, and refuses to overwrite an invalid `spectra.json`. Delete and disable now unregister the provider immediately through a new `unregisterProvider` registry export.
