---
title: Missing translations
description: Find out why a localized Astro URL returns 404, shows the source entry or displays an untranslated label.
aiGenerated: true
---

First check the installed package with `pnpm list @cloudflare/polystella-astro astro`.
These checks cover the [Astro integration](/astro/). For an EmDash
site, check the [collection policy](/emdash/admin-ui/#collections) for
content or [runtime enablement](/emdash/catalog-overrides/#runtime-enablement)
for interface text.

| Symptom                                           | Start here                                                  |
| ------------------------------------------------- | ----------------------------------------------------------- |
| `/books/` works but `/pt-PT/books/` returns 404   | [Check the route shim](#check-the-route-shim)               |
| The page opens but the description is in English  | [Check the staging directory](#check-the-staging-directory) |
| Only the title is still in English                | [Check frontmatter](#common-gotchas)                        |
| A button shows English or the key `books.reserve` | [Check the catalog](#check-the-catalog)                     |

## Check the route shim

Check that `pt-PT` is a target in Astro's `i18n.locales` and that
[`routes`](/routing/configuration/) includes `src/pages/books.astro`.
Look for `injected localized route: /[lang]/books` in the build log.
Each matched page gets one `<cacheDir>/polystella-shims/route-N.astro`
for all target locales. For a dynamic page, confirm that its source
`getStaticPaths()` returns the slug you opened.

## Check the staging directory

For `content/books/atlantic.md`, look for
`.astro/i18n-staging/pt-PT/books/atlantic.md` after a live translation.
By default `astro dev` skips file translation. A dry run or a run
without a provider won't stage new translations either.

Check what the configured `include` and `exclude` patterns find:

```sh
LOG_LEVEL=debug pnpm exec polystella translate --dry-run --locale pt-PT
```

Debug mode parses sources and prints planned keys. A plain dry run
prints counts. Neither calls the model or uses the translation cache,
but remote glossaries still load. To isolate one file, add
`--file 'books/atlantic.md'`. This replaces `include`, so a match with
that flag alone doesn't prove your usual pattern matches.

## Check the per-locale sibling collection

If the staged file has Portuguese text, check `src/content.config.ts`.
`polystellaCollections({ source: { books } })` registers `books__pt-PT`
for a supported loader. Its default Markdown loader looks under
`.astro/i18n-staging/pt-PT/books/`. Check the directory name and entry
ID, especially if you use `loaderOverrides` or a
[custom loader](/adapters/custom-loader/).

## Check `Astro.locals.getLocalizedEntry`

Temporarily log the lookup in the page's Astro frontmatter:

```astro
---
const book = await Astro.locals.getLocalizedEntry("books", "atlantic");
console.log(Astro.currentLocale, book?.id, book?.locale, book?.isLocalized);
---
```

- **`true`**: the sibling entry loaded. Check that the template uses
  `book` instead of fetching the English entry separately.
- **`false`**: the source entry loaded. This is expected on `/books/`.
  On `/pt-PT/books/`, check the requested locale and the sibling entry.
- **`undefined`**: check the entry ID and the `fallback` and
  `noTranslateBehavior` options. A policy can omit the entry even when
  the English source exists.

## Check the build report

After a build, look for `i18n-r2-report.json` in Astro's output directory
(`dist/` by default). Search `entries` for `sourcePath: "books/atlantic.md"`
and `locale: "pt-PT"`. Check `build.polystellaVersion` if comparing runs.

| `outcome`              | What happened                                  |
| ---------------------- | ---------------------------------------------- |
| `local-skipped`        | The staged file matched the local index.       |
| `cache-hit`            | R2 supplied the translation.                   |
| `ai-translated`        | The provider produced a new translation.       |
| `override`             | A reviewed file took precedence.               |
| `skipped-no-translate` | The source opted out with `noTranslate: true`. |
| `error`                | Read `errorMessage` and the build log.         |

If the build stopped before writing the report, check the log first.
Set `verbose: true` for individual file and locale decisions on the
next live run. Live runs can incur provider charges.

## Common gotchas

- **"model returned the source text":** a sentence came back unchanged.
  Astro leaves the page out of the cache and retries on the next build.
  If the wording should stay the same, check the [do-not-translate
  list](/concepts/glossaries/#when-a-text-should-stay-the-same).
- **Untranslated title:** Markdown body text is automatic. Add `title`
  to `markdown.keys` for a matching path relative to `sourceDir`, such
  as `books/**/*.md`. See [translate content](/astro/translate-content/).
- **Skipped source:** `noTranslate: true` normally leaves the source
  available as a fallback. `noTranslateBehavior: "404"` omits it on a
  sibling miss. For ordinary misses, `fallback: "skip"` omits the entry.
- **Unexpected wording:** check `i18n/overrides/pt-PT/books/atlantic.md`
  before changing the model or cache.

## Check the catalog

Run `pnpm exec polystella check-ui`. Check that `src/content/i18n/pt-PT.json`
has the same key and placeholders as `en-US.json`, and that the `i18n`
collection is registered. A missing or invalid message can fall back to
English and then to the literal key. [Update the catalog](/astro/translate-interface/)
and check the page again.
