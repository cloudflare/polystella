---
"@cloudflare/polystella-emdash": patch
---

Before translating, PolyStella checks the source entry for custom block types that `blockFields` doesn't list, without calling the model. The editor panel asks whether to translate anyway, and a batch run with selected entries names the affected entries, with **Leave them out** to untick them. Same-page links are still reported after translating, and never ask. The new `translate-content/check` route returns `unlistedBlockTypes` and `notice` for a `translate-content` request body.
