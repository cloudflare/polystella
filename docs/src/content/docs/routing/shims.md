---
title: Standalone shims
description: Understand how one Astro template serves the default and locale-prefixed URLs.
aiGenerated: true
---

A route shim is a generated Astro page that renders your original page
under a locale-prefixed URL. PolyStella creates one shim per distinct
page matched by [`routes`](/routing/configuration/).

## What a shim looks like

For `src/pages/books.astro` with `en-US` as the default and `pt-PT` as
the target, the shim imports the books page and generates a `lang`
parameter for `pt-PT`. The integration registers it at `/[lang]/books`.

For a dynamic page like `src/pages/books/[slug].astro`, the shim calls
the source page's `getStaticPaths()` without arguments. It combines
each result with every target locale:

| Source params          | Additional params                     | Additional URL           |
| ---------------------- | ------------------------------------- | ------------------------ |
| `{ slug: "atlantic" }` | `{ slug: "atlantic", lang: "pt-PT" }` | `/pt-PT/books/atlantic/` |

If the source returns no paths, the shim has no slugs to render.

## Why per-shim imports matter

If a localized page loses its styles, add the stylesheet directly to
the shim using `routesImports` or the route's `imports`. Use
[project-relative paths](/routing/configuration/#routesimports).

## Static-shim cleanup

The integration clears `<cacheDir>/polystella-shims/` before generating
the next set of pages. Make changes in the source template or configuration.

## Source vs shim — who renders?

The original template renders both `/books/` and `/pt-PT/books/`. Use
`Astro.locals.getLocalizedEntry("books", "atlantic")` in that template
to choose the matching entry. A direct lookup in the `books` collection
always reads the source. See [Astro.locals](/runtime-api/locals/).

## What happens in Starlight mode

The current integration rejects `mode: "starlight"`. Omit `mode` or
choose `"standalone"` for the routing described here.
