---
"@cloudflare/polystella-core": minor
---

Send what one model couldn't translate to the next model in an optional fallback chain.

- New `fallbackTranslators` option on `translateBatch`, `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale`: the models to try after `translator`, in order. Without it, nothing changes.
- The chain shares the batch's `maxRetries + 1` calls and never adds to them. Each model with another after it gets its first call and one retry; the last gets the calls left. With `maxRetries: 4` and models A, B and C, a batch that keeps failing calls A, A, B, B, then C; with `maxRetries: 0`, only A.
- Only the work still unresolved moves on: messages already accepted are never resent. Each outcome's `modelId` is the model whose reply was kept, `attempts` counts calls across models, and `usage` is summed per model, so each model is priced on its own calls.
- A model moves on at once, without its retry, when the provider confirms the model itself can't serve the request, or when one segment runs out of output tokens on its own. New `ModelUnavailableError` and `isModelUnavailableError` say so. The Workers AI HTTP and Anthropic translators set it as the `cause` of the error they already throw, from the provider's error code (Workers AI 5007, 3042, 5018, 3041, 5016, 5035, 5028, 3040; Anthropic `not_found_error`, `overloaded_error`), so the error class, message and behaviour without a chain stay the same. `PermanentProviderError` now accepts a `cause`.
- Other permanent errors, such as bad credentials, and cancellation still stop the whole call. A rate limit is retried with backoff while the batch has calls left, as before; with a chain, it moves on after that model's two calls.
- No cache key, cache storage, prompt or marker change. Astro and EmDash don't pass a fallback chain yet.
