---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Glossary entries can now match their other forms, so "data centers" picks up a `data center` preferred translation tagged `inflections: true`.

- Both object forms accept `inflections: true`, for example `{ term: "Tunnel", inflections: true }` or `policy: { translation: "politique", inflections: true }`. It is off by default for both lists, so entries match only as written unless tagged. `inflections: false` is the same as leaving it out and keeps the glossary hash.
- English has built-in suffix rules: `s` or `es` added, or a final `y` swapped for `ies`, on terms ending in a letter.
- `glossary.inflectionRules` (Astro and the catalog CLI) and `glossaryInflectionRules` (EmDash) set rules by source language. `suffixes` are `[ending, replacement]` pairs applied to the term's end; `words` are groups of forms of one word, matched as whole words at the term's last word, so `[["man", "men"]]` never turns `human` into "humen". For example `{ es: { suffixes: [["", "s"], ["z", "ces"]] }, en: { words: [["child", "children"]] }, pl: { words: [["nowy", "nowa", "nowe"]] } }`. Each array a language sets replaces its built-in one; `en: { suffixes: [] }` turns the English suffixes off. Other languages match exactly.
- The prompt tells the model to inflect the rendering of preferred translations tagged `inflections: true` to fit the sentence.
- `matchInflections` / `glossaryMatchInflections` are unchanged: they let any letters follow every term, whatever its `inflections` flag, and are documented as loose matching for inflected non-English sources.
- Core exports `DEFAULT_GLOSSARY_INFLECTION_RULES`, `GlossaryInflectionRules` and `glossaryInflectionRulesProblem`; `GlossaryMatchOptions` gains `sourceLocale` and `inflectionRules`, and `TranslateBatchOptions` gains `inflectionRules`.
