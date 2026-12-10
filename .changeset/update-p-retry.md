---
"@cloudflare/polystella-core": patch
"@cloudflare/polystella-astro": patch
---

Update `p-retry` to 9. Once a translation's `AbortSignal` is aborted, the batch now fails with the abort reason without reporting one more retry, so cancelled runs no longer log a retry that never happens. Retry counts, backoff, and permanent-error handling are unchanged.
