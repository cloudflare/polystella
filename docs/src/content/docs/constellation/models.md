---
title: Configure translation models
description: Enable a provider on Node and choose the allowed models and fallback order for Portuguese.
aiGenerated: true
---

## Enable a provider

The [generated Node app](/constellation/setup/) starts with translation off. Copy `env.example` to `.env` if you have no settings file. Set `ADMINS` and choose one provider. Supply its secrets on the server.

| `AI_PROVIDER` | Required settings                                                             | Model list in the generated app |
| ------------- | ----------------------------------------------------------------------------- | ------------------------------- |
| `anthropic`   | `ANTHROPIC_API_KEY`                                                           | `src/anthropic-models.ts`       |
| `workers-ai`  | `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with Workers AI permission | `src/models.ts`                 |

Check that your provider account can use the listed models. Restart with `npm start`. The provider bills this account for [API translations](/api/). Callers use their own Constellation service account keys.

## Choose models for Bookshop

Open **Models**, select Bookshop's `default` source and `pt-PT`, then check the effective chain. **Show details** identifies where each setting comes from.

- **Allowed models:** Every applicable layer must allow a model. A source can narrow the project's list.
- **Chain:** Put the preferred model first and any fallbacks in order. The most specific chain replaces the entire inherited chain.
- **Output tokens, temperature and timeouts:** Each inherits independently. Choose no temperature for models that reject it. A low output limit can increase the number of calls.

Saving requires a publish grant on the selected layer. The change takes effect immediately, without a glossary release or approval.

For one request, `model.id` selects a single allowed model. Add `model.fallback: true` to allow the saved chain to take over. The model must be allowed for every requested locale. Deployment limits still apply.
