---
title: Translate a document
description: Extract text from Markdown, translate it and rebuild the document with a Core adapter.
aiGenerated: true
---

The bookshop needs a Portuguese edition of its English staff picks.
Use an adapter to identify the text and put each translation back in
place. Your application reads and saves the files.

Save this as `picks.mjs` next to [the quickstart's `translation.mjs`](/core/#use-a-live-model)
and run `node picks.mjs`. It prints the translated Markdown.

```js
import { translateSegments } from "@cloudflare/polystella-core";
import { markdownAdapter as adapter } from "@cloudflare/polystella-core/adapters";
import { options } from "./translation.mjs";

const sourcePath = "picks.md";
const source = `---
title: Staff picks
slug: staff-picks
---
# New this month

Explore our [new books](/books/).
`;

const parsed = adapter.parse(source, sourcePath);
const segments = adapter.extractSegments(parsed, source, {
  sourcePath,
  translatableKeys: { [sourcePath]: ["title"] },
});
const { translations } = await translateSegments({
  ...options,
  segments,
  groups: adapter.groupSegments?.(parsed, segments),
  promptInstruction: adapter.promptInstruction,
});
console.log(adapter.applyTranslations(parsed, source, translations, { sourcePath }));
```

The adapter extracts the heading and paragraph automatically. The
selection adds `title` and leaves `slug` alone. Look for a translated
link label such as `[novos livros](/books/)` with the same destination.
Keep the original source and parsed document together until you apply
the translations.

## Choose a format

| Source                                                                      | Import from `@cloudflare/polystella-core/adapters` | What to select                                               |
| --------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| [Markdown](/adapters/markdown/) or [MDX](/adapters/mdx/)                    | `markdownAdapter`                                  | Frontmatter fields. Pass the `.mdx` path to `parse` for JSX. |
| [JSON](/adapters/json/), [YAML](/adapters/yaml/) or [TOML](/adapters/toml/) | `jsonAdapter`, `yamlAdapter` or `tomlAdapter`      | String fields by key path, such as `books[*].summary`.       |

Astro wraps these adapters with file discovery, caching and URL
rewriting. Its [custom loader](/adapters/custom-loader/) wraps an Astro
collection. EmDash selects content through [collection rules](/emdash/configuration/).
For UI messages with placeholders, use [catalog translation](/core/catalogs/).

## Decide what to publish

By default, a failed segment stops the call. For a preview, pass
`partialResults: true` and check each `outcomes` entry for `status === "failed"`.
Only successful IDs appear in `translations`. Review the [failure codes](/providers/permanent-errors/#failure-codes)
before publishing a mixed-language document. Cancellation and permanent
provider errors still throw.
