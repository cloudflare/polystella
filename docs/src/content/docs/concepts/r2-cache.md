---
title: The Astro R2 cache
description: How translations are content-addressed and cached in Cloudflare R2.
aiGenerated: true
---

When the bookshop builds its Portuguese returns article on a new machine,
Astro can fetch an earlier translation from Cloudflare R2 and skip the
model call. [File overrides](/concepts/overrides/) and matching local
copies take priority. See [translation reuse](/concepts/reuse/) for
the difference between a cache and translation memory.

## Cache key

The R2 key identifies the locale, file path and version of the translation
inputs. PolyStella computes that version as a hash:

```text
hash = sha256(body + selectedFrontmatterValues + glossaryHash + modelId + optionalExtractionPolicyHash)
```

Inputs:

- **`body`** — the raw source bytes.
- **`selectedFrontmatterValues`** — only the frontmatter fields the
  adapter considers translatable (or URL-rewrite targets). Editing
  untranslated fields (e.g. an internal `id`) doesn't invalidate
  the cache.
- **`glossaryHash`** — `hashGlossary(...)`. Changing a glossary
  entry re-translates the whole corpus for that locale.
- **`modelId`** — the per-locale resolved model. Switching models
  is an explicit invalidation.
- **`optionalExtractionPolicyHash`** — included by adapters whose
  extraction boundaries are configurable. Markdown/MDX includes the
  configured parser, and MDX also includes normalized JSX/static-data
  rules.

### What's NOT in the hash

- The integration version (`POLYSTELLA_VERSION`). Recorded in R2
  metadata for diagnostics; a `0.x → 0.y` bump doesn't re-translate.
- `markdown.contextKeys` and the resulting per-batch document-
  context block — editing them doesn't bust the cache.
- `noPrefixUrls` and other URL-rewriting config — applied
  post-cache, so changing them doesn't re-translate.

## Key format

```text
{prefix}{locale}/{relative-source-path}#{hash}.md
```

Examples:

```text
i18n/pt-PT/help/returns.md#a3f2b1c8....md
previews/feature-xyz/i18n/ja-JP/authors/alice.md#1234....md
```

The `#hash` segment is anchored on the **last** `#` in the key so
operator-supplied paths can contain `#` characters without breaking
key parsing.

## R2 layout and branch dispatch

<a id="branch-dispatch"></a>

Your [branch configuration](/operations/branch-dispatch/) decides which
prefixes a build can read and write. For example, you can use environment
variables to separate local builds, production and previews:

| Mode             | Detection                           | `r2.prefix`                         | `readFallbackPrefixes` | `readOnly` | Behaviour                                                   |
| :--------------- | :---------------------------------- | :---------------------------------- | :--------------------- | :--------- | :---------------------------------------------------------- |
| Local build      | neither env var set                 | `i18n/`                             | _(none)_               | `true`     | Reads main's cache; on miss, translates locally and stages. |
| CI build (main)  | `WORKERS_CI_BRANCH=main`            | `i18n/`                             | _(none)_               | `false`    | Production cache; sole writer of `i18n/`.                   |
| CI build (other) | `WORKERS_CI_BRANCH=<other>`         | `previews/<sanitized-branch>/i18n/` | `["i18n/"]`            | `false`    | Preview cache; reads main on miss, writes only `previews/`. |
| Explicit CLI     | `POLYSTELLA_CLI=1` + branch resolve | per resolved branch                 | per resolved branch    | `false`    | `polystella translate` writes per the branch's prefix.      |

`readFallbackPrefixes` is the read-only consult list for cache
misses against the primary `prefix`. First hit wins; bytes are
returned verbatim and **not** promoted into the primary prefix.

Set `r2.readOnly: true` to prevent local builds from writing or pruning
production translations. A cache miss can still call the model. See
[preview isolation](/operations/preview-isolation/) for branch setup.

## Bulk pre-list

Before processing files, PolyStella lists keys for each prefix and
locale. It can then identify missing translations in memory without
asking R2 about every file.

Disable via `r2.bulkListOnStart: false` for caches with 10k+ keys
per locale where the list cost dominates. The default is `true`.

## Pruning

After all pairs run (and only on writers — `readOnly` builds skip
this), R2 is pruned per `(locale, source-path)`:

- Keep the **N most-recent hash variants** per pair, where N is
  `r2.keepLastN` (default 5).
- Delete the rest.

This bounds cache growth without losing the ability to roll back to
recent translations. Set `keepLastN: false` to disable pruning
entirely.

## Why R2?

Local staging helps repeated builds in one workspace. R2 lets a fresh
[CI build](/operations/ci/) reuse the same translations even when the
previous build's local files are gone.
