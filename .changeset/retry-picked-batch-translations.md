---
"@cloudflare/polystella-emdash": patch
---

Retry specific translations from a batch job or browser run: pick failed or written rows (or use a row's Retry button) and retry only those, with optional run settings. `batch/retry` accepts a `rows` list for this. The Entries tab of a server job now shows each entry's slug. A failed redo on a server job is now redone again when retried, instead of being skipped or updated without the edit check. Starting a batch clears the selected entries.
