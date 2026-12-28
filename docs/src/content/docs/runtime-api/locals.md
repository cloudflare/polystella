---
title: Astro.locals
description: "t, lhref, getLocalizedEntry, getLocalizedCollection."
aiGenerated: true
---

PolyStella's middleware populates four properties on `Astro.locals`
per request. All four close over the request's locale, so you don't
have to thread `Astro.currentLocale` everywhere.

## The four locals

```ts
const { t, lhref, getLocalizedEntry, getLocalizedCollection } = Astro.locals;
```

### `t(key: string, params?: Record<string, string | number | boolean | Date>): string`

Look up a UI string. Returns the translation in the request's
locale; falls back to the default locale if the key isn't in this
locale's dictionary (or its string is not a valid message), then to
the key itself.

```astro
<a href={lhref("/about")}>{t("nav.about")}</a>
<p>{t("welcome.greeting", { name: user.name })}</p>
```

Strings are messages: `{{name}}` placeholders plus ICU plural,
select and number/date formats, see
[Catalog messages](/concepts/catalog-messages/). `t.raw(key)` returns
the unformatted template and `t.locale` the BCP 47 tag in use.

### `lhref(href: string): string`

Locale-prefix an internal URL. Idempotent — already-prefixed URLs
pass through.

```astro
<a href={lhref("/books/")}>...</a>
<!-- → /pt-PT/books/ -->

<a href={lhref("https://cloudflare.com")}>...</a>
<!-- → https://cloudflare.com (external, unchanged) -->

<a href={lhref("#section")}>...</a>
<!-- → #section (anchor-only, unchanged) -->

<a href={lhref("/pt-PT/books/")}>...</a>
<!-- → /pt-PT/books/ (already prefixed, unchanged) -->
```

Paths matching `noPrefixUrls` in your config are also left alone.

### `getLocalizedEntry<C>(collection: C, slug: string): Promise<LocalizedEntry<...> | undefined>`

Read one entry, returning the locale-appropriate version.

```ts
const entry = await getLocalizedEntry("books", "atlantic");
if (!entry) return Astro.redirect("/404");

const isTranslated = entry.isLocalized; // boolean
const sourceLocale = entry.locale; // "pt-PT" if translated, "en-US" if fallback
```

The returned `LocalizedEntry` shape extends Astro's entry with two
fields:

- **`isLocalized`** — `true` when the per-locale sibling collection
  had this entry; `false` for a source lookup or fallback.
- **`locale`** — the locale this entry represents.

### `getLocalizedCollection<C>(collection: C, filter?: (entry) => boolean): Promise<LocalizedEntry<...>[]>`

Read a whole collection. Each entry is `LocalizedEntry`-shaped.

```ts
const translatedBooks = await getLocalizedCollection("books", (book) => book.isLocalized);
```

The filter receives the merged shape, so it can branch on
`entry.isLocalized` or `entry.locale` if that matters.

## What "locale" means here

PolyStella's middleware reads `Astro.currentLocale`. For example,
`/pt-PT/books/` uses `pt-PT`. When the locale is undefined, the helpers
use the configured default. A visitor's preferred language is a separate
Astro property.

## Opting out

If you've set `middleware: false` in your config (because you're
composing middleware manually via `astro:middleware`'s
`sequence(...)`), `Astro.locals` won't be populated by PolyStella.

You have two options:

- Compose `polystellaMiddleware()` into your sequence yourself.
- Use the [explicit imports](/runtime-api/explicit-imports/) form,
  passing `locale` directly to each call.

## See also

- [Middleware](/runtime-api/middleware/) — how the locals are
  installed.
- [Explicit imports](/runtime-api/explicit-imports/) — calling
  these functions outside `.astro` templates.
