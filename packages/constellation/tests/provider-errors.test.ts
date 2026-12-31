import { isOutputExhaustedError, type Translator } from "@cloudflare/polystella-core";
import {
  createAnthropicTranslator,
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
} from "@cloudflare/polystella-core/providers";
import { describe, expect, it } from "vitest";

import { meteredTranslator } from "../src/translation/calls.js";

/** The naming from before the change, copied as it was: it read the message. */
function namedBefore(error: unknown): string {
  if (isOutputExhaustedError(error)) return "output_limit";
  if (!(error instanceof Error)) return "other";
  if (error.name === "ProviderTimeoutError") return "timeout";
  if ("_tag" in error && error._tag === "IncompleteReplyError") return "incomplete_reply";
  if (/^(?:3021|3036|3040): /.test(error.message)) return "http_429";
  const status = /^\[polystella\] [\w ]{1,40} request failed: (\d{3})\b/.exec(error.message)?.[1];
  return status === undefined ? "other" : `http_${status}`;
}

const STREAMING = "@cf/zai-org/glm-4.7-flash";
const PLAIN = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const chunk = frame({ choices: [{ index: 0, delta: { content: "Ol" }, finish_reason: null }] });
const sse = (...chunks: string[]) => new Response(chunks.join(""), { headers: { "Content-Type": "text/event-stream" } });
const dropped = (error: Error) => {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (sent) controller.error(error);
      else controller.enqueue(new TextEncoder().encode(chunk));
      sent = true;
    },
  });
};
const reported = (code: number) => ({ success: false, errors: [{ code, message: "nope" }] });

type Extra = { timeoutMs?: number; firstTokenTimeoutMs?: number };
const http = (fetchImpl: () => Promise<Response>, modelId = PLAIN, extra: Extra = {}) =>
  createWorkersAIHttpTranslator({ accountId: "a", apiToken: "t", modelId, maxTokens: 256, fetchImpl, ...extra });
const binding = (run: () => Promise<unknown>, modelId = PLAIN, extra: Extra = {}) =>
  createWorkersAIBindingTranslator({ modelId, maxTokens: 256, run, ...extra });
const anthropic = (fetchImpl: () => Promise<Response>, extra: Extra = {}) =>
  createAnthropicTranslator({ apiKey: "k", modelId: "claude-test", maxTokens: 256, fetchImpl, ...extra });
const status = (code: number) => async () => Response.json(reported(3040), { status: code });
const rejecting = (error: unknown) => () => Promise.reject(error);
const never = () => new Promise<never>(() => undefined);

const bindingMessages = ["3021: x", "3036: x", "3040: x", "3007: x", "3046: x", "5007: x", "5004: x", "30400: x", "no code"];
const statuses = [400, 401, 403, 404, 408, 413, 422, 425, 429, 500, 503, 529];
const cases: Array<[string, Translator]> = [
  ...statuses.map((code): [string, Translator] => [`Workers AI ${code}`, http(status(code))]),
  ...statuses.map((code): [string, Translator] => [`Anthropic ${code}`, anthropic(status(code))]),
  ...bindingMessages.flatMap((message): Array<[string, Translator]> => [
    [`binding ${message}`, binding(rejecting(new Error(message)))],
    [`binding stream ${message}`, binding(rejecting(new Error(message)), STREAMING)],
  ]),
  ["binding rejects a string", binding(rejecting("3040: x"))],
  ["errors inside a 200 reply", http(async () => Response.json(reported(3040)))],
  ["error frame over HTTP", http(async () => sse(chunk, frame(reported(3040))), STREAMING)],
  ["error frame over the binding", binding(async () => sse(chunk, frame(reported(3040))).body, STREAMING)],
  ["binding stream failing partway", binding(async () => dropped(new Error("3040: x")), STREAMING)],
  ["stream cut short", http(async () => sse(chunk), STREAMING)],
  ["network error", http(rejecting(new TypeError("fetch failed")))],
  ["timeout", binding(never, PLAIN, { timeoutMs: 5 })],
  ["stream timeout", binding(async () => new ReadableStream(), STREAMING, { firstTokenTimeoutMs: 5 })],
  ["output limit", anthropic(async () => Response.json({ content: [], stop_reason: "max_tokens" }))],
  ["unusable reply", anthropic(async () => Response.json({ content: [] }))],
  [
    "Anthropic error event",
    anthropic(async () => sse(frame({ type: "error", error: { type: "overloaded_error" } })), { firstTokenTimeoutMs: 1000 }),
  ],
];

describe("errors are named as before", () => {
  it.each(cases)("%s", async (_name, inner) => {
    let thrown: unknown;
    const watched: Translator = {
      modelId: inner.modelId,
      translate: (...args) =>
        inner.translate(...args).catch((error: unknown) => {
          thrown = error;
          throw error;
        }),
    };
    const left: unknown[] = [];
    const enter = async () => (outcome?: unknown) => void left.push(outcome);
    const scope = { enter, lastCallAt: Infinity, calls: [] as { modelId: string; error?: string | undefined }[], refused: new Map() };
    await expect(meteredTranslator(watched, "m", scope).translate("", "")).rejects.toThrow();
    const before = namedBefore(thrown);
    expect(scope.calls.map(({ error }) => error)).toEqual([before]);
    expect(left).toEqual([before === "http_429" ? "rate limited" : undefined]);
  });
});

it.each(["503 with the provider's words", null, 99, 600, 429.5, 200])(
  "never names an error after an unusable status: %s",
  async (status) => {
    const failing: Translator = {
      modelId: "m",
      translate: () => Promise.reject(Object.assign(new Error("x"), { providerError: { kind: "down", status } })),
    };
    const scope = {
      enter: async () => () => undefined,
      lastCallAt: Infinity,
      calls: [] as { modelId: string; error?: string | undefined }[],
      refused: new Map(),
    };
    await expect(meteredTranslator(failing, "m", scope).translate("", "")).rejects.toThrow();
    expect(scope.calls.map(({ error }) => error)).toEqual(["other"]);
  },
);
