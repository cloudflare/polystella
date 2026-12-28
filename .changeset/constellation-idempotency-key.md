---
---

A translation request to Constellation sent again with the same `Idempotency-Key` gets the first answer without paying again. All stored answers together have at most 100 MB, or `translationLimits.replayBytes`. `waitUntil` moves from `modelPrices` to `createConstellation`. Constellation is private, so no package release.
