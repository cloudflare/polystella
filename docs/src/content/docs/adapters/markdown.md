---
title: Markdown adapter
description: "Translating .md files: frontmatter keys, body inline text, internal links."
aiGenerated: true
---

[Core's `markdownAdapter`](/core/documents/) uses Remark by default.
Pass frontmatter selections as `translatableKeys`. Astro uses Satteri
by default and accepts `markdown.parser: "remark"` for compatibility.
The configuration, caching and URL rewriting below belong to Astro.

## What it translates

- **Frontmatter scalar values** for keys listed in
  `markdown.keys[<glob>]`. The adapter walks the YAML frontmatter
  and pulls out the matching scalars; everything else (dates,
  booleans, numbers, arrays of non-strings) passes through
  verbatim.
- **Body inline text** — every text node inside paragraphs,
  headings, lists, blockquotes, and table cells. Inline formatting
  (`**bold**`, `_italic_`, `` `code` ``, `[link](url)`) is preserved
  when translations are applied. Inline Markdown can be part of the prompt.

## What it doesn't translate

- **Code blocks** (fenced or indented). Verbatim.
- **HTML blocks** raw in markdown. Verbatim.
- **YAML keys themselves.** Only values listed in
  `markdown.keys[<glob>]`.
- **URL targets.** The text of `[text](url)` is translated; the
  `url` is not. URL rewriting is a separate post-cache step.

## Configuration

```js
markdown: {
  parser: "satteri", // default; use "remark" for legacy parsing
  keys: {
    "publications/**": ["title", "metaDescription"],
    "blog/**": ["title", "excerpt", "tags"],
  },
  urls: {
    "publications/**": ["heroImage"],
  },
  contextKeys: {
    "publications/**": ["title", "abstract"],
  },
}
```

- **`keys`** — frontmatter scalars to translate.
- **`parser`** — Markdown/MDX parser implementation. The default is
  `"satteri"`; `"remark"` keeps the old parser. The parser choice is
  part of the cache extraction policy, so the two modes do not share
  cache entries.
- **`urls`** — frontmatter URL keys to locale-prefix at staging
  (e.g. `heroImage: /images/...` becomes `heroImage: /pt-BR/images/...`).
- **`contextKeys`** — frontmatter scalars whose source-language
  values are inserted as topical framing in the per-batch document-
  context block. Used to keep wording consistent across batches
  for long documents. May overlap with `keys`.

## Body link rewriting

Independently of frontmatter URL rewriting, the adapter rewrites
inline markdown links (`[text](/internal/path)`) at staging time.
External URLs (`https://...`, `mailto:`), anchor-only URLs (`#foo`),
and paths matching `noPrefixUrls` are left alone.

This means a single source paragraph:

```markdown
See the [paper](/publications/Davidson2018) for context.
```

Becomes, in the pt-BR staging file:

```markdown
Veja o [artigo](/pt-BR/publications/Davidson2018) para contexto.
```

The model translated "See the … for context" and "paper"; the URL
was locale-prefixed by the post-cache rewriter without involving
the AI.

## Round-trip guarantee

The adapter is byte-stable: parsing a source file, extracting
segments, and applying an empty translation map produces output
identical to the input. This is what makes the unit-test suite's
`round-trip.test.ts` possible — every publication in the host
corpus survives `parse → extract → apply(empty) → stringify`.

## See also

- [Adapter contract in ARCHITECTURE.md](https://github.com/cloudflare/polystella/blob/main/ARCHITECTURE.md#adapter-contract)
  — the interface every adapter implements.
