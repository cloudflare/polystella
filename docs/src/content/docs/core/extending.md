---
title: Extend Core
description: Add an application-specific translation check, support a new source format or connect your model.
aiGenerated: true
---

## Check the length of a button

The bookshop's basket button has room for 18 characters. A `validator`
can ask the model to shorten that message without resending the other
labels. Pass it alongside the [catalog options](/core/catalogs/):

```js
import { translateCatalogEntries } from "@cloudflare/polystella-core/catalog/translate";
import { options } from "./translation.mjs";

const result = await translateCatalogEntries({
  ...options,
  entries: [{ key: "basket", source: "Review your basket" }],
  validator({ translations }) {
    return translations
      .filter(({ segment, translation }) => segment.id === "basket" && [...translation].length > 18)
      .map(({ segment }) => ({
        id: segment.id,
        severity: "blocking",
        message: "Shorten the basket button to 18 characters or fewer.",
      }));
  },
});
console.log(result.outcomes?.get("basket"));
```

This counts Unicode code points. A blocking finding uses the remaining
[retry budget](/providers/batching/); `advisory` keeps the translation.
Throwing stops the call. The same validator contract works with
`translateSegments`. See [translation checks and recovery](/concepts/validation/).

## Read a different format

For a database record, pass `{ id, text }` segments directly and use
the IDs to update the right fields. For a reusable file format, implement
`FileAdapter` from `@cloudflare/polystella-core/adapters`:

1. `parse` reads the source. `extractSegments` gives each selected text a unique, stable ID.
2. Optional `groupSegments` keeps related text together. Flattening the groups must return the original segment objects in order.
3. `applyTranslations` uses the ID map to rebuild the file. Leave missing IDs unchanged.

Use your adapter in the [document example](/core/documents/). This
doesn't register a new extension with Astro.

## Connect another model

Implement `Translator` from `@cloudflare/polystella-core`. Give it a
`modelId` and an asynchronous `translate(systemPrompt, userPrompt, signal, onResponse)`.
Forward both prompts and the abort signal, report available usage through
`onResponse?.(...)`, and return the model's text with its segment markers.
Core parses the reply. See the [custom provider example](/providers/permanent-errors/#when-youd-write-your-own)
for error handling and [public imports](/reference/exports/) for package boundaries.
