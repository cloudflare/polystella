---
title: Anthropic provider
description: Anthropic Claude as the translation provider.
aiGenerated: true
---

Core, Astro and the catalog CLI can use Anthropic's Messages API.
The [EmDash plugin](/emdash/configuration/#provider) uses Workers AI.

## Core

To switch the [Core quickstart](/core/#use-a-live-model) to Anthropic,
use this translator in `options`. Set the key and a model ID available
to your account in the server environment.

```js
import { createAnthropicTranslator } from "@cloudflare/polystella-core/providers/anthropic";

const { ANTHROPIC_API_KEY, ANTHROPIC_MODEL } = process.env;
if (!ANTHROPIC_API_KEY || !ANTHROPIC_MODEL) throw new Error("Set ANTHROPIC_API_KEY and ANTHROPIC_MODEL");
const translator = createAnthropicTranslator({
  apiKey: ANTHROPIC_API_KEY,
  modelId: ANTHROPIC_MODEL,
  maxTokens: 8192,
});
```

## Configuration

For Astro and the catalog CLI, use `provider` in `polystella.config.mjs`:

```js
export default {
  provider: {
    kind: "anthropic",
    apiKey: process.env.ANTHROPIC_API_KEY,
    model: process.env.ANTHROPIC_MODEL,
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
  default: process.env.ANTHROPIC_MODEL,
  "pt-PT": process.env.ANTHROPIC_PORTUGUESE_MODEL,
}
```

The model id is part of Astro's cache key; switching is an explicit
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

Astro and the catalog CLI log an **estimated** cost for each run (tokens × list
price) when you give the model's list price in
`provider.prices`, for example
`{ "claude-sonnet-4-5": { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 } }`.
Without it, PolyStella logs token counts only. See
[Cost estimates](/providers/workers-ai/#cost-estimates).

## Mixing providers

Astro and the catalog CLI select one provider per configuration.
In Core, you can supply a [fallback chain](/providers/permanent-errors/#fallback-models).
Only include providers authorized to receive the source text and context.
