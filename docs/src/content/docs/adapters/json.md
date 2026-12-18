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

In the integration options (usually `polystella.config.mjs`), list
key paths per glob:

```js
json: {
  keys: {
    "data/products/*.json": ["title", "variants[*].label"],
    "data/guides/*.json": ["**"],
  },
}
```

Calling Core directly, pass the same shape as `translatableKeys`:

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

The same syntax works for the [TOML](/adapters/toml/) and YAML adapters.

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

If the model breaks a field's inline markup twice, or a field still
misses a strict [glossary](/concepts/glossaries/) entry after the
resend, `translateSegments` throws `InlineMarkupError` (named
`GlossaryMismatchError` when only glossary entries were missed). Its
`corrections` name every failed field by key path, and its
`translations` hold every field that passed. Apply those, and each
failed field keeps its source text:

```ts
let translations: ReadonlyMap<string, string>;
try {
  ({ translations } = await translateSegments({ translator, segments, glossary, sourceLocale, targetLocale }));
} catch (error) {
  if (!(error instanceof InlineMarkupError)) throw error;
  translations = error.translations;
  console.warn(error.corrections.map(({ id }) => id)); // e.g. ['["shipping.note"]']
}
const output = jsonAdapter.applyTranslations(parsed, source, translations);
```

With a host `validator`, `translations` also leaves out every resent
field, because the validator has not rechecked it, and a field the
validator still blocks after the resend fails the whole call.

`InlineMarkupError.translations` is temporary: a later release replaces
it with per-message results on the normal result, so don't build
long-term code on it.

A catalog behaves differently: a message that fails its placeholder
checks is left out of the result and reported in `tokenFailures`.

## Round-trip behaviour

Output is `JSON.stringify(document, null, 2)`: values are kept, and so
is key order, except that integer-like keys such as `"2"` move first,
in numeric order, as in any JavaScript object. Indentation and the
trailing newline are not kept. A document
that is one string gets no [AI-translation marker](/concepts/ai-marker/):
there is no object to put it in.
