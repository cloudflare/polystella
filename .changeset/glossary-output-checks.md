---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Translations are now checked for the glossary's preferred translations and do-not-translate terms. This ships in the same release as the `ignoreCase` and `inflections` flags.

- Each segment's translation must contain one of the approved wordings for every preferred translation its source uses (with `inflections: true`, a form from the target language's inflection rules also counts), and every do-not-translate term in the spelling the source used.
- A new `warnOnly` entry flag decides what happens on a miss. `false` sends the segment back to the model once, together with any markup corrections, and fails that file's translation like any other translation error (or leaves the catalog key unfilled) if it still misses. `true` keeps the translation and logs a warning. It defaults to the entry's `inflections`, so plain entries are sent back and inflected ones warn. A miss also only warns when the target language has no inflection rules for an inflected entry, or when the term was found only through `matchInflections`.
- Japanese, Chinese, Thai, Khmer, Lao, Burmese, Arabic and Hebrew translations are searched as plain text, Korean ones need the term to start a word, and other languages need a whole word.
- Warnings reach the Astro build log, the `translate-ui` output and the EmDash server log and debug trace. `translateSegments` results gain an optional `warnings` map by segment id, and `translateCatalogEntries` and `translateUiStringsForLocale` results gain one by key.
- Checks run only when the model translates; pages already in the cache aren't rechecked. A glossary that doesn't set `warnOnly`, or sets it to its default, keeps its hash. With existing glossaries, a file whose translation drops a plain preferred translation or do-not-translate term twice is now counted as failed (`polystella translate` exits with code 2): add `warnOnly: true` to an entry to only warn for it.
