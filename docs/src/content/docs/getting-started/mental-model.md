---
title: How Astro uses translations
description: Follow a book description and a button label from their source files to a localized page.
aiGenerated: true
---

On `/pt-PT/books/`, a book description and an “Add to basket” button can
come from different places. The URL tells Astro which locale to use.
Your template chooses where to get the text.

| Text                  | Source                        | How to read it                                        |
| --------------------- | ----------------------------- | ----------------------------------------------------- |
| Book description      | `content/books/atlantic.md`   | `Astro.locals.getLocalizedEntry("books", "atlantic")` |
| Button label          | `src/content/i18n/pt-PT.json` | `Astro.locals.t("books.add")`                         |
| Link to the book list | `/books/`                     | `Astro.locals.lhref("/books/")`                       |

## Content is prepared before Astro loads collections

By default, the [file translation pass](/astro/translate-content/) runs
during `astro build`. You can also run `polystella translate` separately.
With a provider configured, PolyStella reads matching files, checks for
[reviewed overrides](/concepts/overrides/) and stages translations under
`.astro/i18n-staging/pt-PT/`. Visitors don't trigger model calls.

For Markdown, the file pass uses the full source text, selected frontmatter
values, target glossary hash, resolved model ID and any applicable extraction
policy hash. Even a change to an untranslated field can change the key.
A local staging index can avoid repeat work, and
[R2](/concepts/r2-cache/) can share results across machines.

`polystellaCollections` registers a sibling collection for each target
locale of a supported source collection. For `books`, the Portuguese
sibling is `books__pt-PT`. Your template still asks for `books`.
On a sibling miss, the default policy returns the English entry with
`isLocalized: false` and `locale: "en-US"`.

## Interface text stays in the project

Each locale has a [JSON catalog](/astro/translate-interface/). Edit it
by hand or run `polystella translate-ui` to fill empty translations.
The Astro integration checks catalog keys during setup. A content build
doesn't translate the strings in your templates.

## Routes connect the two

[`routes`](/routing/configuration/) tells PolyStella which pages to
render for additional locales. Creating a translated entry alone doesn't
create a URL. On a localized page, the [middleware](/runtime-api/middleware/)
binds both the content helpers and `t` to `Astro.currentLocale`.
