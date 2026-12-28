---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

A sentence that the model returns in the source language no longer counts as translated.

**Upgrade note (breaking):** such a sentence is sent back with what was wrong while its batch has calls left within `maxRetries`. If it still comes back unchanged, it fails that file's translation (`polystella translate` exits with code 2, nothing of the page is stored and the next build tries again), fails the EmDash entry's translation, or leaves the catalog key empty (`translate-ui` exits with code 2).

**If the sentence is right as it is,** such as a slogan, put its words on the glossary's do-not-translate list, without the closing punctuation. A preferred translation equal to the source works too.

- Checked are texts that end like a sentence and have at least three ordinary lowercase words, once code, links, placeholders and do-not-translate terms are left out. Headings, labels and names are not.
- Never checked are varieties of one language, such as `en-US` to `en-GB`, and close languages: Danish and Norwegian; Czech and Slovak; Bosnian, Croatian and Serbian; Indonesian and Malay.
- Failed outcomes carry the new code `UNTRANSLATED`. Without `partialResults`, `translateSegments` throws an `InlineMarkupError` named `UntranslatedError` that quotes the sentence.
- EmDash's Catalog tab now says why each generated key was not filled in, instead of calling every failure a placeholder problem.
- Cache keys and first prompts don't change, and pages already in the cache aren't checked again.
