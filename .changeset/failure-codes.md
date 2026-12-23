---
"@cloudflare/polystella-core": minor
---

Every failed translation outcome now says why with stable codes, and one segment that is too large no longer fails the whole call when the caller asked for partial results.

- A failed `TranslationOutcome` carries `codes` next to `reasons`: `PLACEHOLDER_MISMATCH`, `MARKUP_MISMATCH`, `INVALID_MESSAGE`, `INVALID_SOURCE_MESSAGE`, `GLOSSARY_MISMATCH`, `BLOCKED_BY_VALIDATOR`, `INCOMPLETE_REPLY`, `OUTPUT_TOO_LONG`, `SEGMENT_TOO_LARGE` or `PROVIDER_ERROR`, on the segment and catalog paths. A segment with several kinds of problem has several codes. `reasons` can quote the glossary; codes never do. Core exports the `TranslationFailureCode` type and the `TRANSLATION_FAILURE_CODES` list. Later releases can add codes.
- With `partialResults`, a segment whose prompt is over `maxPromptTokens` on its own fails alone with `SEGMENT_TOO_LARGE` and is never sent; the rest of its group is translated with the group's glossary. When only its corrective resend is too large, it keeps the codes of its last answer too. Without `partialResults`, `translateSegments` throws `PromptTooLargeError` as before.
- `translateCatalogEntries` and `translateUiStringsForLocale` take `maxPromptTokens` too: a batch over it is split, and a message over it on its own throws `PromptTooLargeError`, or with `partialResults` fails alone with `SEGMENT_TOO_LARGE`. The default of 8,000 tokens applies only with `partialResults`; with neither option there is no ceiling, as before. Retries with corrections aren't measured.
- `tokenFailures`, thrown errors, prompts and cache keys are unchanged.
