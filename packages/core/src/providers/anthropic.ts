import { IncompleteReplyError } from "../incomplete-reply.js";
import { isCount } from "../is-count.js";
import type { ProviderErrorKind } from "../provider-error.js";
import type { ProviderResponseInfo, Translator } from "../translator.js";

import { createProviderHttpError, markFailure, type ReportedError } from "./http-error.js";
import { checkDeadlines, checkTemperature, streamDeadlines, type ModelSettingsOptions } from "./model-settings.js";
import { outOfTokensError } from "./out-of-tokens.js";
import { collectStream, type StreamFormat } from "./stream.js";
import { withRequestTimeout } from "./timeout.js";

export interface AnthropicTranslatorOptions extends ModelSettingsOptions {
  apiKey: string;
  modelId: string;
  maxTokens: number;
  /** Sampling temperature, 0 to 1. Default: not sent. Claude 4.7 and later refuse it, which throws before any call. */
  temperature?: number | undefined;
  /** Stream the reply and throw `ProviderTimeoutError` when no token arrives this many milliseconds after the request. Default 60,000 once the reply streams. */
  firstTokenTimeoutMs?: number | undefined;
  /** Stream the reply and throw `ProviderTimeoutError` when this many milliseconds pass between tokens. Default 30,000 once the reply streams. */
  idleTimeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export function createAnthropicTranslator(options: AnthropicTranslatorOptions): Translator {
  const { apiKey, modelId, maxTokens, temperature, fetchImpl = fetch } = options;
  checkTemperature("Anthropic", modelId, temperature, 1);
  checkDeadlines("Anthropic", options);
  // Unset, the reply comes whole as before; a stream is what lets first-token and idle deadlines see a stalled reply.
  const streamed = options.firstTokenTimeoutMs !== undefined || options.idleTimeoutMs !== undefined;
  const deadlines = streamed ? streamDeadlines(options) : undefined;
  return {
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      const request = async (requestSignal: AbortSignal | undefined, jsonReplyStarted?: () => void): Promise<unknown> => {
        const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: modelId,
            max_tokens: maxTokens,
            ...(temperature === undefined ? {} : { temperature }),
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
            ...(streamed ? { stream: true } : {}),
          }),
          ...(requestSignal !== undefined ? { signal: requestSignal } : {}),
        });
        requestSignal?.throwIfAborted();
        if (!response.ok)
          throw await createProviderHttpError("Anthropic", response, requestSignal, {
            modelId,
            isUnavailable: anthropicModelUnavailable,
            read: reportedError,
          });
        if (streamed && response.headers.get("content-type")?.includes("text/event-stream") === true) return response.body;
        jsonReplyStarted?.();
        const body: unknown = await response.json();
        return body;
      };
      const data = await markFailure(signal, () =>
        deadlines === undefined
          ? withRequestTimeout(options.timeoutMs, signal, request)
          : collectStream(request, deadlines, signal, modelId, MESSAGE_STREAM),
      );
      signal?.throwIfAborted();
      onResponse?.(responseInfo(data));
      if (property(data, "stop_reason") === "max_tokens") throw outOfTokensError(modelId, maxTokens);
      const content = property(data, "content");
      if (Array.isArray(content)) {
        const text = property(
          content.find((block) => property(block, "type") === "text"),
          "text",
        );
        if (typeof text === "string") return text;
      }
      throw new IncompleteReplyError("[polystella] unexpected Anthropic response shape: no text content block");
    },
  };
}

/** Reads Messages API stream events, and builds the message the single-reply path reads. */
const MESSAGE_STREAM: StreamFormat = {
  provider: "Anthropic",
  read(frame) {
    const type = property(frame, "type");
    const delta = property(frame, "delta");
    return {
      text: property(delta, "text"),
      reasoning: property(delta, "thinking"),
      finishReason: property(delta, "stop_reason"),
      // `message_start` holds the input counts and `message_delta` the output count.
      usage: property(property(frame, "message"), "usage") ?? property(frame, "usage"),
      error: type === "error" ? property(frame, "error") : undefined,
      end: type === "message_stop",
    };
  },
  reply: ({ content, finishReason, usage }) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: content }],
    stop_reason: finishReason,
    ...(usage === undefined ? {} : { usage }),
  }),
  // An overload often arrives as an error event after a 200, so a fallback chain still moves on.
  isUnavailable: (error) => anthropicModelUnavailable({ error }),
  readError: (error) => reportedError({ error }),
};

/** Anthropic counts cache reads and writes apart from `input_tokens`; they are folded in so `inputTokens` is the whole prompt. */
function responseInfo(data: unknown): ProviderResponseInfo {
  const info: ProviderResponseInfo = {};
  const stopReason = property(data, "stop_reason");
  if (typeof stopReason === "string") info.finishReason = stopReason;
  const usage = property(data, "usage");
  const count = (key: string): number | undefined => {
    const value = property(usage, key);
    return isCount(value) ? value : undefined;
  };
  const input = count("input_tokens");
  const output = count("output_tokens");
  const cacheRead = count("cache_read_input_tokens") ?? 0;
  // shortcut: cache writes are priced at the input rate (Anthropic bills ~1.25x); fine while prompts set no cache_control.
  if (input !== undefined) info.inputTokens = input + cacheRead + (count("cache_creation_input_tokens") ?? 0);
  if (cacheRead > 0) info.cachedInputTokens = cacheRead;
  if (output !== undefined) info.outputTokens = output;
  return info;
}

function property(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** The messages endpoint is fixed, so `not_found_error` means the model; `overloaded_error` comes with 529 or 503. */
function anthropicModelUnavailable(body: unknown): boolean {
  const type = property(property(body, "error"), "type");
  return type === "not_found_error" || type === "overloaded_error";
}

/** Anthropic's documented error types (https://platform.claude.com/docs/en/api/errors). */
const ERROR_KINDS: ReadonlyMap<unknown, ProviderErrorKind> = new Map([
  ["rate_limit_error", "busy"],
  ["overloaded_error", "busy"],
  ["api_error", "down"],
  ["timeout_error", "down"],
  ["conflict_error", "down"],
  ["invalid_request_error", "refused"],
  ["authentication_error", "refused"],
  ["billing_error", "refused"],
  ["permission_error", "refused"],
  ["not_found_error", "refused"],
  ["request_too_large", "refused"],
]);

/** Only a known type is passed on: the body is the provider's, or a proxy's, and could hold anything. */
function reportedError(body: unknown): ReportedError {
  const code = property(property(body, "error"), "type");
  const kind = ERROR_KINDS.get(code);
  return typeof code === "string" && kind !== undefined ? { code, kind } : {};
}
