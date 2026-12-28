---
title: YAML adapter
description: Select text in .yaml and .yml files while keeping book IDs, prices and links out of the translation request.
aiGenerated: true
---

The bookshop keeps its featured books in `books.yaml`. Only the
description needs a Portuguese translation. This offline example shows
how Core identifies the field and applies a reviewed translation:

```js
import { yamlAdapter } from "@cloudflare/polystella-core/adapters";

const sourcePath = "books.yaml";
const source = `books:
  - id: sea
    summary: A journey by sea.
    price: 12
    href: /books/sea/
`;
const parsed = yamlAdapter.parse(source, sourcePath);
const segments = yamlAdapter.extractSegments(parsed, source, {
  sourcePath,
  translatableKeys: { [sourcePath]: ["books[*].summary"] },
});
console.log(segments); // [{ id: "books[0].summary", text: "A journey by sea." }]

const translations = new Map([["books[0].summary", "Uma viagem por mar."]]);
console.log(yamlAdapter.applyTranslations(parsed, source, translations));
```

For model translation, pass `segments` to `translateSegments` as in
[Translate a document](/core/documents/). Only selected nonempty strings
become segments. Use `.` for a single string at the root. The
[key path reference](/adapters/json/#path-syntax) also covers quoted
keys and recursive selection. `**` would include the ID and URL here.

## Astro configuration

In Astro's integration options, select text under `yaml.keys`. List
internal links separately under `yaml.urls` for locale prefixes at staging:

```js
yaml: {
  keys: { "books.yaml": ["books[*].summary"] },
  urls: { "books.yaml": ["books[*].href"] },
}
```

Astro also honours a top-level `noTranslate: true`. When adding
[AI markers](/concepts/ai-marker/), it puts them on object entries
inside the top-level mapping or sequence.

## Output formatting

The adapter serializes the parsed values again. Comments disappear,
and quoting, whitespace and anchor names can change. Keep the original
file as the source. For YAML frontmatter in `.md` files, use the
[Markdown adapter](/adapters/markdown/).
