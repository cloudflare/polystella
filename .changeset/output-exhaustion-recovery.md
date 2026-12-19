---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": patch
"@cloudflare/polystella-emdash": patch
---

Recover when a model runs out of output tokens. Instead of resending the same request and failing again, PolyStella now sends smaller requests.

- Core exports `OutputExhaustedError` and `isOutputExhaustedError`. The Workers AI (HTTP and binding) and Anthropic translators throw it when the provider's own stop field says the reply hit the output token limit (`finish_reason: "length"`, `stop_reason: "max_tokens"`), after reporting usage. The message is unchanged.
- `translateBatch` never resends a cut-off request. It sends each half of the batch instead, in order, and halves again if needed. A batch may make `maxRetries + 1` provider calls in total: the first call, retries and these smaller requests share that budget, and it never restarts for a half. With the default `maxRetries: 2` in Astro and the catalog CLI, four segments that run out together can succeed as two requests of two.
- One segment that runs out on its own stops at once with "model ran out of output tokens on segment … alone", and `error.segmentId` names it; catalog fill names the catalog key. A spent budget stops with the original error.
- Catalog fill (the `translate-ui` CLI and the EmDash catalog page) counts its corrective retries and its smaller requests on the same per-batch budget. Each smaller request carries only its own corrections, and a retry after a failed smaller request resends only the messages still missing.
- `onRetry` also fires before smaller requests are sent, and attempt numbers count every call of the batch. `batchCount` still counts planned batches, not the extra requests.
- EmDash recognises output exhaustion by its error type rather than its message, for the `truncated` provider-call event and the message shown to editors. EmDash content translation allows two calls per batch (`maxRetries: 1`), and splitting needs a call for each half, so it still stops after the first cut-off reply.
- No cache key or prompt change.
