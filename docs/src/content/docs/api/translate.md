---
title: Translation request formats
description: Choose a content format, select document fields and give the model context for one request.
aiGenerated: true
---

Send a JSON object to [`POST /api/v1/translate`](/api/) with `content` and a non-empty `targetLocales` array. Every target must be available to the source and authorised for the caller. One invalid target rejects the entire request.

## Select the source

- `project` is required when the account can translate in several projects.
- `source` defaults to the only source the account can translate in that project, otherwise `default`.
- `sourceLocale` defaults to the content source's locale, then the project's. Constellation never detects the language.
- `format` defaults to the source's setting, then `text` for a string. Specify it explicitly for other content.

## Match the format to the content

| `format`          | `content`                     | What gets translated                                               |
| ----------------- | ----------------------------- | ------------------------------------------------------------------ |
| `text`            | String                        | Paragraphs separated by blank lines.                               |
| `catalog`         | Flat or nested message object | Messages using `messageSyntax` of `polystella` or `icu`.           |
| `json`            | Object or array               | Strings selected by `fields`.                                      |
| `yaml`, `toml`    | File as a string              | Strings selected by `fields`.                                      |
| `markdown`, `mdx` | File as a string              | Body text and any top-level front matter fields named in `fields`. |

For JSON, YAML and TOML, supply `fields` in the request or the source settings. The request list replaces the saved list. For example, use this body with the [curl example](/api/#translate-a-checkout-message) and a fresh key to translate a book title while keeping its SKU:

```json
{
  "project": "bookshop",
  "source": "default",
  "sourceLocale": "en-GB",
  "targetLocales": ["pt-PT"],
  "format": "json",
  "fields": ["books.*.title"],
  "content": { "books": [{ "sku": "B42", "title": "The Last Chapter" }] },
  "context": {
    "document": "Bookshop search results",
    "hints": { "books[0].title": "Title of a mystery novel" }
  }
}
```

Use `**` for all strings in structured data. Markdown and MDX front matter take names such as `title`, without wildcards. YAML, TOML and translated front matter are rewritten and can lose comments and formatting.

## Guide one translation

`context.document` describes the whole input (4,000 characters maximum). `context.hints` maps catalog keys or exact selected paths to notes. A hint that matches nothing causes `INVALID_HINTS`, whatever its key is, `__proto__` included. Plain text and Markdown body paragraphs do not accept hints.

`instructions` (2,000 characters maximum) take precedence over style rules. Placeholder and glossary checks still apply. Use `model` for [per-request model overrides](/constellation/models/). `cache` accepts `default` or `bypass`; neither prevents [replay of a saved answer](/api/idempotency/).
