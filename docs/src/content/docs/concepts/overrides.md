---
title: File overrides in Astro
description: Keep a reviewed translation for one file and locale, even when a cached translation exists.
aiGenerated: true
---

The bookshop's legal team has approved a Portuguese returns policy.
An **override** makes Astro use that complete file every time it builds
the `pt-PT` page. Other locales can still use AI translations.

Mirror the path relative to `sourceDir` under `{overridesDir}/{locale}/`.
With `sourceDir: "./content"` and the default `overridesDir`:

```text
content/help/returns.md                    ← English source
i18n/overrides/pt-PT/help/returns.md       ← reviewed Portuguese article
```

## What happens at build time

PolyStella checks for an override before looking up a cached translation.
Include all required frontmatter and the entire body. PolyStella uses the
override's own fields, including any [AI marker](/concepts/ai-marker/).
It skips the model and never uploads the override to R2.

## URL rewriting still happens

With locale prefixes enabled, an eligible internal link such as `/help/`
becomes `/pt-PT/help/` in the staged copy. A link already pointing to
`/pt-PT/help/` keeps its single prefix. See
[Markdown link rewriting](/adapters/markdown/#body-link-rewriting).

## Cache behaviour

Editing the English article leaves the override in place. Review both files
whenever the policy changes. Removing the override restores the usual
[build order](/concepts/how-it-works/), so an earlier cached translation
can appear again if its key still matches.

## When to use overrides

- For a complete reviewed page, use a file override.
- For a preferred translation across many pages, edit the
  [glossary](/concepts/glossaries/).
- To skip AI translation, set `noTranslate: true` in the source frontmatter.
  Existing overrides still apply.
- To change a message in the EmDash admin, use an
  [EmDash catalog override](/emdash/catalog-overrides/).
