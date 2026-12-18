---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
---

JSON documents can now be translated field by field, with two additions to the key-path syntax that every structured adapter shares.

- `**` as the last segment selects every string value at every depth, through objects and arrays: `"**"` for the whole document, `"sections.**"` for one branch. Keys, numbers, booleans and null are never sent, and fields under `__proto__`, `prototype` or `constructor` are skipped. On a document that is one string, `**` selects it under the root path `.` (JSON and YAML).
- A quoted key, `["shipping.note"]`, selects a key that contains a dot; unquoted, `shipping.note` still reads `note` inside `shipping`. The quote is a JSON string, so it can hold any key except the reserved names `__proto__`, `prototype` and `constructor`.
- `*` and `[*]` keep their one-level meaning and produce the same concrete paths as before, so cache keys don't change. Before this release `**` was read as a key named `**`, and `.` was an invalid path. **Breaking:** a rule that reached a key literally named `**` through `*`, such as `*.x`, now fails with `"**" must be the last segment`; quote that key instead (`["**"].x`).
- `jsonAdapter.extractSegments` rejects a JSON document with no field selection, before any model call. Catalogs need none. The Astro integration still skips a `.json` file that no `json.keys` rule selects.
- `InlineMarkupError` now carries `translations`: every segment that passed its checks. A JSON caller can apply them and keep the failed field's source text; the failed fields are listed in `corrections` by segment id, which for JSON is the field's key path. A field that still misses a strict glossary entry after the resend is handled the same way: the error is then named `GlossaryMismatchError`, which extends `InlineMarkupError`, and `corrections` list every field still failing, of either kind. With a `validator`, resent segments it has not rechecked are left out of `translations` too. The field is temporary: a later release replaces it with per-message results on the normal result, so don't build long-term code on it.
