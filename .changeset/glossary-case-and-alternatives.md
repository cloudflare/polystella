---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Glossary terms now match their exact capitalisation, and a preferred translation can list several approved wordings.

- Matching is case-sensitive by default: `Edge` no longer matches "edge", and `API` no longer matches "api". Add `ignoreCase: true` to an entry to match any capitalisation, for example `{ term: "Workers", ignoreCase: true }`. This changes which entries a batch's prompt carries; check glossaries whose terms are written in a different case from the source text.
- The prompt asks the model to use each preferred rendering exactly as written and to keep each do-not-translate term exactly as written in the source text, including capitalisation. Renderings without flags are not inflected; add `inflections: true` to let the model inflect one (plural, grammatical case, gender), and `ignoreCase: true` to let it adapt the capitalisation to the sentence.
- A preferred translation's `translation` can be a non-empty list of equally approved wordings, for example `Enabled: { translation: [ativado, ativada] }`; the model picks the one that fits. A single string still works, an empty list is rejected, repeats are dropped and a list of one is the same as the string.
- Cache: glossaries made only of plain strings keep their hash, so cached translations stay valid and pick up the new matching when their source or glossary changes. Entries with a flag or a list of wordings hash differently from the plain string; the hash ignores key order and drops flags set to their default.
