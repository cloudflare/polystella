---
"@cloudflare/polystella-core": minor
---

Add host-supplied translation validators. `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale` take an optional `validator` (`TranslationValidator`): your own check, such as a banned-word list or a length limit for buttons. It runs after PolyStella's own checks pass, on a whole response at a time rather than per segment, and returns `TranslationFinding`s tied to a segment id or catalog key. Advisory findings keep the text and come back in the result's new `findings` field. Blocking findings fail that segment: it is resent once with the finding as the correction, and a segment still blocked fails the call (segments) or is left untranslated and listed in `tokenFailures` (catalogs). Without a validator nothing changes. Cached translations are not checked again, because validators are not part of the cache key.
