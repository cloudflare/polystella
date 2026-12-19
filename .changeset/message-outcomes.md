---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": patch
"@cloudflare/polystella-emdash": patch
---

Retry only the messages that failed, and report what happened to each one.

- When some segments of a reply fail a check (placeholders, inline markup, a strict glossary entry, a blocking validator finding), PolyStella keeps the ones that passed and resends only the failed ones, each with what was wrong and only its own glossary guidance (a resent paragraph keeps its group's). Before, `translateSegments` resent failed segments once, whatever `maxRetries` said.
- **Behaviour change:** these corrective resends now count toward the batch's `maxRetries + 1` provider calls, together with retries and the smaller requests sent after output exhaustion, and the count never restarts. So Core's default `maxRetries: 0` no longer gets a free corrective resend: a failed check fails at once. Astro's default `maxRetries: 2` now means at most 3 calls per batch, with up to 2 rounds of corrections (an `.mdx` page whose MDX placeholders don't come back is still translated again as a whole, as before). Pass `maxRetries: 1` to keep the old single resend.
- A reply that can't be parsed (a missing marker, a body that isn't JSON, a stream that ended early) is thrown away whole and retried while the batch has calls left. PolyStella never guesses where one segment's text ends.
- `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale` return `outcomes`: one `TranslationOutcome` per segment or catalog key, either `translated` (the text and the model whose reply was kept) or `failed` (the problems still unresolved). Both carry `attempts`, glossary `warnings` and validator `findings`. The results also return `usage`: token usage per model, summed over every call. A provider error shows only the first line of its message, so response bodies stay out. Core exports the `TranslationOutcome` type.
- New `partialResults` option, off by default. Without it, failures still throw as before. With it, `translateSegments` returns the segments that passed, JSON fields included, and reports the rest as failed outcomes; and a batch whose provider call still fails after its retries fails only its own segments or messages instead of losing the other batches. Cancellation, `PermanentProviderError`, `PromptTooLargeError` and a validator that throws still throw.
- `outcomes` replace the `warnings` and `findings` fields on these results and `InlineMarkupError.translations`, all added earlier in this release: read a kept translation's `warnings` and `findings` on its outcome, and use `partialResults` to keep the segments that passed.
- The `translate-ui` CLI is unchanged: it writes the messages it filled and exits with code 2 when some failed.
- EmDash content translation and the translation sandbox pass `maxRetries: 1`, so they keep one retry or corrective resend per batch. A reply that can't be parsed is now retried once there too, instead of failing at once.
- No cache key, cache storage, prompt or marker change.
