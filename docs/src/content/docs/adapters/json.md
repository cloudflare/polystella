---
title: JSON adapter
description: "Translating selected fields of a JSON document: key paths, `**`, quoted keys, root values and failed fields."
aiGenerated: true
---

The JSON adapter translates the string fields you select in a JSON
document and rebuilds the document from its original values. Keys,
numbers, booleans, null and every field you didn't select stay as
they were.

A JSON document is data, not a message catalog. For UI strings, use
[catalog messages](/concepts/catalog-messages/) instead: a catalog
needs no field selection, and every string in it is a message.

## Selecting fields

In the Astro integration options (usually `polystella.config.mjs`), list
key paths per glob:

```js
json: {
  keys: {
    "data/products/*.json": ["title", "variants[*].label"],
    "data/guides/*.json": ["**"],
  },
}
```

Calling [Core directly](/core/documents/), import `jsonAdapter` from
`@cloudflare/polystella-core/adapters` and pass the same shape as `translatableKeys`:

```ts
const segments = jsonAdapter.extractSegments(parsed, source, {
  sourcePath: "record.json",
  translatableKeys: { "record.json": ["title", "sections.**"] },
});
```

A JSON document needs a selection. With no rule for its path, or only
empty rules, `extractSegments` throws before any model call. The
Astro integration skips such a file instead, as it always has.

## Path syntax

The same syntax works for the [TOML](/adapters/toml/) and [YAML](/adapters/yaml/) adapters.

- `title`, `meta.title` — a field, or a field inside an object.
- `items[0]` — one array element.
- `*` and `items[*]` — every child of an object or array, one level deep.
- `**` — every string at every depth below this point, through
  objects and arrays: `**` alone selects every string in the document,
  `sections.**` every string inside `sections`. It must be the last
  segment.
- `["shipping.note"]` — a key that contains a dot. Unquoted,
  `shipping.note` means `note` inside `shipping`. The quoted part is a
  JSON string, so `["say \"hi\""]` and `["*"]` (a key named `*`) work
  too.
- `.` — the document itself, when it is one string (JSON and YAML only;
  a TOML document is always a table).

`**` selects every string, URLs and ids included. When some strings
must stay as they are, list the fields instead. It skips fields under
keys named `__proto__`, `prototype` or `constructor`, which no key
path may name.

Fields named `text` or `_context` have no special meaning: they are
translated when selected and left alone when not. To explain what a
field means, set the segment's `context` instead.

## Segment ids

Each selected field's segment id is its key path, such as
`sections[0].heading`. Paths that come from `**` or a quoted key quote
any key that would not read back as itself: `["shipping.note"]`,
`[" padded "]`, and `["\u0040type"]` for `@type`, because the model
protocol reserves `@`. Paths from `*` and `[*]` keep their earlier
form, so existing cache entries stay valid. A quoted rule such as
`["title"]` comes back in that canonical form too, here `title`.

## When a field fails

A field fails when its inline markup or a strict
[glossary](/concepts/glossaries/) entry still comes back wrong, or a
sentence [still in the source
language](/concepts/glossaries/#when-a-text-should-stay-the-same), once
its batch has no calls left (resends count toward `maxRetries`). By default
`translateSegments` then throws `InlineMarkupError` (named
`GlossaryMismatchError` when glossary entries were missed and no markup
was lost, and `UntranslatedError` when the only problem is text still in
the source language), whose
`corrections` name every failed field by key path.

Pass `partialResults: true` to keep the fields that passed instead. Each
field's entry in `outcomes` says whether it was translated or why it
failed: `codes` for a program, `reasons` for a person (see
[Failure codes](/providers/permanent-errors/#failure-codes)). Apply `translations`, and each failed field keeps its source
text:

```ts
const { translations, outcomes } = await translateSegments({
  translator,
  segments,
  glossary,
  sourceLocale,
  targetLocale,
  maxRetries: 1,
  partialResults: true,
});
for (const [id, outcome] of outcomes ?? []) {
  // e.g. '["shipping.note"]' ["GLOSSARY_MISMATCH"] ['"edge" must be translated as "borda"']
  if (outcome.status === "failed") console.warn(id, outcome.codes, outcome.reasons);
}
const output = jsonAdapter.applyTranslations(parsed, source, translations);
```

A field a host `validator` still blocks fails too: by default the call
throws an error naming it, and with `partialResults` it is a failed
outcome with the finding's message as its reason. With `partialResults`, a batch whose
provider call still fails after its retries fails only its own fields,
and a field too large for any prompt fails alone without being sent;
cancellation and permanent provider errors still throw.

A catalog behaves differently: a message that fails its placeholder
checks is left out of the result and reported in `tokenFailures`.

## Round-trip behaviour

Output is `JSON.stringify(document, null, 2)`: values are kept, and so
is key order, except that integer-like keys such as `"2"` move first,
in numeric order, as in any JavaScript object. Indentation and the
trailing newline are not kept. A document
that is one string gets no [AI-translation marker](/concepts/ai-marker/):
there is no object to put it in.
