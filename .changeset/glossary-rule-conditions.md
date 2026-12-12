---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Glossaries can now send style rules only when a batch needs them, and match terms by exact case.

- Style rules accept `when: { terms: [...] }` (case-insensitive whole words, the same matcher as glossary terms) or `when: { pattern: "<regex>" }` (a JS regex tested against the batch text). Invalid patterns fail when the glossary loads. Rules without `when` are always sent, as before.
- `doNotTranslate` entries accept `{ term, matchCase: true }` and `preferredTranslations` values accept `{ translation, matchCase: true }` to match only the exact capitalisation. `matchCase` is optional; an object without it, or with `matchCase: false`, is the same as the plain string.
- `GlossaryStats` adds `totalRules` and `sentRules`; the EmDash debug view shows how many style rules each batch sent, and the code-defined glossary page shows match-case entries and rule conditions.
- `Glossary["doNotTranslate"]` and `Glossary["preferredTranslations"]` now allow object entries. Use `doNotTranslateTerm` and `preferredTranslationText` to read their text, and `entryFlag(entry, "matchCase")` to read a flag.
- Glossaries that use none of these fields keep their exact hash, so existing translation caches stay valid.
