---
"@cloudflare/polystella-core": minor
---

Set temperature and timeouts on every provider. Unset, requests and deadlines stay exactly as before, and none of these settings is part of the cache key.

- `createAnthropicTranslator`, `createWorkersAIHttpTranslator` and `createWorkersAIBindingTranslator` take `temperature`. It is sent only when set.
- `createAnthropicTranslator` takes `timeoutMs` (total), `firstTokenTimeoutMs` and `idleTimeoutMs`. Setting either of the last two streams the reply, so a slow or stalled reply is caught early; translation still gets one complete reply, and a stream that ends before the stop reason is never used. Deadlines throw the retriable `ProviderTimeoutError`, and an overload the stream reports still lets a fallback chain move to the next model.
- A model that refuses a temperature (Claude 4.7 and later), or a value out of range, throws `PermanentProviderError` when the translator is built, before any request. New `modelAcceptsTemperature(modelId)` in `@cloudflare/polystella-core/providers` lets hosts refuse it earlier.
- Workers AI `params` can no longer set `temperature`; use the `temperature` option. A deadline that is set must be a positive number of milliseconds for every model, not only streamed ones, and a single-reply `timeoutMs` beyond the longest timer a runtime supports (about 24.8 days) is capped to it instead of firing at once.
