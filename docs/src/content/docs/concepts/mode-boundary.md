---
title: Choosing an Astro integration
description: Choose between translated pages with localized routes and a catalog-only integration.
aiGenerated: true
---

If the bookshop needs Portuguese versions of its help articles, use the
full Astro integration. If it already handles pages and routes and only
needs labels such as “Go to checkout” → “Finalizar a compra”, use the
catalog-only integration.

## Standalone mode

The full integration [translates content at build time](/concepts/how-it-works/),
creates [locale-prefixed routes](/routing/configuration/) and provides
[Astro.locals helpers](/runtime-api/locals/) for translated entries,
messages and links. You can also add a [locale picker](/cookbook/locale-picker/).

This is the default. Omitting `mode`, setting `mode: "auto"` and setting
`mode: "standalone"` all select standalone mode today.

## Catalog-only mode

Use `catalogAstro()` from `@cloudflare/polystella-astro/catalog/astro`.
This is a separate integration. It reads JSON [catalogs](/concepts/catalog-messages/)
and provides two helpers:

- `Astro.locals.t` looks up and formats a message.
- `Astro.locals.lhref` builds a localized link.

Your project handles routes and content collections. This integration
skips page translation and R2 caching. Use
[`translate-ui`](/cli/translate-ui/) to fill empty messages.

## Starlight mode (planned)

`mode: "starlight"` is reserved for a future integration with Starlight's
routing and message lookup. Astro configuration validation rejects it today.
