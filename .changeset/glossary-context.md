---
"@cloudflare/polystella-core": minor
---

`translateSegments` can translate one batch of a longer document with the same prompt as in one call for the whole document.

- New option `glossaryContext`: the whole sections that `segments` belong to. Each segment's glossary is chosen from its whole section, so a part of a long section keeps the entries and style rules that only another part of it uses.
- With checkpoints, going on needs the same sections. One made with others is refused with `CheckpointError`.
- Without the option nothing changes, and checkpoints saved before still work.
