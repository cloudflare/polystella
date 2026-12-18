import type { ModelPrice, ModelPriceLookup } from "../cost.js";
import { resolveModelChoice, type ModelChoiceSpec, type ProviderResponseInfo, type Translator } from "../translator.js";

import { createProviderHttpError } from "./http-error.js";
import { outOfTokensError } from "./out-of-tokens.js";
import { withRequestTimeout } from "./timeout.js";

export { ProviderTimeoutError } from "./timeout.js";

export interface WorkersAIInput {
  messages: Array<{ role: "system" | "user"; content: string }>;
  max_tokens: number;
  /** Model-specific parameters from `params`, such as `chat_template_kwargs`. */
  [parameter: string]: unknown;
}

/** Input keys PolyStella sets itself, so `params` can't override them. */
export const RESERVED_WORKERS_AI_PARAMS: readonly string[] = ["messages", "prompt", "max_tokens", "max_completion_tokens", "stream"];

interface WorkersAITranslatorOptions {
  modelId: string;
  maxTokens: number;
  /**
   * Extra input sent with every request. `enable_thinking: false` turns off a reasoning model's thinking: it is sent
   * as `chat_template_kwargs.enable_thinking`, the form Workers AI reads. Other keys pass through unchanged.
   */
  params?: Readonly<Record<string, unknown>> | undefined;
  /** Stop waiting after this many milliseconds and throw `ProviderTimeoutError`. Default: no limit. */
  timeoutMs?: number | undefined;
}

export interface WorkersAIHttpTranslatorOptions extends WorkersAITranslatorOptions {
  accountId: string;
  apiToken: string;
  endpoint?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export type WorkersAIBindingRun = (modelId: string, input: WorkersAIInput) => Promise<unknown>;

export interface WorkersAIBindingTranslatorOptions extends WorkersAITranslatorOptions {
  run: WorkersAIBindingRun;
}

export function createWorkersAIHttpTranslator(options: WorkersAIHttpTranslatorOptions): Translator {
  const { accountId, apiToken, modelId, maxTokens, endpoint, fetchImpl = fetch } = options;
  const url = endpoint ?? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${modelId}`;
  const params = workersAIRequestParams(options.params);

  return {
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      const data = await withRequestTimeout(options.timeoutMs, signal, async (requestSignal) => {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(createInput(systemPrompt, userPrompt, maxTokens, params)),
          ...(requestSignal !== undefined ? { signal: requestSignal } : {}),
        });
        requestSignal?.throwIfAborted();
        if (!response.ok) throw await createProviderHttpError("Workers AI", response, requestSignal);
        const body: unknown = await response.json();
        return body;
      });
      signal?.throwIfAborted();
      if (property(data, "success") === false) {
        throw new Error(`[polystella] Workers AI returned errors: ${JSON.stringify(property(data, "errors") ?? [])}`);
      }

      onResponse?.(responseInfo(property(data, "result") ?? data));
      return normalizeWorkersAIHttpResponse(data, modelId, maxTokens);
    },
  };
}

export function createWorkersAIBindingTranslator(options: WorkersAIBindingTranslatorOptions): Translator {
  const { modelId, maxTokens, run } = options;
  const params = workersAIRequestParams(options.params);
  return {
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      const input = createInput(systemPrompt, userPrompt, maxTokens, params);
      const data = await withRequestTimeout(options.timeoutMs, signal, async () => await run(modelId, input));
      signal?.throwIfAborted();
      onResponse?.(responseInfo(data));
      return normalizeWorkersAIBindingResponse(data, modelId, maxTokens);
    },
  };
}

function createInput(
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
  params: Readonly<Record<string, unknown>> | undefined,
): WorkersAIInput {
  return {
    ...params,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    max_tokens: maxTokens,
  };
}

/** Why `params` can't be sent, or `undefined` when it can. */
export function workersAIParamsProblem(params: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const reserved = Object.keys(params ?? {}).find((key) => RESERVED_WORKERS_AI_PARAMS.includes(key));
  if (reserved !== undefined) return `cannot set "${reserved}"; PolyStella sets it`;
  if (params === undefined || !Object.hasOwn(params, "enable_thinking")) return undefined;
  if (typeof params.enable_thinking !== "boolean") return "enable_thinking must be true or false";
  const kwargs = params.chat_template_kwargs;
  if (kwargs !== undefined && (kwargs === null || typeof kwargs !== "object" || Array.isArray(kwargs))) {
    return "chat_template_kwargs must be an object";
  }
  if (property(kwargs, "enable_thinking") !== undefined) return "sets enable_thinking twice; keep only the top-level enable_thinking";
  return undefined;
}

/**
 * `params` for `modelId` in `locale`: the locale's `enable_thinking` from its model choice wins, but only while the
 * locale uses that model, so a model picked elsewhere keeps its own params.
 */
export function workersAIParamsForLocale(
  params: Readonly<Record<string, unknown>> | undefined,
  models: ModelChoiceSpec,
  locale: string,
  modelId: string,
): Readonly<Record<string, unknown>> | undefined {
  const choice = resolveModelChoice(models, locale);
  if (choice.enable_thinking === undefined || choice.model !== modelId) return params;
  return { ...params, enable_thinking: choice.enable_thinking };
}

// Workers AI accepts a top-level `enable_thinking` and ignores it, so it is moved to where the models read it.
/** `params` in the form the translators send them. Throws on params `workersAIParamsProblem` rejects. */
export function workersAIRequestParams(
  params: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const problem = workersAIParamsProblem(params);
  if (problem !== undefined) throw new Error(`[polystella] Workers AI params ${problem}`);
  if (params === undefined || !Object.hasOwn(params, "enable_thinking")) return params;
  const { enable_thinking: enableThinking, ...rest } = params;
  const kwargs = property(rest, "chat_template_kwargs");
  return { ...rest, chat_template_kwargs: { ...(kwargs === undefined ? {} : kwargs), enable_thinking: enableThinking } };
}

/** OpenAI-style `choices[0].finish_reason`, reasoning text and `usage`, as chat models on Workers AI return them. */
function responseInfo(data: unknown): ProviderResponseInfo {
  const choices = property(data, "choices");
  const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const message = property(choice, "message");
  const reasoning = property(message, "reasoning_content") ?? property(message, "reasoning");
  const usage = property(data, "usage");
  const info: ProviderResponseInfo = {};
  const finishReason = property(choice, "finish_reason");
  if (typeof finishReason === "string") info.finishReason = finishReason;
  if (typeof reasoning === "string") info.reasoningCharacters = reasoning.length;
  const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const inputTokens = count(property(usage, "prompt_tokens"));
  const outputTokens = count(property(usage, "completion_tokens"));
  const reasoningTokens = count(property(property(usage, "completion_tokens_details"), "reasoning_tokens"));
  const cachedInputTokens = count(property(property(usage, "prompt_tokens_details"), "cached_tokens"));
  if (inputTokens !== undefined) info.inputTokens = inputTokens;
  if (cachedInputTokens !== undefined) info.cachedInputTokens = cachedInputTokens;
  if (outputTokens !== undefined) info.outputTokens = outputTokens;
  if (reasoningTokens !== undefined) info.reasoningTokens = reasoningTokens;
  return info;
}

const CATALOG_TIMEOUT_MS = 5000;
const PRICE_UNITS: Readonly<Record<string, keyof ModelPrice>> = {
  "per M input tokens": "inputPerMillion",
  "per M output tokens": "outputPerMillion",
  "per M cached input tokens": "cachedInputPerMillion",
};

/** Where to read the Workers AI model catalog: the `AI` binding, or the REST API with an account token. */
export type WorkersAICatalogSource =
  | { binding: { models(params: { search: string }): Promise<unknown> } }
  | { accountId: string; apiToken: string; fetchImpl?: typeof fetch | undefined };

/** Catalog entries matching `search`, as `env.AI.models()` and `GET /ai/models/search` return them. */
export async function fetchWorkersAIModels(search: string, source: WorkersAICatalogSource): Promise<unknown[]> {
  if ("binding" in source) {
    const result: unknown = await source.binding.models({ search });
    if (!Array.isArray(result)) throw new Error("the Workers AI binding returned an unexpected model list");
    return result;
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(source.accountId)}/ai/models/search?${new URLSearchParams({ search })}`;
  const response = await (source.fetchImpl ?? fetch)(url, {
    headers: { Authorization: `Bearer ${source.apiToken}` },
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`the Workers AI model catalog returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  const result = property(body, "result");
  if (!Array.isArray(result)) throw new Error("the Workers AI model catalog returned an unexpected response");
  return result;
}

/** The USD list price in a catalog entry's `price` property, or `undefined` when it has no per-token price. */
export function workersAIModelPrice(entry: unknown): ModelPrice | undefined {
  const properties = property(entry, "properties");
  const priceProperty: unknown = Array.isArray(properties)
    ? properties.find((item) => property(item, "property_id") === "price")
    : undefined;
  const rates = property(priceProperty, "value");
  if (!Array.isArray(rates)) return undefined;
  const price: Partial<Record<keyof ModelPrice, number>> = {};
  for (const rate of rates) {
    const unit = property(rate, "unit");
    const amount = property(rate, "price");
    const key = typeof unit === "string" ? PRICE_UNITS[unit] : undefined;
    if (key !== undefined && property(rate, "currency") === "USD" && typeof amount === "number" && Number.isFinite(amount)) {
      price[key] = amount;
    }
  }
  const { inputPerMillion, outputPerMillion, cachedInputPerMillion } = price;
  if (inputPerMillion === undefined || outputPerMillion === undefined) return undefined;
  return { inputPerMillion, outputPerMillion, ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }) };
}

/** A `createModelPriceLookup` fallback that reads prices from the Workers AI catalog. */
export function workersAIPriceLookup(source: WorkersAICatalogSource): ModelPriceLookup {
  return async (modelId) =>
    workersAIModelPrice((await fetchWorkersAIModels(modelId, source)).find((entry) => property(entry, "name") === modelId));
}

function normalizeWorkersAIHttpResponse(data: unknown, modelId: string, maxTokens: number): string {
  const result = property(data, "result");
  throwIfOutOfTokens([property(result, "choices"), property(data, "choices")], modelId, maxTokens);
  const candidates = [
    property(result, "response"),
    firstChoiceContent(property(result, "choices")),
    firstChoiceContent(property(data, "choices")),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeValue(candidate);
    if (normalized !== undefined) return normalized;
  }

  throw unexpectedResponseError(
    "Workers AI",
    modelId,
    "none of result.response, result.choices[0].message.content, or choices[0].message.content held a usable string or object",
    data,
  );
}

function normalizeWorkersAIBindingResponse(data: unknown, modelId: string, maxTokens: number): string {
  if (typeof data === "string") return data;
  throwIfOutOfTokens([property(data, "choices")], modelId, maxTokens);
  if (data !== null && typeof data === "object") {
    const hasResponseEnvelope = Object.hasOwn(data, "response");
    const hasChoicesEnvelope = Object.hasOwn(data, "choices");
    if (!hasResponseEnvelope && !hasChoicesEnvelope) {
      const normalized = normalizeValue(data);
      if (normalized !== undefined) return normalized;
    }

    for (const candidate of [property(data, "response"), firstChoiceContent(property(data, "choices"))]) {
      const normalized = normalizeValue(candidate);
      if (normalized !== undefined) return normalized;
    }
  }

  throw unexpectedResponseError(
    "Workers AI binding",
    modelId,
    "none of the direct value, response, or choices[0].message.content held a usable string or object",
    data,
  );
}

/**
 * Reads the stop signal of each reply shape Core parses: a chat completion's `choices[0].finish_reason: "length"`.
 * Reasoning models often spend the whole budget before answering; other models drop the last segments.
 */
function throwIfOutOfTokens(choiceLists: unknown[], modelId: string, maxTokens: number): void {
  for (const choices of choiceLists) {
    if (Array.isArray(choices) && property(choices[0], "finish_reason") === "length") throw outOfTokensError(modelId, maxTokens);
  }
}

function firstChoiceContent(value: unknown): unknown {
  if (!Array.isArray(value)) return undefined;
  return property(property(value[0], "message"), "content");
}

function property(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function normalizeValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return undefined;
}

function unexpectedResponseError(providerName: string, modelId: string, detail: string, data: unknown): Error {
  const serialized = safeStringify(data);
  const preview = serialized.length > 800 ? `${serialized.slice(0, 800)}\n... [truncated, total length ${serialized.length}]` : serialized;
  return new Error(
    `[polystella] unexpected ${providerName} response shape (model="${modelId}"): ${detail}. Raw response was:\n${firstChoiceSummary(data)}${preview}`,
  );
}

/** Reasoning fields can fill the preview, so the finish reason and field sizes are listed first. */
function firstChoiceSummary(data: unknown): string {
  const choices = [property(property(data, "result"), "choices"), property(data, "choices")].find(Array.isArray);
  const choice: unknown = choices?.[0];
  if (choice === undefined) return "";
  const message = property(choice, "message");
  const fields =
    message !== null && typeof message === "object"
      ? Object.entries(message).map(
          ([key, value]) => `${key}=${typeof value === "string" ? `${value.length} chars` : value === null ? "null" : typeof value}`,
        )
      : [];
  return `choices[0]: finish_reason=${JSON.stringify(property(choice, "finish_reason")) ?? "undefined"}; message: ${fields.join(", ") || "none"}\n`;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
