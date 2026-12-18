---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-emdash": minor
"@cloudflare/polystella-astro": patch
---

Stream DeepSeek and GLM replies from Workers AI and collect them, with deadlines, over HTTP and the binding. Callers still get one complete reply with its usage.

- DeepSeek (`@cf/deepseek-ai/deepseek-v*`) and GLM (`@cf/zai-org/glm-*`) requests now ask for a stream (`stream: true`, `stream_options: { include_usage: true }`) by default. Every other model gets the same single-reply request as before.
- Usage is read until `[DONE]`; when it comes in several frames, each count keeps its largest value. A reply without usage is still used.
- A stream that ends or loses its connection before the model's finish reason is never accepted; the request fails and is retried. A stream that stops at the output token limit throws `OutputExhaustedError`, so the batch is split into smaller requests.
- New Workers AI translator options: `stream` (set `false` for the single-reply request), `firstTokenTimeoutMs` (default 60 s) and `idleTimeoutMs` (default 30 s). `timeoutMs` is the total deadline, 10 minutes by default for a streamed reply. A deadline that passes before the model finishes cancels the request and throws the retriable `ProviderTimeoutError`; once the reply has finished, a deadline only ends the short wait for usage. Cancellation stops the stream at once.
- EmDash's `provider` option accepts `stream`, `firstTokenTimeoutMs` and `idleTimeoutMs`. Astro builds and the CLI use the defaults.
