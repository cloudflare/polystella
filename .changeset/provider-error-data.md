---
"@cloudflare/polystella-core": minor
---

Provider errors now say, as data, why the provider didn't answer and how long to wait, so a host never has to read the message.

- New `providerErrorInfo(error)`, with the types `ProviderErrorInfo` and `ProviderErrorKind`: `kind` (`busy` for a rate limit or no capacity, `down` for an outage, a timeout or a lost connection, `refused` when the same request will fail again), the HTTP `status`, the provider's own `code` and `retryAfterMs` from `Retry-After`, sent as seconds or as a date. It works for Workers AI over HTTP and through the binding, and for Anthropic, on whatever `translateBatch`, `translateSegments` or a translator throws.
- With `partialResults`, a failed `TranslationOutcome` has the same data as `providerError`.
- Workers AI codes 3021 (requests per minute), 3036 (free daily allowance used up) and 3040 (no capacity) are `busy` on both paths, and so is Anthropic's 529.
- The data never holds the key, the request or the provider's text. A custom translator can set `providerError` on the errors it throws.
- `ProviderTimeoutError` is exported from the package root too.
- Error classes, messages, retries, the permanent statuses, prompts and cache keys are unchanged.
