---
title: Workers AI provider
description: Cloudflare Workers AI as the translation provider.
aiGenerated: true
---

Use [Core over HTTP](/core/#use-a-live-model) or a [Worker binding](#worker-binding).
Astro and the catalog CLI use HTTP. The [EmDash plugin](/emdash/configuration/#provider)
accepts either transport and takes environment variable names for HTTP credentials.

## Cloudflare setup

For HTTP, you need an account ID, API token and model ID.

1. In the Cloudflare dashboard, open **Workers AI** and choose **Use
   REST API**.
2. Choose **Create a Workers AI API Token**, copy the token, then copy
   the account ID shown on the same page. If you create a custom API
   token instead of using Cloudflare's template, grant account-level
   `Workers AI - Read` and `Workers AI - Edit` permissions.
3. Store those values as secrets in your shell / CI environment. The
   examples below use `CF_ACCOUNT_ID` and `CF_API_TOKEN`, but the names
   are only conventions:

   ```bash
   export CF_ACCOUNT_ID="..."
   export CF_API_TOKEN="..."
   ```

4. Pick a model from the Workers AI model catalog. The examples use
   `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, which is a reasonable starting
   point for most projects.
5. For Astro or the catalog CLI, add the provider block to `polystella.config.mjs` and keep the
   token out of source control. Pass only the raw token value;
   PolyStella adds the `Bearer` authorization header.

With Astro, run `polystella translate --dry-run` first to verify PolyStella can
load the project and plan the work without calling Workers AI. Then
run a normal translation or `astro build` to make the first live
provider call.

## Worker binding

Direct Worker consumers can use the binding transport from the providers
subpath. Its callback and `WorkersAIInput` are package-owned structural
types, so the provider code does not import generated Cloudflare types:

```ts
import { createWorkersAIBindingTranslator, type WorkersAIInput } from "@cloudflare/polystella-core/providers/workers-ai";

interface Env {
  AI: {
    run(modelId: string, input: WorkersAIInput): Promise<unknown>;
  };
}

export function createTranslator(env: Env) {
  return createWorkersAIBindingTranslator({
    modelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    maxTokens: 8192,
    run: (modelId, input) => env.AI.run(modelId, input),
  });
}
```

Core, adapters, and providers use standard Web APIs and work without
`nodejs_compat`; a consumer may still enable the flag.

## Configuration

```js
// polystella.config.mjs
export default {
  provider: {
    kind: "workers-ai",
    accountId: process.env.CF_ACCOUNT_ID,
    apiToken: process.env.CF_API_TOKEN,
    model: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    maxTokens: 8192,
    batchInputTokenBudget: 4000,
  },
};
```

Required: `accountId`, `apiToken`, `model`. The rest have sensible
defaults.

## Models

The model id is part of Astro's cache key. Switching models is an
explicit cache invalidation. For per-locale model selection (e.g.
larger model for CJK locales):

```js
model: {
  default: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "ja-JP": "@cf/qwen/qwen3.8-27b",
  "zh-CN": "@cf/qwen/qwen3.8-27b",
}
```

The `default` key is consulted for any locale not in the map.

## Model formats

PolyStella sends the request fields each model's schema documents,
chosen by model id, over HTTP and the binding alike:

| Models                                              | Request                                                                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| DeepSeek (`@cf/deepseek-ai/deepseek-v*`)            | `messages`, `max_completion_tokens`, and `reasoning_effort: "none"` unless `params` set an effort or turn thinking on |
| Every other model, including GPT OSS, GLM and Llama | `messages` and `max_tokens`                                                                                           |

DeepSeek thinks by default, which translation doesn't need, so
PolyStella turns it off. Set `reasoning_effort`, or
`enable_thinking: true`, in that model's `params` to choose otherwise.

Replies are read by their shape, whatever the model: a chat completion
(`choices[0].message.content`), a `{ response }` value, or
Responses-style `output` items, where PolyStella reads the `message`
item wherever it sits and skips reasoning items. Usage comes from
either shape, and a Responses-style reply stopped at
`max_output_tokens` counts as running out of output.

PolyStella never sends `response_format` or `guided_json`: its prompt
asks for marker lines, and a JSON schema would fight that. `params`
can't set them, or any other field PolyStella sets (`messages`,
`prompt`, `max_tokens`, `max_completion_tokens`, `temperature`,
`stream`). Set `temperature` with its own option instead. A binding
that returns a stream for a request that didn't ask for one fails with
a clear error.

## Streamed replies and deadlines

DeepSeek and GLM (`@cf/zai-org/glm-*`) replies are streamed by
default, over HTTP and the binding, with no configuration needed.
PolyStella collects the stream itself, so translation still gets one
complete reply with its usage. Every other model gets one complete
reply, as before.

A stream lets PolyStella notice a slow or stalled reply early:

| Deadline                                         | Default    | Option                |
| ------------------------------------------------ | ---------- | --------------------- |
| First token: from the request to the first token | 60 s       | `firstTokenTimeoutMs` |
| Idle: between tokens                             | 30 s       | `idleTimeoutMs`       |
| Total: the whole request                         | 10 minutes | `timeoutMs`           |

Reasoning tokens count, so a model that thinks before it answers
doesn't trip the first-token deadline. A deadline that passes before
the model finishes cancels the request and throws
`ProviderTimeoutError`, which is retried like any timeout. Cancelling
the run stops the stream at once.

A stream that ends or loses its connection before the model's finish
reason is never used: the request fails and is retried. A stream
that finishes at the output token limit is split into smaller requests,
like any cut-off reply. PolyStella asks for usage with
`stream_options: { include_usage: true }` and reads it until `[DONE]`,
waiting up to a second after the finish. Usage can come in several
frames; PolyStella keeps each count's largest value, and a reply
without usage is still used.

Every other model's reply comes whole, so only `timeoutMs` applies to
it, with no limit by default.

The options are on `createWorkersAIHttpTranslator` and
`createWorkersAIBindingTranslator`, on `provider` in Astro's options and
in `polystella.config.mjs` (used by the CLI), and on EmDash's `provider`
option, where administrators and jobs can also change them within limits
you set ([Configuration](/emdash/configuration/#provider)). Astro and the
CLI don't take `stream`; they stream DeepSeek and GLM replies.
`stream: false` sends the single-reply request instead.

## Temperature

`temperature` sets the model's sampling temperature, from 0 up. Unset,
PolyStella sends none and each model uses its own default. Every
Workers AI chat model's
[documented schema](https://developers.cloudflare.com/workers-ai/models/)
accepts it, with a maximum of 2 or 5 depending on the model; a value
above a model's maximum fails at the first request. A negative or
non-numeric value throws `PermanentProviderError` when the translator
is built, and Astro and the CLI refuse it when the configuration loads.
Temperature isn't part of the cache key, so changing it doesn't
retranslate cached pages.

## Endpoint override

`endpoint` is an escape hatch for tests or proxy deployments. When it
is set, PolyStella sends the Workers AI request body to that exact URL
instead of constructing Cloudflare's native
`/accounts/{accountId}/ai/run/{model}` URL:

```js
endpoint: "https://gateway.example/run",
```

PolyStella does not template-substitute this value and does not add
gateway-specific headers. If your proxy needs the model id in the URL,
include it in the `endpoint` value you configure.

## Token budgets

- **`maxTokens`** — max output tokens per call. Workers AI's
  default is ~256, which truncates multi-segment translations.
  Astro defaults to 8192. Pass `maxTokens: 8192` explicitly to Core factories.
- **`temperature`**, **`timeoutMs`**, **`firstTokenTimeoutMs`**,
  **`idleTimeoutMs`** — see [Temperature](#temperature) and
  [Streamed replies and deadlines](#streamed-replies-and-deadlines).
  Unset, each keeps its default.
- **`batchInputTokenBudget`** — soft cap on per-batch input tokens.
  The pipeline groups adapter segments into batches that fit under
  this budget. See [Providers → Batching](/providers/batching/).

## Cost estimates

> **Estimates, not your bill.** Every cost PolyStella shows is an **estimate**: tokens × the model's
> public list price. It is not what Cloudflare bills you. It leaves out the
> daily free Neuron allocation, discounts, and calls that failed before
> the provider reported tokens. For what you actually pay, use the
> Cloudflare dashboard.

PolyStella logs an estimated cost for the AI calls it makes:

| Surface                   | Where it shows                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Astro build               | An `AI usage:` line in the build log; `tokens` and `estimatedCostUsd` per entry and in `totals` of `dist/i18n-r2-report.json` |
| `polystella translate-ui` | A `usage —` line at the end of the run                                                                                        |
| EmDash plugin             | `estimatedCostUsd` on each `provider_call` [event](/emdash/configuration/#events-and-metrics)                                 |

Workers AI replies report tokens but no price, so the list price comes
from the Workers AI model catalog, read once per model with the same
account ID and token.

Set `provider.prices` to override a model's price, or to price a model
the catalog does not list:

```js
provider: {
  kind: "workers-ai",
  // ...
  prices: {
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { inputPerMillion: 0.29, outputPerMillion: 2.25 },
  },
},
```

`cachedInputPerMillion` is optional and defaults to `inputPerMillion`.
With a custom `endpoint`, the token may belong to a gateway, so it is
never sent to the catalog; only `prices` apply.

Dry runs and cache hits use no tokens and make no catalog request.

## Permanent vs retriable errors

Workers AI returns three classes of HTTP error PolyStella treats
differently:

- **400, 401, 403, 404, 422** — permanent. `PermanentProviderError`
  short-circuits the retry loop. Fix your credentials / model id
  and rerun.
- **429, 500, 502, 503, 504** — retriable. `p-retry` retries with
  exponential backoff and jitter.
- **Other 4xx** — retriable by default.

See [Providers → Permanent errors](/providers/permanent-errors/)
for the contract.
