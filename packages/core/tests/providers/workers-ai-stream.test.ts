import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EMPTY_GLOSSARY,
  OutputExhaustedError,
  PermanentProviderError,
  translateBatch,
  type ProviderResponseInfo,
  type Translator,
} from "../../src/index.js";
import {
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
  ProviderTimeoutError,
  type WorkersAIBindingTranslatorOptions,
  type WorkersAIInput,
} from "../../src/providers/workers-ai.js";
import { byteStream, jsonResponse, markerReply, promptSegments } from "../fixtures/engine/fakes.js";
import { CHAT_COMPLETION, NOTICE_REPLY, workersAIEnvelope } from "../fixtures/engine/provider-responses.js";

const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const GLM = "@cf/zai-org/glm-4.7-flash";
const MAX_TOKENS = 512;
const EARLY_END = `[polystella] Workers AI stream ended before the model finished its reply (model="${DEEPSEEK}"); the partial reply was not used`;

type StreamOptions = Partial<
  Pick<WorkersAIBindingTranslatorOptions, "params" | "stream" | "timeoutMs" | "firstTokenTimeoutMs" | "idleTimeoutMs">
>;
type Source = (input: WorkersAIInput) => unknown;

const frame = (data: unknown): string => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  frame({ object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finishReason }] });
const text = (content: string, finishReason: string | null = null): string => chunk({ content }, finishReason);
const USAGE_FRAME = frame({ object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 40, completion_tokens: 7 } });
const DONE = frame("[DONE]");

/** A stream the test feeds by hand, recording whether the reader cancelled it. */
function liveStream() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    stream,
    state,
    send: (data: string) => {
      if (!state.cancelled) controller?.enqueue(encoder.encode(data));
    },
    end: () => controller?.close(),
    drop: () => controller?.error(new TypeError("network connection lost")),
  };
}

/** `data` one byte per network chunk, so frames, CRLF pairs and multi-byte characters all arrive split. */
function oneBytePerChunk(data: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(data);
  return new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
}

interface Harness {
  translator: Translator;
  requests: WorkersAIInput[];
  /** The HTTP request's signal; the binding takes none. */
  signals: AbortSignal[];
}

const isStream = (value: unknown): value is ReadableStream => value instanceof ReadableStream;

const transports: Array<[string, (modelId: string, source: Source, options?: StreamOptions) => Harness]> = [
  [
    "HTTP",
    (modelId, source, options) => {
      const requests: WorkersAIInput[] = [];
      const signals: AbortSignal[] = [];
      const fetchImpl: typeof fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)) as WorkersAIInput);
        if (init?.signal) signals.push(init.signal);
        const reply = await source(requests.at(-1) as WorkersAIInput);
        return isStream(reply)
          ? new Response(reply, { headers: { "Content-Type": "text/event-stream" } })
          : jsonResponse(workersAIEnvelope(reply));
      };
      const translator = createWorkersAIHttpTranslator({
        accountId: "acct",
        apiToken: "token",
        modelId,
        maxTokens: MAX_TOKENS,
        fetchImpl,
        ...options,
      });
      return { translator, requests, signals };
    },
  ],
  [
    "the binding",
    (modelId, source, options) => {
      const requests: WorkersAIInput[] = [];
      const run = async (_model: string, input: WorkersAIInput) => {
        requests.push(input);
        return await source(input);
      };
      return { translator: createWorkersAIBindingTranslator({ modelId, maxTokens: MAX_TOKENS, run, ...options }), requests, signals: [] };
    },
  ],
];

async function translate(translator: Translator, signal?: AbortSignal) {
  const reported: ProviderResponseInfo[] = [];
  const result = translator
    .translate("system", "@@a@@\nHello", signal, (info) => reported.push(info))
    .then(
      (value) => ({ text: value }),
      (error: unknown) => ({ error }),
    );
  return { result, reported };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  // Every deadline is cleared once a request settles.
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe.each(transports)("Workers AI streamed replies over %s", (_transport, harness) => {
  it("joins the text deltas in order across split frames, CRLF line ends, comments and multi-line data", async () => {
    const sse = [
      ": keep-alive\r\n\r\n",
      chunk({ role: "assistant", content: "" }),
      text("@@a@@\n"),
      chunk({ reasoning_content: "Short and polite." }),
      text("Olá, "),
      'data: {"object":"chat.completion.chunk",\r\ndata: "choices":[{"index":0,"delta":{"content":"mundo"}}]}\r\n\r\n',
      text("!", "stop"),
      USAGE_FRAME,
      DONE,
    ].join("");
    const { translator } = harness(DEEPSEEK, () => oneBytePerChunk(sse));
    const { result, reported } = await translate(translator);

    expect(await result).toEqual({ text: "@@a@@\nOlá, mundo!" });
    expect(reported).toEqual([{ finishReason: "stop", reasoningCharacters: 17, inputTokens: 40, outputTokens: 7 }]);
  });

  it("asks DeepSeek and GLM for a streamed reply with usage, and sends exactly the single-reply request with stream: false", async () => {
    const streamed = harness(GLM, () => oneBytePerChunk(text("@@a@@\nOlá", "stop")), { params: { top_p: 0.9 } });
    const single = harness(GLM, () => CHAT_COMPLETION, { params: { top_p: 0.9 }, stream: false });
    await (
      await translate(streamed.translator)
    ).result;
    expect(await (await translate(single.translator)).result).toEqual({ text: NOTICE_REPLY });

    const messages = [
      { role: "system", content: "system" },
      { role: "user", content: "@@a@@\nHello" },
    ];
    expect(JSON.stringify(streamed.requests[0])).toBe(
      JSON.stringify({ stream_options: { include_usage: true }, top_p: 0.9, messages, max_tokens: MAX_TOKENS, stream: true }),
    );
    expect(JSON.stringify(single.requests[0])).toBe(JSON.stringify({ top_p: 0.9, messages, max_tokens: MAX_TOKENS }));
  });

  it("reads a JSON reply to a streamed request like any other reply, and reports its usage", async () => {
    const { translator } = harness(DEEPSEEK, () => CHAT_COMPLETION);
    const { result, reported } = await translate(translator);
    expect(await result).toEqual({ text: NOTICE_REPLY });
    expect(reported).toEqual([{ finishReason: "stop", reasoningCharacters: 14, inputTokens: 120, outputTokens: 18 }]);
  });

  it("keeps the single-reply request for a model outside the DeepSeek and GLM families, even with stream: true", async () => {
    const { translator, requests } = harness("@cf/meta/llama-3.3-70b-instruct-fp8-fast", () => CHAT_COMPLETION, { stream: true });
    expect(await (await translate(translator)).result).toEqual({ text: NOTICE_REPLY });
    expect(requests[0]).not.toHaveProperty("stream");
    expect(requests[0]).not.toHaveProperty("stream_options");
  });

  it("passes the error of a request that rejects through unchanged", async () => {
    const failure = new Error("upstream down");
    const { translator } = harness(DEEPSEEK, () => {
      throw failure;
    });
    expect(((await (await translate(translator)).result) as { error: unknown }).error).toBe(failure);
  });

  it("fails as retriable on a data frame that is not JSON, and cancels the source", async () => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const { result } = await translate(translator);
    live.send(text("@@a@@\nOl"));
    live.send("data: <html>502 Bad Gateway</html>\n\n");
    const { error } = (await result) as { error: Error };

    expect(error.message).toContain(`unexpected Workers AI stream frame (model="${DEEPSEEK}")\n<html>502`);
    expect(error).not.toBeInstanceOf(PermanentProviderError);
    expect(live.state.cancelled).toBe(true);
  });

  it("reads data lines without the space after the colon", async () => {
    const reply = 'data:{"choices":[{"index":0,"delta":{"content":"@@a@@\\nOlá"},"finish_reason":"stop"}]}\n\ndata:[DONE]\n\n';
    const { translator } = harness(DEEPSEEK, () => byteStream([reply]));
    expect(await (await translate(translator)).result).toEqual({ text: "@@a@@\nOlá" });
  });

  it("does not dispatch an event when its CRLF is split between chunks, and reads a lone CR as a line end", async () => {
    const sse = [
      'data: {"choices":[{"index":0,"delta":{"content":"ab"}}],\r',
      '\ndata: "usage_hint":null}\r',
      "\n\r",
      "\n",
      'data: {"choices":[{"index":0,"delta":{"content":"cd"}}]}\r\r',
      text("!", "stop"),
      DONE,
    ];
    const { translator } = harness(DEEPSEEK, () => byteStream(sse));
    expect(await (await translate(translator)).result).toEqual({ text: "abcd!" });
  });

  it("accepts a final event that has no closing blank line and carries the finish reason", async () => {
    const last = 'data: {"choices":[{"index":0,"delta":{"content":"!"},"finish_reason":"stop"}]}';
    const { translator } = harness(DEEPSEEK, () => byteStream([text("@@a@@\nOlá"), last]));
    const { result, reported } = await translate(translator);
    expect(await result).toEqual({ text: "@@a@@\nOlá!" });
    expect(reported).toEqual([{ finishReason: "stop" }]);
  });

  it("never uses reasoning as the translation when a stream answers only with reasoning", async () => {
    const sse = chunk({ reasoning_content: "Thinking " }) + chunk({ reasoning_content: "hard." }) + chunk({}, "stop") + USAGE_FRAME + DONE;
    const { translator } = harness(DEEPSEEK, () => oneBytePerChunk(sse));
    const { result, reported } = await translate(translator);

    expect(await result).toEqual({ text: "" });
    expect(reported).toEqual([{ finishReason: "stop", reasoningCharacters: 14, inputTokens: 40, outputTokens: 7 }]);
    const batch = translateBatch({
      segments: [{ id: "a", text: "Hello" }],
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en",
      targetLocale: "pt-PT",
      translator,
      maxRetries: 0,
    });
    await expect(batch).rejects.toThrow();
  });

  it("rejects with the cancellation, not the reply, when the caller aborts during the wait for usage", async () => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const controller = new AbortController();
    const { result } = await translate(translator, controller.signal);
    live.send(text("@@a@@\nOlá", "stop"));
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    const { error } = (await result) as { error: unknown };

    expect(error).toHaveProperty("name", "AbortError");
    expect(live.state.cancelled).toBe(true);
  });

  it.each([
    ["closes without a finish reason", (live: ReturnType<typeof liveStream>) => live.end()],
    [
      "sends [DONE] without a finish reason",
      (live: ReturnType<typeof liveStream>) => {
        live.send(DONE);
        live.end();
      },
    ],
    ["loses its connection", (live: ReturnType<typeof liveStream>) => live.drop()],
  ])("never accepts a stream that %s, and fails as retriable", async (_name, finish) => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const { result } = await translate(translator);
    live.send(text("@@a@@\nOlá, mun"));
    finish(live);
    const { error } = (await result) as { error: unknown };

    expect(error).toHaveProperty("message", EARLY_END);
    expect(error).not.toBeInstanceOf(PermanentProviderError);
    expect(error).not.toBeInstanceOf(OutputExhaustedError);
  });

  it("retries a stream that ended early, and accepts the complete one", async () => {
    let calls = 0;
    const { translator } = harness(DEEPSEEK, (input) => {
      calls += 1;
      const reply = markerReply(promptSegments(input.messages[1]?.content ?? "").map(({ id, text: source }) => [id, `PT:${source}`]));
      return oneBytePerChunk(calls === 1 ? text(reply) : text(reply, "stop"));
    });
    const segments = [{ id: "a", text: "Hello" }];
    const translations = await translateBatch({
      segments,
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en",
      targetLocale: "pt-PT",
      translator,
      maxRetries: 1,
    });

    expect(calls).toBe(2);
    expect(translations.get("a")).toBe("PT:Hello");
  });

  it("splits the batch when the stream stops at the length limit, through translateBatch", async () => {
    const requested: string[][] = [];
    const { translator } = harness(DEEPSEEK, (input) => {
      const prompted = promptSegments(input.messages[1]?.content ?? "");
      requested.push(prompted.map(({ id }) => id));
      if (prompted.length > 1) return oneBytePerChunk(text("@@a@@\nPT:Open", "length") + USAGE_FRAME + DONE);
      return oneBytePerChunk(text(markerReply(prompted.map(({ id, text: source }) => [id, `PT:${source}`])), "stop") + DONE);
    });
    const segments = [
      { id: "a", text: "Open daily." },
      { id: "b", text: "Closed on Sundays." },
    ];
    const translations = await translateBatch({
      segments,
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en",
      targetLocale: "pt-PT",
      translator,
      maxRetries: 2,
    });

    expect(requested).toEqual([["a", "b"], ["a"], ["b"]]);
    expect(Object.fromEntries(translations)).toEqual({ a: "PT:Open daily.", b: "PT:Closed on Sundays." });
  });

  it("throws OutputExhaustedError for a length finish, after reporting it", async () => {
    const { translator } = harness(DEEPSEEK, () => oneBytePerChunk(text("@@a@@\nOlá", "length") + USAGE_FRAME + DONE));
    const { result, reported } = await translate(translator);
    expect(((await result) as { error: unknown }).error).toBeInstanceOf(OutputExhaustedError);
    expect(reported).toEqual([{ finishReason: "length", inputTokens: 40, outputTokens: 7 }]);
  });

  it("fails when no token arrives before the first-token deadline, and stops the source", async () => {
    const live = liveStream();
    const { translator, signals } = harness(DEEPSEEK, () => live.stream);
    const { result } = await translate(translator);
    // A role-only chunk carries no token.
    live.send(chunk({ role: "assistant", content: "" }));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(live.state.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await result) as { error: unknown };

    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).toMatchObject({
      timeoutMs: 60_000,
      message: "[polystella] the model did not answer within 60 s: its streamed reply sent no token",
    });
    expect(live.state.cancelled).toBe(true);
    if (signals[0] !== undefined) expect(signals[0].aborted).toBe(true);
  });

  it("counts reasoning as tokens, and fails when the stream stalls past the idle deadline", async () => {
    const live = liveStream();
    const { translator, signals } = harness(DEEPSEEK, () => live.stream, { firstTokenTimeoutMs: 5_000, idleTimeoutMs: 2_000 });
    const { result } = await translate(translator);
    await vi.advanceTimersByTimeAsync(4_000);
    live.send(chunk({ reasoning_content: "Thinking." }));
    await vi.advanceTimersByTimeAsync(1_900);
    live.send(text("@@a@@\n"));
    await vi.advanceTimersByTimeAsync(2_000);
    const { error } = (await result) as { error: unknown };

    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).toMatchObject({ timeoutMs: 2_000, message: "[polystella] the model did not answer for 2 s: its streamed reply stalled" });
    expect(live.state.cancelled).toBe(true);
    if (signals[0] !== undefined) expect(signals[0].aborted).toBe(true);
  });

  it("fails at the total deadline even while tokens keep coming", async () => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream, { timeoutMs: 25_000 });
    const { result } = await translate(translator);
    for (let second = 0; second < 30; second += 1) {
      live.send(text("x"));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const { error } = (await result) as { error: unknown };

    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).toMatchObject({
      timeoutMs: 25_000,
      message: "[polystella] the model did not answer within 25 s: its streamed reply did not finish",
    });
    expect(live.state.cancelled).toBe(true);
  });

  it("keeps a finished reply when the total deadline passes while it waits for usage", async () => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream, { timeoutMs: 1_500 });
    const { result } = await translate(translator);
    await vi.advanceTimersByTimeAsync(1_000);
    live.send(text("@@a@@\nOlá", "stop"));
    await vi.advanceTimersByTimeAsync(600);

    expect(await result).toEqual({ text: "@@a@@\nOlá" });
    expect(live.state.cancelled).toBe(true);
  });

  it("gives a streamed reply 10 minutes in total by default", async () => {
    const live = liveStream();
    const { translator } = harness(GLM, () => live.stream);
    const { result } = await translate(translator);
    for (let elapsed = 0; elapsed < 600_000; elapsed += 20_000) {
      live.send(text("x"));
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(((await result) as { error: unknown }).error).toMatchObject({ timeoutMs: 600_000 });
  });

  it("stops at once on cancellation mid-stream, and cancels the source", async () => {
    const live = liveStream();
    const { translator, signals } = harness(DEEPSEEK, () => live.stream);
    const controller = new AbortController();
    const { result } = await translate(translator, controller.signal);
    live.send(text("@@a@@\nOlá"));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const { error } = (await result) as { error: unknown };

    expect(error).toHaveProperty("name", "AbortError");
    expect(live.state.cancelled).toBe(true);
    if (signals[0] !== undefined) expect(signals[0].aborted).toBe(true);
  });

  it("still stops on cancellation while a finished reply waits for usage", async () => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const controller = new AbortController();
    const { result } = await translate(translator, controller.signal);
    live.send(text("@@a@@\nOlá", "stop"));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const { error } = (await result) as { error: unknown };

    expect(error).toHaveProperty("name", "AbortError");
    expect(live.state.cancelled).toBe(true);
  });

  it("keeps each usage count's largest value across frames until [DONE], so a partial frame never shrinks it", async () => {
    const usage = (counts: Record<string, number>) => ({ object: "chat.completion.chunk", usage: counts });
    const sse = [
      frame({ ...usage({ prompt_tokens: 40, completion_tokens: 5 }), choices: [{ index: 0, delta: { content: "@@a@@\n" } }] }),
      frame({ ...usage({ completion_tokens: 2 }), choices: [{ index: 0, delta: { content: "Olá" }, finish_reason: "stop" }] }),
      frame({ ...usage({ completion_tokens: 7 }), choices: [] }),
      DONE,
    ].join("");
    const { translator } = harness(DEEPSEEK, () => oneBytePerChunk(sse));
    const { result, reported } = await translate(translator);

    expect(await result).toEqual({ text: "@@a@@\nOlá" });
    expect(reported).toEqual([{ finishReason: "stop", inputTokens: 40, outputTokens: 7 }]);
  });

  it("reports a count's valid value over a negative one in another frame, and leaves out a count that is only negative", async () => {
    const sse = [
      frame({ choices: [{ index: 0, delta: { content: "@@a@@\nOlá" } }], usage: { prompt_tokens: 40, completion_tokens: -1 } }),
      frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: -1, completion_tokens: -1 } }),
      DONE,
    ].join("");
    const { translator } = harness(DEEPSEEK, () => oneBytePerChunk(sse));
    const { result, reported } = await translate(translator);

    expect(await result).toEqual({ text: "@@a@@\nOlá" });
    expect(reported).toStrictEqual([{ finishReason: "stop", inputTokens: 40 }]);
  });

  it("keeps the usage sent with the finish reason when the stream then stays open", async () => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const { result, reported } = await translate(translator);
    live.send(
      frame({
        choices: [{ index: 0, delta: { content: "@@a@@\nOlá" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 7 },
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await result).toEqual({ text: "@@a@@\nOlá" });
    expect(reported[0]).toMatchObject({ inputTokens: 40, outputTokens: 7 });
    expect(live.state.cancelled).toBe(true);
  });

  it.each([
    ["stays open", (_live: ReturnType<typeof liveStream>) => vi.advanceTimersByTimeAsync(1_000)],
    ["closes", async (live: ReturnType<typeof liveStream>) => live.end()],
    ["loses its connection", async (live: ReturnType<typeof liveStream>) => live.drop()],
  ])("accepts a finished reply without usage when the stream then %s", async (_name, after) => {
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const { result, reported } = await translate(translator);
    live.send(text("@@a@@\nOlá", "stop"));
    await vi.advanceTimersByTimeAsync(0);
    await after(live);

    expect(await result).toEqual({ text: "@@a@@\nOlá" });
    expect(reported).toEqual([{ finishReason: "stop" }]);
  });

  it("keeps every deadline timer from holding the process open", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const live = liveStream();
    const { translator } = harness(DEEPSEEK, () => live.stream);
    const { result } = await translate(translator);
    live.send(text("@@a@@\nOlá"));
    await vi.advanceTimersByTimeAsync(10);
    const timers = setTimeoutSpy.mock.results.map(({ value }) => value as { hasRef(): boolean });
    live.send(text("", "stop") + USAGE_FRAME + DONE);
    await result;

    setTimeoutSpy.mockRestore();
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.every((timer) => !timer.hasRef())).toBe(true);
  });
});

describe("Workers AI HTTP errors for a streamed request", () => {
  it.each([
    [400, true],
    [401, true],
    [422, true],
    [429, false],
    [500, false],
  ])("maps HTTP %i to a permanent error: %s", async (status, permanent) => {
    const fetchImpl: typeof fetch = async () => jsonResponse({ success: false, errors: [{ code: 1, message: "nope" }] }, { status });
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: DEEPSEEK,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    });
    const { error } = (await (await translate(translator)).result) as { error: Error };

    expect(error.message).toContain(`request failed: ${status}`);
    expect(error instanceof PermanentProviderError).toBe(permanent);
  });
});

describe("Workers AI streamed request edge cases", () => {
  it.each(transports)("fails with the error a stream frame reports, over %s", async (_transport, harness) => {
    const sse = text("@@a@@\nOlá") + frame({ errors: [{ code: 3040, message: "Capacity temporarily exceeded" }] });
    const { translator } = harness(DEEPSEEK, () => oneBytePerChunk(sse));
    const { error } = (await (await translate(translator)).result) as { error: unknown };

    expect(error).toHaveProperty(
      "message",
      `[polystella] Workers AI stream reported an error (model="${DEEPSEEK}"): [{"code":3040,"message":"Capacity temporarily exceeded"}]`,
    );
    expect(error).not.toBeInstanceOf(PermanentProviderError);
  });

  it("gives a slow JSON reply to a streamed HTTP request the total deadline, not the first-token one", async () => {
    const live = liveStream();
    const fetchImpl: typeof fetch = async () => new Response(live.stream, { headers: { "Content-Type": "application/json" } });
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: DEEPSEEK,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    });
    const { result } = await translate(translator);
    await vi.advanceTimersByTimeAsync(90_000);
    live.send(JSON.stringify(workersAIEnvelope(CHAT_COMPLETION)));
    live.end();

    expect(await result).toEqual({ text: NOTICE_REPLY });
  });

  it.each([
    ["firstTokenTimeoutMs", { firstTokenTimeoutMs: 0 }],
    ["idleTimeoutMs", { idleTimeoutMs: Number.NaN }],
    ["timeoutMs", { timeoutMs: -1 }],
  ])("refuses a %s that isn't a positive number for a streamed reply", (name, options) => {
    expect(() => createWorkersAIBindingTranslator({ modelId: GLM, maxTokens: MAX_TOKENS, run: async () => "", ...options })).toThrow(
      `[polystella] Workers AI ${name} must be a positive number of milliseconds`,
    );
  });
});

describe("Workers AI binding streams", () => {
  it("cancels a stream the binding returns after the deadline already fired", async () => {
    const live = liveStream();
    let answer: ((value: unknown) => void) | undefined;
    const run = () => new Promise((resolve) => (answer = resolve));
    const translator = createWorkersAIBindingTranslator({ modelId: DEEPSEEK, maxTokens: MAX_TOKENS, run, firstTokenTimeoutMs: 1_000 });
    const { result } = await translate(translator);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(((await result) as { error: unknown }).error).toBeInstanceOf(ProviderTimeoutError);

    answer?.(live.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(live.state.cancelled).toBe(true);
  });

  it("never calls the binding when the signal is already aborted", async () => {
    const run = vi.fn(async () => oneBytePerChunk(text("x", "stop")));
    const translator = createWorkersAIBindingTranslator({ modelId: DEEPSEEK, maxTokens: MAX_TOKENS, run });
    await expect(translator.translate("system", "user", AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError");
    expect(run).not.toHaveBeenCalled();
  });
});
