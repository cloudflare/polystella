---
title: Immediate translation API
description: Translate English checkout messages into Portuguese with a single Constellation request.
aiGenerated: true
sidebar:
  label: Overview
---

`POST /api/v1/translate` returns translations for all requested locales in the same response. It runs on your [Constellation installation](/constellation/), a private package. The operator must [enable a provider](/constellation/models/).

For the exact request and response schemas, import `GET /api/v1/openapi.json` from your installation into an API tool, or browse the [OpenAPI 3.1 document in the repository](https://github.com/cloudflare/polystella/blob/main/packages/constellation/openapi.json). The document also covers glossary bundles, health and readiness checks.

## Translate a checkout message

Use the [Bookshop project](/constellation/projects/) and set `CONSTELLATION_KEY` in your shell to a [service account key](/constellation/permissions/) with `translate` on `bookshop` / `default` / `pt-PT`. This example uses a local server and Node 24 to generate a unique key. Provider calls can cost money.

```sh
REQUEST_KEY=$(node -p 'crypto.randomUUID()')
```

```sh
curl -i http://localhost:8787/api/v1/translate \
  -H "Authorization: Bearer $CONSTELLATION_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $REQUEST_KEY" \
  --data '{
    "project": "bookshop",
    "source": "default",
    "sourceLocale": "en-GB",
    "targetLocales": ["pt-PT"],
    "format": "text",
    "content": "Your basket is empty."
  }'
```

If the connection drops, repeat just the `curl` command with the same key. [Idempotency](/api/idempotency/) stores the answer for retries. Omit the header if the content must stay out of Constellation's replay storage.

## Read the response

An HTTP `200` means at least one locale returned content. Check `results["pt-PT"].status` before displaying the translation. For example, a successful response might include these fields:

```json
{
  "requestId": "97117642-1062-4a77-9c75-7c2e2af16fa2",
  "status": "success",
  "results": {
    "pt-PT": {
      "status": "success",
      "content": "O seu cesto está vazio.",
      "warnings": [],
      "errors": []
    }
  }
}
```

| Locale status | What to do                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `success`     | Review any warnings, then use `content`.                                                                 |
| `partial`     | Check `errors[].segment`. Failed texts keep their original wording; failed catalog messages are omitted. |
| `failed`      | There is no `content`. Inspect `errors` before retrying.                                                 |

The top-level `status` summarises all locales. Each locale also returns `modelsUsed`, `cache` and `usage`. Total `usage` includes retries and failed provider calls. If `usage.complete` is false, token counts are incomplete. `estimatedCostUsd` requires complete counts and known prices.

One request uses the source's pinned or latest glossary release throughout. `NO_GLOSSARY` means the translation ran without glossary guidance for that locale.

See [request formats and options](/api/translate/), [errors and request IDs](/api/errors/) and [request limits](/api/limits/).
