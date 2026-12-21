---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Translations are now checked for the glossary's preferred translations and do-not-translate terms. This ships in the same release as the `ignoreCase` and `inflections` flags.

**Upgrade note (breaking):** after upgrading, a plain preferred translation or do-not-translate term that the translation still misses after its resends fails that file's translation (`polystella translate` exits with code 2), fails the EmDash entry's translation, or leaves the catalog key empty (`translate-ui` exits with code 2). There are two fixes per entry:

- `inflections: true`: a miss only warns by default, and word forms of a preferred translation count when the target language has inflection rules.
- `warnOnly: true`: a miss only warns, and the entry still matches only as written.

Languages that change a word's ending need this most. In German, a plain `edge: Rand` rejects "am Ende des Randes", because "Randes" isn't "Rand". Use `edge: { translation: Rand, inflections: true }`, and add `inflectionRules: { de: { suffixes: [["", "es"]] } }` so that "Randes" counts.

- Each segment's translation must contain one of the approved wordings for every preferred translation its source uses (with `inflections: true`, a form from the target language's inflection rules also counts), and every do-not-translate term in the exact spelling the source used. A do-not-translate term in a form from the target language's inflection rules is a miss, whatever its `inflections` flag says.
- A new `warnOnly` entry flag decides what happens on a miss. `false` sends the segment back to the model with what was wrong, together with any markup corrections, while its batch has calls left within `maxRetries`, and fails that file's translation like any other translation error (or leaves the catalog key unfilled) if it still misses. `true` keeps the translation and logs a warning. It defaults to the entry's `inflections`, so plain entries are sent back and inflected ones warn. Even with `warnOnly: false`, a miss still warns instead of being sent back when the check can't be sure: the term was found only through `matchInflections`, so the source may not use the entry, or the entry inflects and the target language has no inflection rules to read its word forms.
- Japanese, Chinese, Thai, Khmer, Lao, Burmese, Arabic and Hebrew translations are searched as plain text, Korean ones need the term to start a word, and other languages need a whole word.
- Warnings reach the Astro build log, the `translate-ui` output and the EmDash server log and debug trace. `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale` report them as `warnings` on each kept translation's outcome.
- Checks run only when the model translates; pages already in the cache aren't rechecked. A glossary that doesn't set `warnOnly`, or sets it to its default, keeps its hash.
