---
title: How Astro builds translated pages
description: Follow a source file through overrides, cache lookups, translation and rendering in Astro.
aiGenerated: true
---

The bookshop keeps one English article, `help/returns.md`. At build time,
the full Astro integration prepares a copy for each target locale. The
same page template can then display “Return a book” in English or “Devolver
um livro” in European Portuguese.

For the steps shared with other integrations, start with
[How translation works](/concepts/translation/).

## Before Astro reads the collections

PolyStella runs during `astro:config:setup` so the translated files exist
when Astro syncs content. It loads [glossaries](/concepts/glossaries/),
finds files under `sourceDir` using `include` and `exclude`, and reads the
local staging index. With R2 configured, it can also
[list cached files in advance](/concepts/r2-cache/#bulk-pre-list).

## How Astro chooses a translation

For each file and target locale, PolyStella takes the first available option:

1. **File override.** A [reviewed copy](/concepts/overrides/) wins even
   when the source has `noTranslate: true`. Without an override, that flag
   skips translation.
2. **Local copy.** If the local index matches and the staged file still
   exists, PolyStella can reuse it.
3. **R2 copy.** PolyStella looks for the [cache key](/concepts/r2-cache/#cache-key)
   under the primary prefix, then any `readFallbackPrefixes` in order.
4. **New translation.** The model translates the extracted segments in
   [batches](/providers/batching/). After [validation](/concepts/validation/),
   the adapter puts the text back into the file and adds the
   [AI marker](/concepts/ai-marker/) where supported. If R2 writes are
   enabled, PolyStella saves that result before rewriting links.

## Where the files go

PolyStella rewrites eligible internal links for the target locale when
staging a file. For the bookshop, the Portuguese copy lands at
`.astro/i18n-staging/pt-PT/help/returns.md` under the project root.
The source file stays in English.

Astro reads staged files into a separate collection for each locale.
[Localized routes](/routing/shims/) can use
[`Astro.locals.getLocalizedEntry`](/runtime-api/locals/) to read them.
[Custom loaders](/concepts/runtime-bridge/) fetch their entries later,
during content sync.

## After the build

PolyStella updates its local index and can [prune old R2 copies](/concepts/r2-cache/#pruning).
At `astro:build:done`, the build report records cache hits, new translations,
overrides and errors. If an article is missing, see
[Missing translations](/troubleshooting/missing-translations/).

To prepare files outside `astro build`, run
[`polystella translate`](/cli/translate/). To translate button labels,
use [`polystella translate-ui`](/cli/translate-ui/).
