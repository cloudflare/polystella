---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Glossary terms can now match their plurals, so "data centers" picks up the `data center` preferred translation.

- On an English source locale, `preferredTranslations` also match the term's plural: `s` or `es` added, or a final `y` swapped for `ies`, on terms ending in a letter. `doNotTranslate` terms stay exact. This changes which terms a batch's prompt carries for English sources; existing cache entries stay valid.
- Both object forms accept `plurals: true | false` to override the default per entry (on for preferred translations, off for `doNotTranslate`), for example `{ term: "Tunnel", plurals: true }` or `Pro: { translation: "Pro", plurals: false }`. A value equal to its list's default keeps the glossary hash.
- `glossary.pluralRules` (Astro and the catalog CLI) and `glossaryPluralRules` (EmDash) set plural rules by source language as `[ending, replacement]` pairs, for example `{ es: [["", "s"], ["", "es"], ["z", "ces"]] }`. A language listed replaces its built-in rule; `en: []` turns English plurals off. Other languages match exactly.
- The prompt now tells the model to inflect preferred renderings to fit the sentence.
- `matchInflections` / `glossaryMatchInflections` are unchanged and now documented as loose matching for inflected non-English sources.
- Core exports `DEFAULT_GLOSSARY_PLURAL_RULES`, `GLOSSARY_ENTRY_FLAG_DEFAULTS`, `GlossaryPluralRules` and `glossaryPluralRulesProblem`; `entryFlag` takes an optional fallback, and `GlossaryMatchOptions` gains `sourceLocale` and `pluralRules`, and `TranslateBatchOptions` gains `pluralRules`.
