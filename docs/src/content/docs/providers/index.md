---
title: Translation providers
description: Choose a provider and connect it to Core, Astro, the catalog CLI or the EmDash plugin.
aiGenerated: true
---

A provider sends text to a model and returns its reply. Choose the
connection your application can use. Looking up an existing
[catalog message](/core/catalogs/) needs no provider.

| Where translation runs                                              | Workers AI over HTTP            | Workers AI binding                 | Anthropic                   |
| ------------------------------------------------------------------- | ------------------------------- | ---------------------------------- | --------------------------- |
| [Core](/core/)                                                      | `createWorkersAIHttpTranslator` | `createWorkersAIBindingTranslator` | `createAnthropicTranslator` |
| [Astro build](/configuration/) or [catalog CLI](/cli/translate-ui/) | `kind: "workers-ai"`            | Unavailable                        | `kind: "anthropic"`         |
| [EmDash plugin](/emdash/configuration/#provider)                    | `kind: "workers-ai-http"`       | `kind: "workers-ai-binding"`       | Unavailable                 |

The [EmDash CLI](/emdash/cli/) uses the shared catalog CLI settings.
The plugin reads its own server configuration and allowed models.

## Connect the provider

- **In a Worker:** use a [Workers AI binding](/providers/workers-ai/#worker-binding) to call `env.AI.run` without an API token.
- **In a build or server process:** use [Workers AI HTTP](/providers/workers-ai/#cloudflare-setup) with an account ID and token, or [Anthropic](/providers/anthropic/) with an API key. Keep credentials out of browser code.
- **In your own integration:** import a factory from `@cloudflare/polystella-core/providers` and pass the resulting `translator` to Core. See the [working example](/core/#use-a-live-model) or [connect another model](/core/extending/#connect-another-model).

## Tune a translation run

Choose a [model per locale](/providers/model-selection/), adjust
[batch sizes](/providers/batching/) if replies are cut short, and check
[provider errors](/providers/permanent-errors/) before increasing retries.
For problems such as a missing `{{name}}` in a successful reply, see
[translation checks](/concepts/validation/).
