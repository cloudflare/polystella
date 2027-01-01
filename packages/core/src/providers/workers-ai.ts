import type { ModelPrice, ModelPriceLookup } from "../cost.js";
import { IncompleteReplyError } from "../incomplete-reply.js";
import { isCount } from "../is-count.js";
import type { ProviderErrorKind } from "../provider-error.js";
import { resolveModelChoice, type ModelChoiceSpec, type ProviderResponseInfo, type Translator } from "../translator.js";

import { createProviderHttpError, markFailure, withReplyError, type ReportedError } from "./http-error.js";
import { checkDeadlines, checkTemperature, streamDeadlines, type ModelSettingsOptions } from "./model-settings.js";
import { outOfTokensError } from "./out-of-tokens.js";
import { collectStream, type StreamDeadlines, type StreamFormat } from "./stream.js";
import { withRequestTimeout } from "./timeout.js";

export { ProviderTimeoutError } from "./timeout.js";

export interface WorkersAIInput {
  messages: Array<{ role: "system" | "user"; content: string }>;
  /** The output token limit; DeepSeek gets `max_completion_tokens` instead, as its schema documents. */
  max_tokens?: number | undefined;
  max_completion_tokens?: number | undefined;
  /** Model-specific parameters from `params`, such as `chat_template_kwargs`. */
  [parameter: string]: unknown;
}

/**
 * Input keys PolyStella sets itself, so `params` can't override them. `response_format` and `guided_json` are here
 * because a JSON schema would fight the marker reply format every request uses.
 */
export const RESERVED_WORKERS_AI_PARAMS: readonly string[] = [
  "messages",
  "prompt",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "stream",
  "response_format",
  "guided_json",
];

/** DeepSeek models whose schema documents `max_completion_tokens` (with `max_tokens` deprecated) and `reasoning_effort`. */
function isDeepSeek(modelId: string): boolean {
  return modelId.startsWith("@cf/deepseek-ai/deepseek-v");
}

/** Families whose streamed replies are collected by default, so deadlines can catch a slow or stalled reply. */
function streamsByDefault(modelId: string): boolean {
  return isDeepSeek(modelId) || modelId.startsWith("@cf/zai-org/glm-");
}

interface WorkersAITranslatorOptions extends ModelSettingsOptions {
  modelId: string;
  maxTokens: number;
  /**
   * Extra input sent with every request. `enable_thinking: false` turns off a reasoning model's thinking: it is sent
   * as `chat_template_kwargs.enable_thinking`, the form Workers AI reads. Other keys pass through unchanged.
   */
  params?: Readonly<Record<string, unknown>> | undefined;
  /**
   * Ask for a streamed reply and collect it into one string, so the deadlines below catch a slow or stalled reply.
   * Default `true` for DeepSeek (`@cf/deepseek-ai/deepseek-v*`) and GLM (`@cf/zai-org/glm-*`); other models always get
   * one complete reply.
   */
  stream?: boolean | undefined;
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
  const { accountId, apiToken, modelId, maxTokens, temperature, endpoint, fetchImpl = fetch } = options;
  checkTemperature("Workers AI", modelId, temperature);
  const url = endpoint ?? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${modelId}`;
  const params = workersAIRequestParams(options.params, modelId);
  const deadlines = workersAIDeadlines(options);

  return {
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      const request = async (requestSignal: AbortSignal | undefined, jsonReplyStarted?: () => void): Promise<unknown> => {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(createInput(modelId, systemPrompt, userPrompt, maxTokens, temperature, params, deadlines !== undefined)),
          ...(requestSignal !== undefined ? { signal: requestSignal } : {}),
        });
        requestSignal?.throwIfAborted();
        if (!response.ok) {
          throw await createProviderHttpError("Workers AI", response, requestSignal, {
            modelId,
            isUnavailable: workersAIModelUnavailable,
            read: (body) => reportedError(property(body, "errors")),
          });
        }
        if (deadlines !== undefined && response.headers.get("content-type")?.includes("text/event-stream") === true) return response.body;
        // A streamed request answered with JSON is read like any other reply.
        jsonReplyStarted?.();
        const body: unknown = await response.json();
        return body;
      };
      const data = await markFailure(signal, () =>
        deadlines === undefined
          ? withRequestTimeout(options.timeoutMs, signal, request)
          : collectStream(request, deadlines, signal, modelId, CHAT_STREAM),
      );
      signal?.throwIfAborted();
      if (property(data, "success") === false) {
        const errors = property(data, "errors");
        throw withReplyError(new Error(`[polystella] Workers AI returned errors: ${JSON.stringify(errors ?? [])}`), reportedError(errors));
      }

      onResponse?.(responseInfo(property(data, "result") ?? data));
      return normalizeWorkersAIHttpResponse(data, modelId, maxTokens);
    },
  };
}

export function createWorkersAIBindingTranslator(options: WorkersAIBindingTranslatorOptions): Translator {
  const { modelId, maxTokens, temperature, run } = options;
  checkTemperature("Workers AI", modelId, temperature);
  const params = workersAIRequestParams(options.params, modelId);
  const deadlines = workersAIDeadlines(options);
  return {
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      const input = createInput(modelId, systemPrompt, userPrompt, maxTokens, temperature, params, deadlines !== undefined);
      const data = await markFailure(
        signal,
        () =>
          deadlines === undefined
            ? withRequestTimeout(options.timeoutMs, signal, async () => await run(modelId, input))
            : collectStream(async () => await run(modelId, input), deadlines, signal, modelId, BINDING_STREAM),
        bindingError,
      );
      signal?.throwIfAborted();
      onResponse?.(responseInfo(data));
      return normalizeWorkersAIBindingResponse(data, modelId, maxTokens);
    },
  };
}

/**
 * The deadlines for a streamed reply, or `undefined` when `options` get one complete reply. Other models' streams are
 * another format, so first-token and idle deadlines don't apply to them.
 */
function workersAIDeadlines(options: WorkersAITranslatorOptions): StreamDeadlines | undefined {
  checkDeadlines("Workers AI", options);
  if (options.stream === false || !streamsByDefault(options.modelId)) return undefined;
  return streamDeadlines(options);
}

/** Reads chat completion chunks, and builds the chat completion the single-reply path reads. */
const CHAT_STREAM: StreamFormat = {
  provider: "Workers AI",
  read(frame) {
    const choices = property(frame, "choices");
    const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;
    const delta = property(choice, "delta");
    const errors = property(frame, "errors");
    const error =
      choices === undefined ? (property(frame, "error") ?? (Array.isArray(errors) && errors.length > 0 ? errors : undefined)) : undefined;
    return {
      text: property(delta, "content"),
      reasoning: property(delta, "reasoning_content") ?? property(delta, "reasoning"),
      finishReason: property(choice, "finish_reason"),
      usage: property(frame, "usage"),
      error,
    };
  },
  reply({ content, reasoning, finishReason, usage }) {
    const message = { role: "assistant", content, ...(reasoning === "" ? {} : { reasoning_content: reasoning }) };
    return { choices: [{ index: 0, message, finish_reason: finishReason }], ...(usage === undefined ? {} : { usage }) };
  },
  readError: reportedError,
};

/** Only the binding puts a code in the message of an error that breaks a stream; over HTTP such an error is a lost connection. */
const BINDING_STREAM: StreamFormat = { ...CHAT_STREAM, readThrown: bindingError };

function createInput(
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
  temperature: number | undefined,
  params: Readonly<Record<string, unknown>> | undefined,
  streamed: boolean,
): WorkersAIInput {
  const messages: WorkersAIInput["messages"] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
  const sampling = temperature === undefined ? {} : { temperature };
  const input = isDeepSeek(modelId)
    ? { ...params, messages, max_completion_tokens: maxTokens, ...sampling }
    : { ...params, messages, max_tokens: maxTokens, ...sampling };
  // Usage comes in a frame after the finish reason only when asked for; `params` can choose otherwise.
  return streamed ? { stream_options: { include_usage: true }, ...input, stream: true } : input;
}

/** Why `params` can't be sent, or `undefined` when it can. */
export function workersAIParamsProblem(params: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const reserved = Object.keys(params ?? {}).find((key) => RESERVED_WORKERS_AI_PARAMS.includes(key));
  if (reserved === "temperature") return 'cannot set "temperature"; use the temperature option';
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
/**
 * `params` in the form the translators send them to `modelId`. Throws on params `workersAIParamsProblem` rejects.
 * DeepSeek thinks by default, which translation doesn't need, so it gets `reasoning_effort: "none"` unless `params`
 * set an effort or turn thinking on.
 */
export function workersAIRequestParams(
  params: Readonly<Record<string, unknown>> | undefined,
  modelId?: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const problem = workersAIParamsProblem(params);
  if (problem !== undefined) throw new Error(`[polystella] Workers AI params ${problem}`);
  const sent = withThinkingInKwargs(params);
  const thinkingOn = property(property(sent, "chat_template_kwargs"), "enable_thinking") === true;
  if (modelId === undefined || !isDeepSeek(modelId) || property(sent, "reasoning_effort") !== undefined || thinkingOn) return sent;
  return { ...sent, reasoning_effort: "none" };
}

function withThinkingInKwargs(params: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, unknown>> | undefined {
  if (params === undefined || !Object.hasOwn(params, "enable_thinking")) return params;
  const { enable_thinking: enableThinking, ...rest } = params;
  const kwargs = property(rest, "chat_template_kwargs");
  return { ...rest, chat_template_kwargs: { ...(kwargs === undefined ? {} : kwargs), enable_thinking: enableThinking } };
}

/**
 * Finish reason, reasoning size and usage, from a chat completion (`choices[0]`, `prompt_tokens`) or a Responses-format
 * reply (`status`, reasoning `output` items, `input_tokens`).
 */
function responseInfo(data: unknown): ProviderResponseInfo {
  const choices = property(data, "choices");
  const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const message = property(choice, "message");
  const reasoning =
    property(message, "reasoning_content") ?? property(message, "reasoning") ?? responsesText(data, "reasoning", "reasoning_text");
  const usage = property(data, "usage");
  const info: ProviderResponseInfo = {};
  const responsesStop = Array.isArray(property(data, "output"))
    ? (property(property(data, "incomplete_details"), "reason") ?? property(data, "status"))
    : undefined;
  const finishReason = property(choice, "finish_reason") ?? responsesStop;
  if (typeof finishReason === "string") info.finishReason = finishReason;
  if (typeof reasoning === "string") info.reasoningCharacters = reasoning.length;
  const count = (value: unknown): number | undefined => (isCount(value) ? value : undefined);
  const inputTokens = count(property(usage, "prompt_tokens") ?? property(usage, "input_tokens"));
  const outputTokens = count(property(usage, "completion_tokens") ?? property(usage, "output_tokens"));
  const outputDetails = property(usage, "completion_tokens_details") ?? property(usage, "output_tokens_details");
  const inputDetails = property(usage, "prompt_tokens_details") ?? property(usage, "input_tokens_details");
  const reasoningTokens = count(property(outputDetails, "reasoning_tokens"));
  const cachedInputTokens = count(property(inputDetails, "cached_tokens"));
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

// Replies are read by their shape, not by model id, so whichever shape a model answers in still works.
function normalizeWorkersAIHttpResponse(data: unknown, modelId: string, maxTokens: number): string {
  const result = property(data, "result");
  throwIfOutOfTokens([result, data], modelId, maxTokens);
  const candidates = [
    property(result, "response"),
    firstChoiceContent(property(result, "choices")),
    firstChoiceContent(property(data, "choices")),
    responsesText(result, "message", "output_text"),
    responsesText(data, "message", "output_text"),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeValue(candidate);
    if (normalized !== undefined) return normalized;
  }

  throw unexpectedResponseError(
    "Workers AI",
    modelId,
    "none of result.response, result.choices[0].message.content, choices[0].message.content, or an output message item held a usable string or object",
    data,
  );
}

function normalizeWorkersAIBindingResponse(data: unknown, modelId: string, maxTokens: number): string {
  if (typeof data === "string") return data;
  if (data !== null && typeof data === "object" && !isJsonValue(data)) {
    // A stream or other object would serialize to "{}", which one-segment parsing would accept as a translation.
    throw new Error(
      `[polystella] unexpected Workers AI binding response shape (model="${modelId}"): got a ${Object.prototype.toString.call(data).slice(8, -1)}, not a JSON reply. This request didn't ask for a stream.`,
    );
  }
  throwIfOutOfTokens([data], modelId, maxTokens);
  if (data !== null && typeof data === "object") {
    if (!["response", "choices", "output"].some((key) => Object.hasOwn(data, key))) {
      const normalized = normalizeValue(data);
      if (normalized !== undefined) return normalized;
    }

    for (const candidate of [
      property(data, "response"),
      firstChoiceContent(property(data, "choices")),
      responsesText(data, "message", "output_text"),
    ]) {
      const normalized = normalizeValue(candidate);
      if (normalized !== undefined) return normalized;
    }
  }

  throw unexpectedResponseError(
    "Workers AI binding",
    modelId,
    "none of the direct value, response, choices[0].message.content, or an output message item held a usable string or object",
    data,
  );
}

/**
 * Reads the stop signal of each reply shape Core parses: a chat completion's `choices[0].finish_reason: "length"`, or
 * a Responses-format `status: "incomplete"` with `incomplete_details.reason: "max_output_tokens"`.
 * Reasoning models often spend the whole budget before answering; other models drop the last segments.
 */
function throwIfOutOfTokens(replies: unknown[], modelId: string, maxTokens: number): void {
  for (const reply of replies) {
    const choices = property(reply, "choices");
    const chatCutOff = Array.isArray(choices) && property(choices[0], "finish_reason") === "length";
    const responsesCutOff =
      property(reply, "status") === "incomplete" && property(property(reply, "incomplete_details"), "reason") === "max_output_tokens";
    if (chatCutOff || responsesCutOff) throw outOfTokensError(modelId, maxTokens);
  }
}

function firstChoiceContent(value: unknown): unknown {
  if (!Array.isArray(value)) return undefined;
  return property(property(value[0], "message"), "content");
}

/** The text of every `partType` part in a Responses-format reply's `itemType` output items, which come in any order. */
function responsesText(reply: unknown, itemType: string, partType: string): string | undefined {
  const output = property(reply, "output");
  if (!Array.isArray(output)) return undefined;
  const texts = output
    .filter((item) => property(item, "type") === itemType)
    .flatMap((item) => {
      const content = property(item, "content");
      return Array.isArray(content) ? content : [];
    })
    .filter((part) => property(part, "type") === partType)
    .map((part) => property(part, "text"))
    .filter((text): text is string => typeof text === "string");
  return texts.length > 0 ? texts.join("") : undefined;
}

/** A plain object or array, as parsed JSON is; not a stream, buffer or other class instance. */
function isJsonValue(value: object): boolean {
  return Array.isArray(value) || Object.prototype.toString.call(value) === "[object Object]";
}

function property(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * Workers AI error codes about the requested model alone: no such model (5007), invalid model id (3042), not allowed
 * for this account (5018, 3041), terms not accepted (5016), needs a paid plan (5035), deprecated (5028), out of
 * capacity (3040).
 */
const MODEL_UNAVAILABLE_CODES = new Set([5007, 3042, 5018, 3041, 5016, 5035, 5028, 3040]);

function workersAIModelUnavailable(body: unknown): boolean {
  const errors = property(body, "errors");
  return Array.isArray(errors) && errorCodes(errors).some((code) => MODEL_UNAVAILABLE_CODES.has(code));
}

/**
 * Workers AI error codes (https://developers.cloudflare.com/workers-ai/platform/errors/). Two are missing there: 3021,
 * the requests-per-minute limit, which comes with a 429, and 3046, its own timeout. 3036 is the free daily allowance.
 */
const ERROR_KINDS: ReadonlyMap<number, ProviderErrorKind> = new Map([
  ...[3021, 3036, 3040].map((code) => [code, "busy"] as const),
  ...[3007, 3008, 3046].map((code) => [code, "down"] as const),
  ...[3003, 3006, 3023, 3039, 3041, 3042, 5004, 5005, 5007, 5016, 5018, 5019, 5028, 5035].map((code) => [code, "refused"] as const),
]);

function errorCodes(errors: unknown): number[] {
  return (Array.isArray(errors) ? errors : [errors])
    .map((error) => property(error, "code"))
    .filter((code) => typeof code === "number" || typeof code === "string")
    .filter((code) => /^\d{1,6}$/.test(String(code)))
    .map(Number);
}

/** Reads one reported error or a list of them; a known code goes before others. */
function reportedError(errors: unknown): ReportedError {
  const codes = errorCodes(errors);
  const code = codes.find((candidate) => ERROR_KINDS.has(candidate)) ?? codes[0];
  if (code === undefined) return {};
  const kind = ERROR_KINDS.get(code);
  return { code: String(code), ...(kind === undefined ? {} : { kind }) };
}

/** The binding throws its code only as the start of the message, such as `3040: Capacity temporarily exceeded`. */
function bindingError(error: unknown): ReportedError {
  const message = property(error, "message");
  return reportedError({ code: typeof message === "string" ? /^(\d{4}): /.exec(message)?.[1] : undefined });
}

function normalizeValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return undefined;
}

function unexpectedResponseError(providerName: string, modelId: string, detail: string, data: unknown): Error {
  const serialized = safeStringify(data);
  const preview = serialized.length > 800 ? `${serialized.slice(0, 800)}\n... [truncated, total length ${serialized.length}]` : serialized;
  return new IncompleteReplyError(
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
