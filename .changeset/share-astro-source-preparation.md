---
"@cloudflare/polystella-astro": patch
---

Cancelling a translation run now also interrupts source preparation, including `LOG_LEVEL=debug` dry runs, and the run rejects with the caller's abort reason (for example the CLI's "cancelled by SIGINT") instead of Node's generic `AbortError`. The debug dry run and the live pass now share one source-preparation and cache-key step. Cache keys, staged bytes and default dry-run output are unchanged.
