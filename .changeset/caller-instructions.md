---
"@cloudflare/polystella-core": minor
---

Callers can now say how they want one call translated, and tell a catalog call what its messages are about.

- New `callerInstructions` option on `translateSegments`, `translateBatch`, `translateCatalogEntries`, `translateUiStringsForLocale`, `buildBatchPrompt` and `buildPrompt`: free text such as "Address the reader informally". Every request of the call carries it, including split batches, retries, corrective resends and fallback models.
- The prompt states the order: caller instructions win over the project context, style rules and notes. They never win over the output format, markup, placeholder and plural rules, corrections, preferred translations or do-not-translate terms. They are sent as one quoted line, so their text can't pose as another part of the prompt, and the checks on each translation ignore them.
- `translateCatalogEntries` and `translateUiStringsForLocale` take `documentContext`, with the meaning it has in `translateSegments`: it also decides which glossary entries and conditional style rules apply. Caller instructions never do.
- Both texts count toward `maxPromptTokens`, and `PromptTooLargeError` names each one that was set. Blank text is the same as not set.
- Prompts without these texts are byte-for-byte unchanged, and so are cache keys. Neither text is in a cache key, so callers that store results should add both to their own.
