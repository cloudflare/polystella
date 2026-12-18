---
"@cloudflare/polystella-core": minor
---

Glossary guidance is now chosen for each message or group, not once per request, so a rule for one label is no longer given to the label next to it.

- Each message or group (such as a Markdown heading and its paragraphs, or one catalog key) gets the entries its own text or the document context uses. A segment's `context` hint and section headings never count. When one request carries several, the prompt lists each entry once and marks the ones only some of them use with their segment ids (`[only: "save"]`, or `[except: "close"]` when most use it). Style rules without `when` and notes still apply to every message.
- A group split across several requests keeps its entries in each one.
- A style rule's `when: { pattern }` is now tested against each segment and the document context on their own, so `^` and `$` match the start and end of one segment rather than of the whole request.
- New `selectApplicableGlossary(glossary, segments, options)` returns the `ApplicableGlossary` for one message or group. It depends only on that text, the document context and the entries they use, so message order, entries that don't match and the glossary's `version` never change it.
- `buildPrompt` is unchanged: it still applies its whole glossary to every segment. The cache key is unchanged.
