---
"@mohanscodex/spectra-code": patch
---

Make the command palette query visible while typing. The header was one row tall with top padding, which clipped the query; it now uses a focused input with a visible cursor, selection, and live filtering. The list keeps a constant height. Mouse-wheel notches move the active row and recenter the window, the same way arrow keys do; command palette, slash/file/argument autocomplete, and the ask menu all use that behavior.
