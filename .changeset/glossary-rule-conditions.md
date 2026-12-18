---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Glossaries can now send style rules only when a batch needs them, and entries can use an object form with per-entry flags.

- Style rules accept `when: { terms: [...] }` (whole words in any capitalisation, the same word boundaries as glossary terms) or `when: { pattern: "<regex>" }` (a JS regex tested against the batch text). Invalid patterns fail when the glossary loads. Rules without `when` are always sent, as before.
- `doNotTranslate` entries accept `{ term, ...flags }` and `preferredTranslations` values accept `{ translation, ...flags }`, with the `ignoreCase` and `inflections` flags. An object without flags is the same as the plain string.
- `GlossaryStats` adds `totalRules` and `sentRules`; the EmDash debug view shows how many style rules each batch sent, and the code-defined glossary page shows entry flags and rule conditions.
- `Glossary["doNotTranslate"]` and `Glossary["preferredTranslations"]` now allow object entries. Use `doNotTranslateTerm` and `preferredTranslationTexts` to read their text, and `entryFlag(entry, "ignoreCase")` to read a flag (`GLOSSARY_ENTRY_FLAGS` lists them).
- Glossaries that use none of these fields keep their exact hash.
