import { createModelPriceLookup, type ModelPriceLookup } from "../cost.js";
import { resolveModelId, type Translator } from "../translator.js";
import { createAnthropicTranslator } from "../providers/anthropic.js";
import { createWorkersAIHttpTranslator, workersAIParamsForLocale, workersAIPriceLookup } from "../providers/workers-ai.js";

import type { CatalogProviderConfig } from "./config.js";

/** Only the settings the config sets, so each unset one keeps the provider's behaviour. */
function modelSettings({ temperature, timeoutMs, firstTokenTimeoutMs, idleTimeoutMs }: CatalogProviderConfig) {
  return {
    ...(temperature === undefined ? {} : { temperature }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(firstTokenTimeoutMs === undefined ? {} : { firstTokenTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
  };
}

export function createTranslator(provider: CatalogProviderConfig, locale: string): Translator {
  const modelId = resolveModelId(provider.model, locale);
  if (provider.kind === "workers-ai") {
    return createWorkersAIHttpTranslator({
      accountId: provider.accountId,
      apiToken: provider.apiToken,
      modelId,
      maxTokens: provider.maxTokens,
      ...modelSettings(provider),
      params: workersAIParamsForLocale(provider.params?.[modelId], provider.model, locale, modelId),
      ...(provider.endpoint === undefined ? {} : { endpoint: provider.endpoint }),
    });
  }
  return createAnthropicTranslator({ apiKey: provider.apiKey, modelId, maxTokens: provider.maxTokens, ...modelSettings(provider) });
}

/** `provider.prices`, then the Workers AI catalog. A custom `endpoint` may be a gateway, so its token is not sent to the catalog. */
export function createPriceLookup(provider: CatalogProviderConfig, onError?: (modelId: string, error: unknown) => void): ModelPriceLookup {
  const catalog =
    provider.kind === "workers-ai" && provider.endpoint === undefined
      ? workersAIPriceLookup({ accountId: provider.accountId, apiToken: provider.apiToken })
      : undefined;
  return createModelPriceLookup({ prices: provider.prices, fallback: catalog, onError });
}
