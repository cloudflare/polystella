---
title: Catalog messages
description: Placeholders, plurals, select, ordinals and number/date formatting in UI-string catalogs.
aiGenerated: true
---

A **translation catalog** maps keys to messages. The bookshop uses
`basket.checkout` for “Go to checkout” in English and “Finalizar a compra”
in European Portuguese (`pt-PT`). Translate the value and keep the key.
If the file also holds application data such as a product ID or URL slug,
see [JSON documents](/adapters/json/).

## Placeholders

The app fills in a placeholder when it displays the message. For example,
`Hello, {{name}}!` becomes `Olá, {{name}}!` and the reader sees “Olá, Ana!”.
The default syntax uses ICU MessageFormat with **double outer braces**.
Every placeholder opens with `{{` and closes with `}}`. Branch bodies use
single braces, and a placeholder inside a branch uses `{{ }}` again.

```json
{
  "basket": {
    "checkout": "Go to checkout",
    "books": "{{count, plural, =0 {No books} one {# book} other {# books}}}",
    "showing": "Showing {{visible}} of {{total, plural, one {# book} other {# books}}}",
    "located": "{{count, plural, one {{{place}} has # book} other {{{place}} has # books}}}",
    "delivery": "{{method, select, pickup {Collect in store} other {Home delivery}}}",
    "rank": "{{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}}",
    "discount": "{{pct, number, ::percent}} off",
    "arrival": "Arrives {{when, date, medium}}"
  }
}
```

```astro
<p>{t("basket.showing", { visible: 3, total: 9 })}</p>
<!-- Showing 3 of 9 books -->
```

Existing `{{name}}` strings keep working, and `{{ name }}` with spaces works
too. Placeholder names use letters, digits and `_` only: `{{user.name}}` is an
invalid message.

## Standard ICU syntax

If your catalogs already use standard single-brace ICU MessageFormat (for
example inlang's ICU MessageFormat plugin), set `catalog.messageSyntax` in
`polystella.config.mjs`:

```js
// polystella.config.mjs
export default {
  catalog: { messageSyntax: "icu" },
};
```

```json
{
  "greeting": "Hello {name}",
  "books": "{count, plural, =0 {No books} one {# book} other {# books}}"
}
```

- Switching syntax doesn't convert existing strings. A `{{name}}` string is
  not valid ICU, so `t()` falls back to the key for it. Run `check-ui`
  after switching: it lists every string to convert.
- `{name}` gets the same missing/spurious checks, plural-category checks
  and translation retries as `{{name}}`.
- Apostrophes follow the same rule with single braces: write `''` directly
  before `{`, `}` or `#` (`l''{name}`). A literal brace is quoted: `'{'`.
- A default-locale string that is not valid ICU (inlang markup such as
  `{#b}`) is reported by `check-ui` and skipped by `translate-ui`. Fix it or
  add its key to [`catalog.ignoreKeys`](/configuration/#catalog-options).
- It applies to the CLI, the build's drift checks, `Astro.locals.t`,
  `getTranslations()`, `useTranslations()` and `catalogAstro()`. The EmDash
  plugin takes the same block as its own
  [`catalog` option](/emdash/configuration/#catalog).
- The standalone `formatMessage()` can't read the config. When you format a
  `t.raw(key)` template yourself, pass the syntax as the fourth argument:
  `formatMessage(t.raw("greeting"), { name }, t.locale, "icu")`.

The rest of this page uses the default `{{name}}` syntax.

## Plural branches per language

Each language uses its own plural categories. Write exactly the categories
the language uses, plus any exact `=N` branches:

| Language                      | Categories                       |
| :---------------------------- | :------------------------------- |
| English                       | one, other                       |
| European Portuguese (`pt-PT`) | one, many, other                 |
| French                        | one, many, other                 |
| Polish                        | one, few, many, other            |
| Arabic                        | zero, one, two, few, many, other |
| Japanese                      | other                            |

`#` stands for the number, formatted for the locale (`1,200` in English,
`1.200` in German). A branch does not have to contain `#`.

## Apostrophes and literal braces

Apostrophes follow ICU quoting. Write `''` (two apostrophes) for an apostrophe
directly before `{{`, before `}`, or before `#` inside a plural branch. A
single apostrophe anywhere else is literal.

```json
{
  "team": "l''équipe {{company}}",
  "offers": "{{n, plural, one {l''# offre} other {# offres}}}",
  "plain": "Don't stop"
}
```

A single `'` before `{{` quotes the placeholder away: `l'{{company}}` renders
as `l{{company}}`. `check-ui` reports it.

Single `{` and `}` in plain text are literal. A literal `}` inside a branch
must be quoted (`'}'`), and a literal `{{` is written `'{{'`.

## Runtime behaviour

- `t(key, params)` always formats, so `''` renders as `'` even without params.
- A missing or unusable value stays visible as source text:
  `Showing {{visible}} of 9 roles`. It never throws.
- A string that is not a valid message falls back to the default locale's
  string, formatted with the default locale's rules. If that is broken too,
  `t` returns the key.
- `t.raw(key)` returns the template for client code; `t.locale` is the BCP 47
  tag the strings are formatted with.
- `formatMessage(template, values, locale)` from
  `@cloudflare/polystella-core/catalog` is the same formatter as a pure,
  browser-safe function. It throws `MessageSyntaxError` only for an invalid
  template.

## Locale tags

Plural rules and number formatting need a BCP 47 language tag. When a site's
locale codes are not tags, map them with `localeTags`:

```js
// polystella.config.mjs
export default {
  localeTags: { jp: "ja", "es-la": "es-419", cz: "cs" },
};
```

Codes not in the map are used as they are. The same option exists on
`catalogAstro()`, `polystellaEmdash()` and `polystellaEmdashAstro()`.
Tags also name the language in translation prompts, so `es-la` without a
mapping is described to the model as "Spanish (Laos)". R2 keys and file names
keep the locale code.

The build fails when a tag is malformed (`zh_cn`) or names a language `Intl`
does not know (`jp`, `cz`). It cannot detect codes that are valid tags for a
different language: `se` is Northern Sami, not Swedish (`sv`), and `kr` is
Kanuri, not Korean (`ko`).

## Checks

- [`check-ui`](/cli/check-ui/) reports invalid syntax, apostrophes that hide a
  placeholder, and translations whose placeholders, select keys, `=N` branches
  or plural categories differ from the default-locale string. The Astro build
  logs the same findings as warnings. A placeholder must appear as many times
  as in the source, in any order. `%{name}` and numbered tags (`<0>…</0>`,
  `<1/>`), which your app fills in after formatting, are checked too: same
  set and counts, and tags paired and nested as in the source. (With
  `messageSyntax: "icu"`, `%{name}` is `%` followed by a `{name}` placeholder.)
- [`translate-ui`](/cli/translate-ui/) tells the model which plural categories
  the target language uses and retries translations that fail the same checks.
  A [context file](/cli/translate-ui/#context-files) tells it what a message
  means when the text alone is ambiguous.
- EmDash rejects catalog overrides that fail the checks on save.
