---
title: Anthropic provider
description: Anthropic Claude as the translation provider.
aiGenerated: true
---

The Anthropic provider routes translation through Anthropic's
Messages API. Useful when you want Claude's translation quality
and are willing to pay for it.

## Configuration

```js
export default {
  provider: {
    kind: "anthropic",
    apiKey: process.env.ANTHROPIC_API_KEY,
    model: "claude-3-5-sonnet-latest",
    maxTokens: 8192,
    batchInputTokenBudget: 4000,
  },
};
```

Required: `apiKey`, `model`.

## Models

Same per-locale map pattern as Workers AI:

```js
model: {
  default: "claude-3-5-haiku-latest",
  "ja-JP": "claude-3-5-sonnet-latest",
}
```

The model id is part of the cache key; switching is an explicit
invalidation.

## Temperature and deadlines

`createAnthropicTranslator` takes these options, and so do `provider` in
Astro's options and in `polystella.config.mjs` (used by the CLI). Unset,
the request is the same as before: no temperature, one complete reply,
no time limit.

| Option                | What it does                                                                   | Default once streamed |
| --------------------- | ------------------------------------------------------------------------------ | --------------------- |
| `temperature`         | Sampling temperature, 0 to 1                                                   | Not sent              |
| `timeoutMs`           | Total: stop waiting for the whole request                                      | 10 minutes            |
| `firstTokenTimeoutMs` | First token: from the request to the first token. Setting it streams the reply | 60 s                  |
| `idleTimeoutMs`       | Idle: between tokens. Setting it streams the reply                             | 30 s                  |

A stream is what lets PolyStella notice a slow or stalled reply early,
so setting `firstTokenTimeoutMs` or `idleTimeoutMs` asks for one. Translation still gets one
complete reply with its usage, and a stream that ends before the
model's stop reason is never used. A deadline that passes throws
`ProviderTimeoutError`, which is retried like any timeout; cancelling
the run stops the request at once.

Claude 4.7 and later models accept only the default temperature
([Anthropic's migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed)).
Setting `temperature` for one of them, or a value outside 0 to 1, throws
`PermanentProviderError` when the translator is built, before any
request. Astro and the CLI refuse it earlier, when the configuration
loads, with an error that names the model. `modelAcceptsTemperature(modelId)` from
`@cloudflare/polystella-core/providers` tells whether a model takes a
temperature. None of these options is part of the cache key.

## Cost

Anthropic bills per token at production rates. For a typical site
(~hundreds of files × N locales), expect a single full translation
pass to cost a few dollars. Subsequent builds hit the R2 cache and
cost effectively nothing.

PolyStella logs an **estimated** cost for each run (tokens × list
price) when you give the model's list price in
`provider.prices`, for example
`{ "claude-sonnet-4-5": { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 } }`.
Without it, PolyStella logs token counts only. See
[Cost estimates](/providers/workers-ai/#cost-estimates).

For preview / development workflows, prefer Workers AI as the
provider and reserve Anthropic for builds where quality matters
more than cost — typically the main branch and explicit re-
translation runs.

## Mixing providers

You can only configure one provider per project. To translate the
same content with different providers (e.g. compare Claude and
llama outputs), use distinct `r2.prefix` values for the two runs:

```bash
# llama, writes to i18n/...
WORKERS_CI_BRANCH=main pnpm translate

# claude, writes to claude/i18n/...
POLYSTELLA_CONFIG=polystella.claude.config.mjs pnpm translate
```

This is unusual but supported. The R2 keys distinguish by prefix
so the runs don't collide.
