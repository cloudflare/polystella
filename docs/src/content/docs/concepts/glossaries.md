---
title: Glossaries
description: Per-locale glossary sources that pin do-not-translate terms, preferred translations, and style rules.
aiGenerated: true
---

A glossary records choices you want the translator to follow across
articles and messages. For English → European Portuguese (`pt-PT`),
the bookshop wants “View basket” to read “Ver cesto” and its brand
name to stay “Paper Moon”.

```yaml title="i18n/glossary/pt-PT.yaml"
version: "1"
preferredTranslations:
  basket: cesto
doNotTranslate:
  - Paper Moon
styleRules:
  - category: Buttons
    instruction: Start button labels with an infinitive.
    example: Ver cesto
```

- A **preferred translation** gives one or more approved ways to translate
  an expression. Use [context](/concepts/guidance/) if the right choice
  depends on what a button does.
- A **do-not-translate term** keeps the spelling in the source.
- A **style rule** guides how the translation reads. PolyStella
  [checks the first two lists](#checking-the-translation) automatically.
  Review style yourself.

The **effective glossary** combines the rules for a project, content
source and locale with any shared rules. The **applicable glossary** is
[what one message or group needs](#which-entries-each-message-gets).
For example, a rule for “author” can stay out of a checkout message.

## File layout

In Astro, choose one source: `file`, `inline`, `http`, `r2` or `bundle`.
For the example above, set `glossary.file` in `polystella.config.mjs`.
For EmDash, see [plugin configuration](/emdash/configuration/).

```js
export default {
  glossary: {
    file: "./i18n/glossary/{locale}.yaml",
  },
};
```

The `{locale}` placeholder is mandatory. PolyStella reads one file
per non-default locale.

## External repositories over HTTP

Use an HTTPS URL template when glossaries live in a GitHub, GitLab,
or other HTTP-hosted directory. PolyStella replaces `{locale}` with
each configured target locale and fetches the files concurrently:

```js
export default {
  glossary: {
    http: {
      url: "https://raw.githubusercontent.com/acme/glossaries/8d13c5a/locales/{locale}.yaml",
    },
  },
};
```

GitLab's equivalent raw URL is
`https://gitlab.com/acme/glossaries/-/raw/8d13c5a/locales/{locale}.yaml`.
Use an immutable commit SHA for reproducible builds. Private repositories
can supply `headers`; the endpoint must return raw YAML rather than a
JSON or base64 API envelope.

For private GitLab repositories, use the API v4 raw-file endpoint with a
`PRIVATE-TOKEN` header. Do not use the web `/-/raw/` route: it can redirect
to the sign-in page, and PolyStella intentionally refuses redirects when
credentials are present.

```js
http: {
  url: "https://gitlab.example.com/api/v4/projects/acme%2Fglossaries/repository/files/locales%2F{locale}.yaml/raw?ref=8d13c5a",
  headers: {
    "PRIVATE-TOKEN": process.env.GITLAB_TOKEN,
  },
}
```

```js
http: {
  url: "https://api.github.com/repos/acme/glossaries/contents/locales/{locale}.yaml?ref=8d13c5a",
  headers: {
    Accept: "application/vnd.github.raw+json",
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
  },
}
```

Missing remote files and authentication failures stop the build.

## One bundle for every locale

Use `glossary.bundle` when a central service serves every locale in one
JSON document. PolyStella fetches it once per run with the same rules as
`http`: HTTPS only, optional `headers`, one retry on 429 or 5xx, and no
redirects.

```js
export default {
  glossary: {
    bundle: {
      url: "https://constellation.example.com/api/v1/glossaries/bookshop/help/releases/12",
      headers: {
        "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET,
      },
    },
  },
};
```

The bundle maps each locale to a glossary with the same fields as the
YAML files below:

```json
{
  "project": "bookshop",
  "source": "help",
  "release": 12,
  "locales": {
    "pt-PT": {
      "version": "3",
      "doNotTranslate": ["Paper Moon"],
      "preferredTranslations": { "basket": "cesto" }
    }
  }
}
```

- `locales` is required. `project`, `source` and `release` are optional
  and appear in the build log (`glossary bundle bookshop/help@12 from …`).
  Older bundles name the project `site`; the reader still returns it and
  logs it when there is no `project`. `source` names the content source
  the bundle was built for. Other top-level keys are ignored.
- A configured locale missing from `locales` logs a warning and is
  translated without a glossary.
- Every entry under `locales` is validated, so an invalid entry fails
  the build even for a locale the site doesn't translate.
- The bundle may be up to 8 MiB.
- The bundle replaces local glossary files. Use `overridesDir` or
  `prompt.context` for site-local control.
- Entries can carry `ignoreCase`, `inflections` and `warnOnly` flags and
  [translation arrays](#several-approved-translations). `matchInflections`
  stays in the site config, next to `bundle`.
- An optional top-level `inflectionRules` gives
  [inflection rules](#inflections) for every locale, in the same shape as
  the site config's. Invalid rules fail the build.

`GlossaryBundle` and `parseGlossaryBundle` are exported from
`@cloudflare/polystella-core` for services that produce bundles.

## R2 glossaries

Private R2 buckets use S3-compatible read credentials:

```js
export default {
  glossary: {
    r2: {
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      bucket: "shared-glossaries",
      key: "locales/{locale}.yaml",
      accessKeyId: process.env.GLOSSARY_R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.GLOSSARY_R2_SECRET_ACCESS_KEY,
    },
  },
};
```

Create an R2 API token with object-read permission, then use the generated
**Access Key ID** and **Secret Access Key** shown by Cloudflare. Both values
are required for S3 Signature V4 requests. The Cloudflare API token value
itself cannot replace this credential pair.

## How edits propagate

Astro's [file cache key](/concepts/r2-cache/#cache-key) includes the
whole validated glossary for the locale. Adding “basket” → “cesto”
can trigger a fresh translation of every `pt-PT` page, even pages
without “basket”. Changing only the URL, object key or credentials
leaves the hash unchanged.

[File overrides](/concepts/overrides/) still win. For catalogs,
[`translate-ui`](/cli/translate-ui/) fills only empty values, so review
existing messages separately.

## Inline glossaries

For one-off projects or testing:

```js
export default {
  glossary: {
    inline: {
      "pt-PT": {
        doNotTranslate: ["Paper Moon"],
        preferredTranslations: { basket: "cesto" },
        notes: "Readers are buying books online.",
      },
    },
  },
};
```

Astro's inline glossary supports preferred translations, do-not-translate
entries and notes. Use a glossary file for `styleRules`: Astro drops that
field from inline entries. The hash includes the inline object's stable JSON serialisation.

## Notes vs style rules

Use `notes` for background that applies throughout the locale, such as
“Readers are buying books online.” Use `styleRules` for specific writing
instructions. Give each rule a `category`, an `instruction` and optionally
an `example`.

## Conditional style rules

By default every style rule applies to every message. Add `when` to
limit a rule to the messages or groups that need it:

```yaml
styleRules:
  - category: Numbers & currency
    instruction: Use a comma as the decimal separator.
    when: { pattern: "\\d" } # a digit in the text or document context
  - category: Plan tier names
    instruction: Keep Free, Pro, Business, Enterprise in English.
    when: { terms: [Free, Pro, Business, Enterprise] }
```

- By default, `terms` matches whole words in any capitalisation. `Pro`
  matches "PRO" and excludes "Pros" and "Product". With
  `glossary.matchInflections` enabled, all three match the prefix `Pro`.
- `pattern` is a JavaScript regular expression without flags, so it is
  case-sensitive and `\p{…}` isn't supported. It is tested against each
  segment's text and the document context one at a time, so `^` and `$`
  match the start and end of one segment. An invalid pattern
  fails when the glossary loads.
- Set exactly one of `terms` or `pattern`. Rules without `when` are always sent.

## Ignore case

Glossary terms match their exact capitalisation. A preferred
translation is used exactly as written, and a do-not-translate term is
kept exactly as written in the source text. To match any
capitalisation, use the object form with `ignoreCase: true`:

```yaml
doNotTranslate:
  - API # matches "API" only
  - { term: Workers, ignoreCase: true } # also "workers", "WORKERS", …

preferredTranslations:
  Checkout: Finalizar a compra # matches "Checkout" only
  basket: { translation: cesto, ignoreCase: true }
```

With `ignoreCase: true`, both “Basket” → “Cesto” and “View basket” →
“Ver cesto” follow the preferred translation. A do-not-translate term
keeps whichever spelling the source text uses.

`ignoreCase` is optional: an object without it, or with
`ignoreCase: false`, is the same as the plain string. Adding `when`, a
flag set to a non-default value, or a second distinct translation
changes the glossary hash. Flags set to their default and one-item
translation lists are dropped before hashing, so those entries, and
glossaries of plain strings, keep the hash they had before these fields
existed.

## Several approved translations

A preferred translation can list several equally approved wordings:

```yaml
preferredTranslations:
  Enabled: { translation: [ativado, ativo] }
```

The model may use any of them, picking the one that fits the sentence.
The list needs at least one wording; repeats are dropped, and a list of
one is the same as the plain string. Order is kept as written.

## Inflections

By default a term matches only as written: `Child` matches "Child" but
not "Children". Set `inflections: true` on an entry to also match its
other forms, using the source language's inflection rules. On a
preferred translation it also tells the model to inflect the rendering
(plural, grammatical case, gender) to fit the sentence.

English has built-in suffix rules: add `s` or `es`, or swap a final
`y` for `ies`, at the term's end.

| Term (`inflections: true`) | Also matches                       | Doesn't match         |
| :------------------------- | :--------------------------------- | :-------------------- |
| `Worker`                   | Workers, Worker's                  | Workforce, Workerless |
| `address`                  | addresses                          | addressed             |
| `policy`                   | policies                           | policyholder          |
| `data center`              | data centers                       | data-centered         |
| `R2`, `C++`                | nothing: ends in a digit or symbol | R2s                   |

```yaml
doNotTranslate:
  - { term: Tunnel, inflections: true } # also "Tunnels"

preferredTranslations:
  book: { translation: livro, inflections: true } # also "books"
  Pro: Pro # not "Pros"
```

`inflections` is off for both lists unless an entry sets it, because
product names are often ordinary words too ("Workers" the product,
"workers" the people). `inflections: false` is the same as leaving it
out and keeps the glossary hash.

Give other forms, and other languages, rules in the site config:

```js
glossary: {
  file: "./i18n/glossary/{locale}.yaml",
  inflectionRules: {
    en: { words: [["child", "children"], ["man", "men"]] },
    es: { suffixes: [["", "s"], ["", "es"], ["z", "ces"]] }, // casa→casas, ciudad→ciudades, luz→luces
    pl: { words: [["nowy", "nowa", "nowe"]] },
    pt: { words: [["ir", "vá"], ["livro", "livros"]] },
  },
}
```

- **`suffixes`** are `[ending, replacement]` pairs applied to the term's
  end, in one direction: `["z", "ces"]` means a term ending in `z` also
  matches with `ces` in its place, and an empty ending adds to the end.
  Endings are lowercase and match any capitalisation of the term.
- **`words`** are groups of forms of one word, in any order. A term whose
  last word is in a group also matches the group's other forms, as whole
  words only: with `["man", "men"]`, `man` matches "men", but `human`
  never becomes "humen", and "women" doesn't match `man`. Words are
  lowercase single words; a capitalised term (`Child`) matches
  capitalised forms ("Children"), and an ALL CAPS one (`CHILD`) also
  matches ALL CAPS forms ("CHILDREN"). Forms don't need to share letters
  (`ir`, `vá`).

Keys are language codes (`es`, not `es-MX`). The source locale's rules
find terms in the source text, and the target locale's rules recognise
inflected renderings when [checking the translation](#checking-the-translation). Each array a language sets replaces its built-in one
and the other is kept: `en: { words: [...] }` keeps the English
suffixes, and `en: { suffixes: [] }` turns them off. A language with no
rules matches exactly. The EmDash plugin takes the same value as
`glossaryInflectionRules`.

A [glossary bundle](#one-bundle-for-every-locale) can carry rules too.
They sit between the built-in rules and the site config's, list by list:
with `en: { words: [...] }` in the bundle and `en: { suffixes: [] }` in
the site config, both apply. When the site config replaces a list the
bundle sets, the build warns once, naming the language and the list.

Inflection rules and `matchInflections` don't change the cache key:
pages already in the cache keep their translations until their source
changes (or the glossary's `version` changes). A service that produces
bundles should change the `version` of each locale whose matching the
new rules affect.

For inflected source languages, where endings change in too many ways
to list (German "des Rechenzentrums"), `glossary.matchInflections: true`
lets any letters follow every term instead, whatever its `inflections`
flag says. It is looser: `Pro` then matches "Product".

## Which entries each message gets

Each message or group gets the entries its own text uses. A group is
what the format keeps together, such as a Markdown heading and the
paragraphs below it; each catalog key and each segment outside a group
is its own message. Terms in the document context, such as a page
title, count for every message. A segment's `context` hint and its
section headings never count: the model only reads them.

When one request carries several messages, the prompt lists each entry
once and marks the ones only some messages use, so a rule for one
label isn't given to the label next to it. `[only: …]` names the
messages an entry applies to, and `[except: …]` the ones it skips when
most use it:

```text
- Ledger [except: "close"]
- draft -> rascunho [only: "discard"]
- [tone] Use the informal you.
```

Style rules without `when` and notes apply to every message. A group
too large for one request keeps its entries in every request it takes.

`selectApplicableGlossary(glossary, segments, options)` from
`@cloudflare/polystella-core` returns this selection for one message or
group, as an `ApplicableGlossary`. It depends only on that text, the
document context and the entries they use, so the order of messages,
entries that don't match and the glossary's `version` never change it.

## Checking the translation

After the model answers, each segment's translation is checked against
the glossary entries its own source text uses:

- A **preferred translation** must appear as one of its approved
  wordings. With `ignoreCase`, any capitalisation counts. With
  `inflections`, so does a recognized form: one the target language's
  inflection rules give for a wording. With `pt: { words: [["ir", "vá"]] }`,
  `Go → Ir` accepts "Vá agora".
- A **do-not-translate** term must appear in each spelling the source
  used. With `ignoreCase`, `Workers` matches "WORKERS" in the source, and
  the translation must then keep "WORKERS". Only that exact spelling
  counts, with or without `inflections`: a form from the target
  language's inflection rules ("Workern" in German) is a miss.

If the check finds neither an approved wording nor a recognized form,
the preferred translation is **unverified**. For example, “livros” is
a recognized form of “livro” with the Portuguese rule above. A rule
match alone cannot tell you whether the sentence is grammatical.

`warnOnly` decides what happens on a miss:

| `warnOnly`         | On a miss                                                                                                                                                                                                                                           |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `false`            | The segment is sent back with what was wrong while its batch has calls left: up to `maxRetries` times, once for an EmDash entry. If it still misses, the page's translation fails like any other translation error, or the catalog key stays empty. |
| `true`             | The translation is kept, and a warning goes to the build log, the `translate-ui` output or the EmDash server log and debug trace.                                                                                                                   |
| left out (default) | Same as the entry's `inflections`: inflected entries warn, others are sent back.                                                                                                                                                                    |

```yaml
preferredTranslations:
  basket: cesto # sent back if "cesto" is missing
  book: { translation: livro, inflections: true } # warns
  author: { translation: autor, warnOnly: false } # sent back
doNotTranslate:
  - { term: Beta, warnOnly: true } # warns
```

**Upgrading:** plain entries are strict. After upgrading, a plain preferred translation
or do-not-translate term that the translation still misses after its
resends fails that page's translation (`polystella translate` exits with
code 2), fails the EmDash entry's translation, or leaves the catalog key
empty. There are two fixes per entry:

- `inflections: true`: a miss only warns by default, and word forms of
  a preferred translation count when the target language has
  [inflection rules](#inflections).
- `warnOnly: true`: a miss only warns, and the entry still matches only
  as written.

Languages that change a word's ending need this most. In German, a plain
`edge: Rand` rejects "am Ende des Randes", because "Randes" isn't "Rand":

```yaml
preferredTranslations:
  edge: { translation: Rand, inflections: true } # warns on a miss
```

```js title="polystella.config.mjs"
export default {
  glossary: {
    file: "./i18n/glossary/{locale}.yaml",
    inflectionRules: { de: { suffixes: [["", "es"]] } }, // "Randes" counts
  },
};
```

Even with `warnOnly: false`, a miss still warns instead of being sent
back when the check can't be sure:

- The term was found only because `matchInflections` let letters follow
  it, so the source may not use the entry at all ("Access" in
  "Accessibility").
- The entry inflects and the target language has no inflection rules,
  so the check can't read word forms. It can't tell a preferred
  translation's correct form from a wrong word, or tell whether the
  model inflected a do-not-translate term.

Both apply to preferred translations and do-not-translate terms alike.

How a translation is searched depends on the target language's script:

| Target language                                                    | A term counts when                     | Example                          |
| :----------------------------------------------------------------- | :------------------------------------- | :------------------------------- |
| Japanese, Chinese, Thai, Khmer, Lao, Burmese (`ja zh th km lo my`) | its text appears anywhere              | `ユーザー` in "ユーザー設定"     |
| Arabic, Hebrew (`ar he`)                                           | its text appears anywhere              | `الكتاب` in "والكتاب"            |
| Korean (`ko`)                                                      | it starts a word; particles may follow | `설정` in "설정을", not "재설정" |
| Every other language                                               | it is a whole word                     | `bordure`, not "bordures"        |

Arabic and Hebrew attach small words and pronouns to a word, so a whole
word can't be told apart without a dictionary.

`{{name}}` placeholders, tags, inline code, link targets and URLs aren't
text: a term inside one isn't looked for in the source or counted in the
translation. So `` Run `edge deploy` `` doesn't need "bordure". In a
catalog message only the text a reader can see is checked: its
placeholders, `{name}` included, are skipped, and so are plural branches
the target language never uses. Every select branch is checked.

The check runs only on cache misses, when the model translates. A page
served from the cache isn't checked again until its cache key changes
(its source, the glossary or the model), and `translate-ui` only sends
empty catalog keys. Markup and placeholder problems are always errors;
the same resends carry them and the glossary misses together.

## When a text should stay the same

Models sometimes send a sentence back in the source language.
PolyStella then asks again, while the batch has calls left within
`maxRetries`. If the sentence still comes back unchanged, it counts as
failed: the page's translation or the EmDash entry fails, or the catalog
key stays empty.

**If the sentence is right as it is,** put its words on the
do-not-translate list. Typical cases are a slogan, a quote that is
already in the target language, and filler text such as "Lorem ipsum":

```yaml
doNotTranslate:
  - The bakery opens before sunrise
```

- Write the words as a reader sees them, in the same capitalisation, and
  leave out the closing punctuation.
- Leave out code, links' addresses and placeholders. If one stands in
  the middle of the sentence, list the words before and after it as two
  entries.
- A preferred translation that equals the source works too.
- Editing the glossary [translates that locale's pages
  again](#how-edits-propagate). For a single page, an
  [override](/concepts/overrides/) avoids that.

| Text                                                                                                         | Checked                                         |
| :----------------------------------------------------------------------------------------------------------- | :---------------------------------------------- |
| Ends like a sentence (`.`, `!`, `?`, `。`, `؟` …) and has at least three ordinary lowercase words            | Yes                                             |
| Headings, labels and names without an end mark: "Add to cart", "Workers AI"                                  | No, they are often the same in both languages   |
| Code, links' addresses, placeholders, and words on the do-not-translate list                                 | No, they don't count as words                   |
| Varieties of one language: `en-US` to `en-GB`, `pt-BR` to `pt-PT`, `zh-Hans` to `zh-Hant`                    | Never                                           |
| Close languages: Danish and Norwegian; Czech and Slovak; Bosnian, Croatian and Serbian; Indonesian and Malay | Never, a whole sentence can rightly be the same |

- Case, spaces and punctuation make no difference: a sentence that only
  lost its full stop is still the source text.
- In scripts without capitals, every word counts. In scripts without
  spaces between words, such as Japanese, three letters count as a word.
- A reply that is only partly translated isn't noticed.
- Pages already in the cache aren't checked again.
