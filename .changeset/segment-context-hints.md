---
"@cloudflare/polystella-core": minor
---

Segments and catalog messages can now carry a short context hint, so the model can tell apart two identical labels that mean different things.

- `Segment` gains an optional `context`. The hints of a request's segments go in the system prompt as one JSON object keyed by segment id, under a `SEGMENT CONTEXT` heading. A hint stays with its segment through inline-markup masking, batching, prompt-ceiling splits and retries, and counts toward the batch budget and `maxPromptTokens`. Hints are never translated or returned, and glossary selection ignores them, so a hint alone never pulls in a preferred translation or do-not-translate term.
- `translateCatalogEntries` and `translateUiStringsForLocale` take `messageContext`: hints keyed by catalog key (the dotted key `flattenCatalog` gives a nested file), for example `{ "editor.toolbar.save": "Saves the draft document", "billing.card.save": "Stores the payment card for later" }`. Keys with no message in the call are ignored.
- Prompts without hints are byte-for-byte unchanged. Prompts are not part of the cache key, so cached pages keep their current translations until a cache-key input changes.
