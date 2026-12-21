import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EMPTY_GLOSSARY,
  isModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  translateBatch,
  type ProviderResponseInfo,
  type Translator,
} from "../../src/index.js";
import { createAnthropicTranslator, type AnthropicTranslatorOptions } from "../../src/providers/anthropic.js";
import { modelAcceptsTemperature } from "../../src/providers/index.js";
import {
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
  ProviderTimeoutError,
  type WorkersAIInput,
} from "../../src/providers/workers-ai.js";
import { byteStream, fakeFetch, jsonResponse, sseResponse } from "../fixtures/engine/fakes.js";
import { CHAT_COMPLETION, workersAIEnvelope } from "../fixtures/engine/provider-responses.js";

const MAX_TOKENS = 512;
const OLDER_CLAUDE = "claude-sonnet-4-6";
const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const LLAMA = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const ANTHROPIC_MESSAGE = { content: [{ type: "text", text: "@@a@@\nOlá" }], stop_reason: "end_turn" };

const event = (data: Record<string, unknown>): string => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;
const MESSAGE_START = event({
  type: "message_start",
  message: {
    id: "msg_test",
    type: "message",
    role: "assistant",
    content: [],
    stop_reason: null,
    usage: { input_tokens: 25, output_tokens: 1 },
  },
});
const BLOCK_START = event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
const PING = event({ type: "ping" });
const textDelta = (text: string): string => event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
const messageDelta = (stopReason: string): string =>
  event({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 15 } });
const MESSAGE_STOP = event({ type: "message_stop" });

function anthropic(respond: () => Response, options: Partial<AnthropicTranslatorOptions> = {}) {
  const fetchImpl = fakeFetch(respond);
  const translator = createAnthropicTranslator({ apiKey: "KEY", modelId: OLDER_CLAUDE, maxTokens: MAX_TOKENS, fetchImpl, ...options });
  const body = (index = 0): unknown => JSON.parse(String(fetchImpl.requests[index]?.init?.body));
  return { translator, fetchImpl, body };
}

/** A stream the test feeds by hand. */
function liveStream() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start: (started) => {
      controller = started;
    },
    cancel: () => {
      state.cancelled = true;
    },
  });
  return {
    stream,
    state,
    send: (data: string) => controller?.enqueue(encoder.encode(data)),
    error: (reason: unknown) => controller?.error(reason),
  };
}

async function settle(translator: Translator, signal?: AbortSignal) {
  const reported: ProviderResponseInfo[] = [];
  const result = translator
    .translate("system", "@@a@@\nHello", signal, (info) => reported.push(info))
    .then(
      (text) => ({ text }),
      (error: unknown) => ({ error }),
    );
  return { result, reported };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("modelAcceptsTemperature", () => {
  it.each([
    ["claude-3-5-sonnet-latest", true],
    ["claude-3-opus-20240229", true],
    ["claude-sonnet-4-20250514", true],
    ["claude-opus-4-1-20250805", true],
    ["claude-sonnet-4-5-20250929", true],
    ["claude-haiku-4-5", true],
    ["claude-opus-4-6", true],
    ["claude-sonnet-4-6", true],
    ["claude-opus-4-7", false],
    ["claude-opus-5-5", false],
    ["claude-sonnet-5-5", false],
    ["claude-haiku-5-5", false],
    ["claude-mythos-preview", false],
    ["claude-some-future-model", false],
    [DEEPSEEK, true],
    ["@cf/openai/gpt-oss-120b", true],
    ["@cf/zai-org/glm-4.7-flash", true],
    [LLAMA, true],
  ])("%s → %s", (modelId, accepts) => {
    expect(modelAcceptsTemperature(modelId)).toBe(accepts);
  });
});

describe("temperature", () => {
  it("sends Anthropic's temperature in the body, and the same body as before without one", async () => {
    const set = anthropic(() => jsonResponse(ANTHROPIC_MESSAGE), { temperature: 0.2 });
    const unset = anthropic(() => jsonResponse(ANTHROPIC_MESSAGE));
    await set.translator.translate("system", "user");
    await unset.translator.translate("system", "user");

    const messages = [{ role: "user", content: "user" }];
    expect(set.body()).toEqual({ model: OLDER_CLAUDE, max_tokens: MAX_TOKENS, temperature: 0.2, system: "system", messages });
    expect(String(unset.fetchImpl.requests[0]?.init?.body)).toBe(
      JSON.stringify({ model: OLDER_CLAUDE, max_tokens: MAX_TOKENS, system: "system", messages }),
    );
  });

  it.each([
    ["HTTP", "http"],
    ["the binding", "binding"],
  ] as const)("sends Workers AI's temperature next to the token limit over %s", async (_name, transport) => {
    const inputs: WorkersAIInput[] = [];
    const run = async (_model: string, input: WorkersAIInput) => {
      inputs.push(input);
      return CHAT_COMPLETION;
    };
    const fetchImpl = fakeFetch(({ init }) => {
      inputs.push(JSON.parse(String(init?.body)) as WorkersAIInput);
      return jsonResponse(workersAIEnvelope(CHAT_COMPLETION));
    });
    for (const modelId of [LLAMA, DEEPSEEK]) {
      const options = { modelId, maxTokens: MAX_TOKENS, temperature: 0, stream: false };
      const translator =
        transport === "http"
          ? createWorkersAIHttpTranslator({ ...options, accountId: "acct", apiToken: "token", fetchImpl })
          : createWorkersAIBindingTranslator({ ...options, run });
      await translator.translate("system", "user");
    }
    const messages = [
      { role: "system", content: "system" },
      { role: "user", content: "user" },
    ];
    expect(inputs).toEqual([
      { messages, max_tokens: MAX_TOKENS, temperature: 0 },
      { reasoning_effort: "none", messages, max_completion_tokens: MAX_TOKENS, temperature: 0 },
    ]);
  });

  it("refuses a temperature for a model that rejects it with a permanent error, before any call", () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const create = () => createAnthropicTranslator({ apiKey: "KEY", modelId: "claude-opus-5-5", maxTokens: 10, temperature: 0, fetchImpl });
    expect(create).toThrow(PermanentProviderError);
    expect(create).toThrow(
      '[polystella] Anthropic model "claude-opus-5-5" does not accept a temperature; remove temperature for this model',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    // Without a temperature the same model works as before.
    expect(() => createAnthropicTranslator({ apiKey: "KEY", modelId: "claude-opus-5-5", maxTokens: 10, fetchImpl })).not.toThrow();
  });

  it("refuses a temperature outside the provider's range", () => {
    const create = (temperature: number) => () =>
      createAnthropicTranslator({ apiKey: "KEY", modelId: OLDER_CLAUDE, maxTokens: 10, temperature });
    expect(create(1.5)).toThrow("[polystella] Anthropic temperature must be a number from 0 to 1");
    expect(create(-0.1)).toThrow(PermanentProviderError);
    expect(create(1)).not.toThrow();
    const run = async () => CHAT_COMPLETION;
    for (const temperature of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createWorkersAIBindingTranslator({ modelId: LLAMA, maxTokens: 10, temperature, run })).toThrow(
        "[polystella] Workers AI temperature must be a number 0 or more",
      );
    }
  });
});

describe("Workers AI temperature on a streamed reply", () => {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "@@a@@\nOlá" }, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");

  it.each(["http", "binding"] as const)("sends temperature only when set, next to stream: true, over %s", async (transport) => {
    const inputs: WorkersAIInput[] = [];
    const run = async (_model: string, input: WorkersAIInput) => {
      inputs.push(input);
      return new Response(chunks).body;
    };
    const fetchImpl = fakeFetch(({ init }) => {
      inputs.push(JSON.parse(String(init?.body)) as WorkersAIInput);
      return sseResponse([chunks]);
    });
    for (const temperature of [0.4, undefined]) {
      const options = { modelId: DEEPSEEK, maxTokens: MAX_TOKENS, temperature };
      const translator =
        transport === "http"
          ? createWorkersAIHttpTranslator({ ...options, accountId: "acct", apiToken: "token", fetchImpl })
          : createWorkersAIBindingTranslator({ ...options, run });
      expect(await translator.translate("system", "user")).toBe("@@a@@\nOlá");
    }
    expect(inputs.map((input) => [input.stream, input.temperature])).toEqual([
      [true, 0.4],
      [true, undefined],
    ]);
    expect(inputs[1]).not.toHaveProperty("temperature");
  });

  it("refuses a bad temperature over HTTP too", () => {
    expect(() => createWorkersAIHttpTranslator({ accountId: "a", apiToken: "t", modelId: LLAMA, maxTokens: 10, temperature: -1 })).toThrow(
      PermanentProviderError,
    );
  });
});

describe("cache keys", () => {
  it("never see temperature or deadlines: the model id, the only provider value a cache key reads, stays as configured", () => {
    const settings = { temperature: 0.3, timeoutMs: 1_000, firstTokenTimeoutMs: 500, idleTimeoutMs: 200 };
    const run = async () => CHAT_COMPLETION;
    const translators = [
      createAnthropicTranslator({ apiKey: "KEY", modelId: OLDER_CLAUDE, maxTokens: 10, ...settings }),
      createWorkersAIHttpTranslator({ accountId: "a", apiToken: "t", modelId: DEEPSEEK, maxTokens: 10, ...settings }),
      createWorkersAIBindingTranslator({ modelId: LLAMA, maxTokens: 10, run, ...settings }),
    ];
    expect(translators.map(({ modelId }) => modelId)).toEqual([OLDER_CLAUDE, DEEPSEEK, LLAMA]);
  });
});

describe("Anthropic deadlines", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    // Every deadline is cleared once a request settles.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses a deadline that is not a positive number of milliseconds", () => {
    for (const name of ["timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"]) {
      expect(() => createAnthropicTranslator({ apiKey: "KEY", modelId: OLDER_CLAUDE, maxTokens: 10, [name]: 0 })).toThrow(
        `[polystella] Anthropic ${name} must be a positive number of milliseconds`,
      );
    }
  });

  it("stops waiting for a single reply after timeoutMs, aborting the request", async () => {
    let aborted = false;
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(init.signal?.reason);
          });
        }),
    );
    const translator = createAnthropicTranslator({ apiKey: "KEY", modelId: OLDER_CLAUDE, maxTokens: 10, timeoutMs: 20, fetchImpl });
    const error: unknown = await translator.translate("s", "u").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(aborted).toBe(true);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).not.toHaveProperty("stream");
  });

  it("streams once a first-token or idle deadline is set, and collects the events into one reply with its usage", async () => {
    const sse = [MESSAGE_START, BLOCK_START, PING, textDelta("@@a@@\n"), textDelta("Olá"), messageDelta("end_turn"), MESSAGE_STOP];
    for (const option of [{ firstTokenTimeoutMs: 5_000 }, { idleTimeoutMs: 5_000 }]) {
      const { translator, body } = anthropic(() => sseResponse(sse), { ...option, temperature: 0.5 });
      const { result, reported } = await settle(translator);
      expect(await result).toEqual({ text: "@@a@@\nOlá" });
      expect(reported).toEqual([{ finishReason: "end_turn", inputTokens: 25, outputTokens: 15 }]);
      expect(body()).toEqual({
        model: OLDER_CLAUDE,
        max_tokens: MAX_TOKENS,
        temperature: 0.5,
        system: "system",
        messages: [{ role: "user", content: "@@a@@\nHello" }],
        stream: true,
      });
    }
  });

  it("throws OutputExhaustedError for a stream that stops at the token limit", async () => {
    const sse = [MESSAGE_START, textDelta("@@a@@\nOl"), messageDelta("max_tokens"), MESSAGE_STOP];
    const { translator } = anthropic(() => sseResponse(sse), { idleTimeoutMs: 5_000 });
    const { error } = (await (await settle(translator)).result) as { error: unknown };
    expect(error).toBeInstanceOf(OutputExhaustedError);
  });

  it("never accepts a stream that ends before its stop reason, and fails on an error event", async () => {
    const early = anthropic(() => sseResponse([MESSAGE_START, textDelta("@@a@@\nOl"), MESSAGE_STOP]), { idleTimeoutMs: 5_000 });
    const failed = anthropic(
      () => sseResponse([MESSAGE_START, event({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })]),
      { idleTimeoutMs: 5_000 },
    );
    const earlyError = ((await (await settle(early.translator)).result) as { error: Error }).error;
    const failedError = ((await (await settle(failed.translator)).result) as { error: Error }).error;
    expect(earlyError.message).toBe(
      `[polystella] Anthropic stream ended before the model finished its reply (model="${OLDER_CLAUDE}"); the partial reply was not used`,
    );
    expect(failedError.message).toContain(`Anthropic stream reported an error (model="${OLDER_CLAUDE}"): {"type":"overloaded_error"`);
    expect(failedError).not.toBeInstanceOf(PermanentProviderError);
    expect(isModelUnavailableError(failedError.cause)).toBe(true);
  });

  it("does not call another stream error a model outage", async () => {
    const { translator } = anthropic(
      () => sseResponse([MESSAGE_START, event({ type: "error", error: { type: "api_error", message: "Internal" } })]),
      { idleTimeoutMs: 5_000 },
    );
    const error = ((await (await settle(translator)).result) as { error: Error }).error;
    expect(error.message).toContain("Anthropic stream reported an error");
    expect(error.cause).toBeUndefined();
  });

  it("reads a JSON reply to a streamed request like a single reply", async () => {
    const { translator } = anthropic(() => jsonResponse(ANTHROPIC_MESSAGE), { firstTokenTimeoutMs: 5_000 });
    expect(await (await settle(translator)).result).toEqual({ text: "@@a@@\nOlá" });
  });

  it("throws ProviderTimeoutError when no token comes before the first-token deadline, pings and message_start included", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const live = liveStream();
    const { translator } = anthropic(() => new Response(live.stream, { headers: { "Content-Type": "text/event-stream" } }), {
      firstTokenTimeoutMs: 1_000,
    });
    const { result } = await settle(translator);
    await vi.advanceTimersByTimeAsync(0);
    live.send(MESSAGE_START + BLOCK_START + PING);
    await vi.advanceTimersByTimeAsync(1_000);
    const { error } = (await result) as { error: unknown };
    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).toMatchObject({
      timeoutMs: 1_000,
      message: "[polystella] the model did not answer within 1 s: its streamed reply sent no token",
    });
    expect(live.state.cancelled).toBe(true);
  });

  it("throws ProviderTimeoutError when the reply stalls past the idle deadline, and under the total deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stalled = liveStream();
    const idle = anthropic(() => new Response(stalled.stream, { headers: { "Content-Type": "text/event-stream" } }), {
      idleTimeoutMs: 2_000,
    });
    const idleRun = await settle(idle.translator);
    await vi.advanceTimersByTimeAsync(0);
    stalled.send(MESSAGE_START + textDelta("@@a@@\n"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(((await idleRun.result) as { error: unknown }).error).toMatchObject({
      timeoutMs: 2_000,
      message: "[polystella] the model did not answer for 2 s: its streamed reply stalled",
    });

    const slow = liveStream();
    const total = anthropic(() => new Response(slow.stream, { headers: { "Content-Type": "text/event-stream" } }), {
      idleTimeoutMs: 2_000,
      timeoutMs: 3_000,
    });
    const totalRun = await settle(total.translator);
    await vi.advanceTimersByTimeAsync(0);
    for (let elapsed = 0; elapsed < 3_000; elapsed += 1_000) {
      slow.send(textDelta("x"));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(((await totalRun.result) as { error: unknown }).error).toMatchObject({ timeoutMs: 3_000 });
  });

  it("stops the stream and the request at once when the caller cancels", async () => {
    const live = liveStream();
    const { translator, fetchImpl } = anthropic(() => new Response(live.stream, { headers: { "Content-Type": "text/event-stream" } }), {
      firstTokenTimeoutMs: 60_000,
    });
    const controller = new AbortController();
    const { result } = await settle(translator, controller.signal);
    live.send(MESSAGE_START + textDelta("@@a@@\n"));
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("cancelled"));
    expect(((await result) as { error: Error }).error.message).toBe("cancelled");
    expect(live.state.cancelled).toBe(true);
    expect(fetchImpl.requests[0]?.init?.signal?.aborted).toBe(true);
  });

  it("joins text split across network chunks", async () => {
    const sse = [MESSAGE_START, textDelta("@@a@@\nOlá, mundo"), messageDelta("end_turn"), MESSAGE_STOP].join("");
    const chunks = Array.from(sse, (character) => character);
    const { translator } = anthropic(() => new Response(byteStream(chunks), { headers: { "Content-Type": "text/event-stream" } }), {
      idleTimeoutMs: 5_000,
    });
    expect(await (await settle(translator)).result).toEqual({ text: "@@a@@\nOlá, mundo" });
  });

  it("stops while still waiting for the first token, cancelling the stream and the request", async () => {
    const live = liveStream();
    const { translator, fetchImpl } = anthropic(() => new Response(live.stream, { headers: { "Content-Type": "text/event-stream" } }), {
      firstTokenTimeoutMs: 60_000,
    });
    const controller = new AbortController();
    const { result } = await settle(translator, controller.signal);
    live.send(MESSAGE_START + PING);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("cancelled early"));
    expect(((await result) as { error: Error }).error.message).toBe("cancelled early");
    expect(live.state.cancelled).toBe(true);
    expect(fetchImpl.requests[0]?.init?.signal?.aborted).toBe(true);
  });

  it("never calls the API when the signal is already aborted", async () => {
    const { translator, fetchImpl } = anthropic(() => sseResponse([]), { idleTimeoutMs: 5_000 });
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    expect(((await (await settle(translator, controller.signal)).result) as { error: Error }).error.message).toBe("stop");
    expect(fetchImpl.requests).toHaveLength(0);
  });

  it("fails as retriable when the connection closes or drops mid-reply with no stop reason", async () => {
    const closed = anthropic(() => sseResponse([MESSAGE_START, textDelta("@@a@@\nOl")]), { idleTimeoutMs: 5_000 });
    const live = liveStream();
    const dropped = anthropic(() => new Response(live.stream, { headers: { "Content-Type": "text/event-stream" } }), {
      idleTimeoutMs: 5_000,
    });
    const droppedRun = await settle(dropped.translator);
    live.send(MESSAGE_START + textDelta("@@a@@\nOl"));
    live.error(new TypeError("network connection lost"));
    for (const run of [await settle(closed.translator), droppedRun]) {
      const { error } = (await run.result) as { error: Error };
      expect(error.message).toContain("Anthropic stream ended before the model finished its reply");
      expect(error).not.toBeInstanceOf(PermanentProviderError);
    }
  });
});

describe("Anthropic stream overload with a fallback chain", () => {
  it("moves to the next model at once, as an overloaded HTTP reply does", async () => {
    const overloaded = anthropic(
      () => sseResponse([MESSAGE_START, event({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })]),
      { idleTimeoutMs: 5_000 },
    );
    const next: Translator = { modelId: "next-model", translate: async () => "@@a@@\nOlá" };
    const translations = await translateBatch({
      segments: [{ id: "a", text: "Hello" }],
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en",
      targetLocale: "pt-PT",
      translator: overloaded.translator,
      fallbackTranslators: [next],
      maxRetries: 2,
      retryMinTimeoutMs: 0,
    });
    expect([...translations]).toEqual([["a", "Olá"]]);
    expect(overloaded.fetchImpl.requests).toHaveLength(1);
  });
});
