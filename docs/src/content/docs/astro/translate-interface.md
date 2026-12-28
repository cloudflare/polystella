---
title: Translate interface text in Astro
description: Add a message to a JSON catalog, translate it by hand or with AI, and check it in the browser.
aiGenerated: true
---

Use a catalog for text that belongs to the interface, such as a button
label. Start with the two catalogs and `i18n` collection from the
[Astro quick start](/getting-started/quick-start/).

## Add the source message

Update `src/content/i18n/en-US.json`. Use a placeholder for the book's
title so translators can choose where it goes.

```json
{
  "books.heading": "New books",
  "books.reserve": "Reserve {{title}}"
}
```

Preview the changes before writing locale files:

```sh
pnpm exec polystella sync-ui --check
```

Expect a missing `books.reserve` key in `pt-PT`. The check exits with code `2`
when changes are pending, `0` when catalogs are in sync and `1` for a configuration error.
A sync adds missing
keys and can remove keys you deleted from the source. Review any removals
before continuing.

## Choose how to translate

**By hand:** run `pnpm exec polystella sync-ui` and fill the new empty
value in `src/content/i18n/pt-PT.json`:

```json
{
  "books.heading": "Novidades",
  "books.reserve": "Reservar {{title}}"
}
```

**With AI:** configure a [provider](/configuration/) and run
`pnpm exec polystella translate-ui --locale pt-PT`. This command syncs
keys and fills empty translations. It can incur charges. Review the
changed JSON, including any other empty messages it filled. If you change
the English wording later, review existing translations yourself: a
nonempty translation stays in place.

## Check the result

Add this to the body of `src/pages/books.astro`:

```astro
<button>{Astro.locals.t("books.reserve", { title: "Os Maias" })}</button>
```

Run `pnpm exec polystella check-ui`, then `pnpm exec astro dev`.
With the hand-written translation, `/pt-PT/books/` should show
**Reservar Os Maias**. Keep both JSON files in version control.

See [catalog messages](/concepts/catalog-messages/) for plurals and
formatting, or [EmDash catalog overrides](/emdash/catalog-overrides/)
if an administrator needs to change a live label.
