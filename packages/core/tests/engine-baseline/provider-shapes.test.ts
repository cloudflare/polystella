import { describe, expect, it, vi } from "vitest";

import {
  EMPTY_GLOSSARY,
  isOutputExhaustedError,
  OutputExhaustedError,
  PermanentProviderError,
  translateBatch,
  type ProviderResponseInfo,
  type Translator,
} from "../../src/index.js";
import { createAnthropicTranslator } from "../../src/providers/anthropic.js";
import { createWorkersAIBindingTranslator, createWorkersAIHttpTranslator, type WorkersAIInput } from "../../src/providers/workers-ai.js";
import { byteStream, fakeFetch, jsonResponse, sseResponse } from "../fixtures/engine/fakes.js";
import {
  ANTHROPIC_CUT_OFF,
  ANTHROPIC_MESSAGE,
  ANTHROPIC_MESSAGE_WITH_THINKING,
  ANTHROPIC_SSE_CHUNKS,
  CHAT_COMPLETION,
  CHAT_COMPLETION_CUT_OFF,
  CHAT_COMPLETION_SSE_CHUNKS,
  NOTICE_REPLY,
  NOTICE_SEGMENT,
  NOTICE_TRANSLATION,
  PARSED_OBJECT_RESPONSE,
  RESPONSES_OUTPUT,
  RESPONSES_OUTPUT_CUT_OFF,
  RESPONSES_OUTPUT_MESSAGE_FIRST,
  TEXT_RESPONSE,
  WORKERS_AI_ERROR_ENVELOPE,
  workersAIEnvelope,
} from "../fixtures/engine/provider-responses.js";

// Characterization: pins how each provider reply shape is handled today. A later change that adds
// support for a shape should flip its expectation here on purpose.

const MODEL = "test/model";
const MAX_TOKENS = 512;
const OUT_OF_TOKENS = `[polystella] model ran out of output tokens (model="${MODEL}", max_tokens=${MAX_TOKENS}). Raise the output token limit, translate less text per request, or use a model without long reasoning.`;

const httpTranslator = (respond: () => Response) =>
  createWorkersAIHttpTranslator({
    accountId: "acct",
    apiToken: "token",
    modelId: MODEL,
    maxTokens: MAX_TOKENS,
    fetchImpl: fakeFetch(respond),
  });
const bindingTranslator = (reply: () => unknown) =>
  createWorkersAIBindingTranslator({ modelId: MODEL, maxTokens: MAX_TOKENS, run: async () => reply() });
const anthropicTranslator = (respond: () => Response) =>
  createAnthropicTranslator({ apiKey: "key", modelId: MODEL, maxTokens: MAX_TOKENS, fetchImpl: fakeFetch(respond) });

/** What one `translate` call produced: the text or the error, and what the provider reported before the check. */
async function callOnce(translator: Translator): Promise<{ text?: string; error?: unknown; reported: ProviderResponseInfo[] }> {
  const reported: ProviderResponseInfo[] = [];
  try {
    return { text: await translator.translate("system", "user", undefined, (info) => reported.push(info)), reported };
  } catch (error) {
    return { error, reported };
  }
}

const batchOptions = { segments: [NOTICE_SEGMENT], glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const chatInfo = { finishReason: "stop", reasoningCharacters: 14, inputTokens: 120, outputTokens: 18 };

describe("supported reply shapes", () => {
  it.each([
    [
      "Workers AI HTTP: chat completion in the result envelope",
      () => httpTranslator(() => jsonResponse(workersAIEnvelope(CHAT_COMPLETION))),
      chatInfo,
    ],
    ["Workers AI HTTP: chat completion without an envelope", () => httpTranslator(() => jsonResponse(CHAT_COMPLETION)), chatInfo],
    [
      "Workers AI HTTP: text response",
      () => httpTranslator(() => jsonResponse(workersAIEnvelope(TEXT_RESPONSE))),
      { inputTokens: 120, outputTokens: 18 },
    ],
    ["Workers AI binding: chat completion", () => bindingTranslator(() => CHAT_COMPLETION), chatInfo],
    ["Workers AI binding: text response", () => bindingTranslator(() => TEXT_RESPONSE), { inputTokens: 120, outputTokens: 18 }],
    ["Workers AI binding: plain string", () => bindingTranslator(() => NOTICE_REPLY), {}],
    [
      "Anthropic: message",
      () => anthropicTranslator(() => jsonResponse(ANTHROPIC_MESSAGE)),
      { finishReason: "end_turn", inputTokens: 120, outputTokens: 20 },
    ],
    [
      "Anthropic: text after a thinking block",
      () => anthropicTranslator(() => jsonResponse(ANTHROPIC_MESSAGE_WITH_THINKING)),
      { finishReason: "end_turn", inputTokens: 120, outputTokens: 20 },
    ],
  ])("%s returns the reply text and reports usage", async (_name, create, info) => {
    expect(await callOnce(create())).toEqual({ text: NOTICE_REPLY, reported: [info] });
  });

  it("returns a parsed JSON-mode object as JSON text", async () => {
    const expected = JSON.stringify(PARSED_OBJECT_RESPONSE.response);
    expect((await callOnce(httpTranslator(() => jsonResponse(workersAIEnvelope(PARSED_OBJECT_RESPONSE))))).text).toBe(expected);
    expect((await callOnce(bindingTranslator(() => PARSED_OBJECT_RESPONSE))).text).toBe(expected);
  });

  it("parses a supported reply into the segment's translation", async () => {
    const translations = await translateBatch({ ...batchOptions, translator: bindingTranslator(() => CHAT_COMPLETION) });
    expect([...translations]).toEqual([[NOTICE_SEGMENT.id, NOTICE_TRANSLATION]]);
  });

  it("rejects a Workers AI error envelope with a retriable error", async () => {
    const { error } = await callOnce(httpTranslator(() => jsonResponse(WORKERS_AI_ERROR_ENVELOPE)));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentProviderError);
    expect(error).toHaveProperty("message", '[polystella] Workers AI returned errors: [{"code":5006,"message":"invented input error"}]');
  });
});

describe("Responses-style output items", () => {
  const responsesInfo = {
    finishReason: "completed",
    reasoningCharacters: 14,
    inputTokens: 120,
    cachedInputTokens: 0,
    outputTokens: 30,
    reasoningTokens: 12,
  };

  it.each([
    ["Workers AI HTTP", "reasoning item first", () => httpTranslator(() => jsonResponse(workersAIEnvelope(RESPONSES_OUTPUT)))],
    ["Workers AI HTTP", "message item first", () => httpTranslator(() => jsonResponse(workersAIEnvelope(RESPONSES_OUTPUT_MESSAGE_FIRST)))],
    ["Workers AI binding", "reasoning item first", () => bindingTranslator(() => RESPONSES_OUTPUT)],
    ["Workers AI binding", "message item first", () => bindingTranslator(() => RESPONSES_OUTPUT_MESSAGE_FIRST)],
  ])("%s returns the message item's text and reports usage (%s)", async (_transport, _order, create) => {
    expect(await callOnce(create())).toEqual({ text: NOTICE_REPLY, reported: [responsesInfo] });
  });

  it("parses the message item into the segment's translation", async () => {
    const translations = await translateBatch({ ...batchOptions, translator: bindingTranslator(() => RESPONSES_OUTPUT) });
    expect([...translations]).toEqual([[NOTICE_SEGMENT.id, NOTICE_TRANSLATION]]);
  });
});

describe("replies cut off at the output token limit", () => {
  const expectOutputExhausted = (error: unknown) => {
    expect(error).toBeInstanceOf(OutputExhaustedError);
    expect(isOutputExhaustedError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(PermanentProviderError);
    expect(error).toMatchObject({ message: OUT_OF_TOKENS, modelId: MODEL, maxTokens: MAX_TOKENS, segmentId: undefined });
  };

  it.each([
    ["Workers AI HTTP", () => httpTranslator(() => jsonResponse(workersAIEnvelope(CHAT_COMPLETION_CUT_OFF)))],
    ["Workers AI HTTP without an envelope", () => httpTranslator(() => jsonResponse(CHAT_COMPLETION_CUT_OFF))],
    ["Workers AI binding", () => bindingTranslator(() => CHAT_COMPLETION_CUT_OFF)],
  ])("%s throws OutputExhaustedError after reporting finish_reason length", async (_name, create) => {
    const { error, reported } = await callOnce(create());
    expectOutputExhausted(error);
    expect(reported).toEqual([{ finishReason: "length", inputTokens: 120, outputTokens: 64 }]);
  });

  it.each([
    ["Workers AI HTTP", () => httpTranslator(() => jsonResponse(workersAIEnvelope(RESPONSES_OUTPUT_CUT_OFF)))],
    ["Workers AI binding", () => bindingTranslator(() => RESPONSES_OUTPUT_CUT_OFF)],
  ])("%s throws OutputExhaustedError after reporting a Responses-style max_output_tokens stop", async (_name, create) => {
    const { error, reported } = await callOnce(create());
    expectOutputExhausted(error);
    expect(reported).toEqual([
      {
        finishReason: "max_output_tokens",
        reasoningCharacters: 14,
        inputTokens: 120,
        cachedInputTokens: 0,
        outputTokens: 64,
        reasoningTokens: 12,
      },
    ]);
  });

  it("Anthropic throws OutputExhaustedError after reporting stop_reason max_tokens", async () => {
    const { error, reported } = await callOnce(anthropicTranslator(() => jsonResponse(ANTHROPIC_CUT_OFF)));
    expectOutputExhausted(error);
    expect(reported).toEqual([{ finishReason: "max_tokens", inputTokens: 120, outputTokens: 8 }]);
  });

  it("translateBatch never resends the cut-off request: one segment stops at once with an error naming it", async () => {
    const run = vi.fn(async (_model: string, _input: WorkersAIInput) => CHAT_COMPLETION_CUT_OFF);
    const translator = createWorkersAIBindingTranslator({ modelId: MODEL, maxTokens: MAX_TOKENS, run });
    const error: unknown = await translateBatch({ ...batchOptions, translator, maxRetries: 2 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutputExhaustedError);
    expect(error).toMatchObject({
      message: `[polystella] model ran out of output tokens on segment "notice" alone (model="${MODEL}", max_tokens=${MAX_TOKENS}). Raise the output token limit, shorten the text, or use a model without long reasoning.`,
      segmentId: "notice",
      cause: expect.any(OutputExhaustedError),
    });
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("streamed server-sent events", () => {
  it("Workers AI HTTP fails to parse an event stream it didn't ask for as JSON, before reporting anything", async () => {
    const { error, reported } = await callOnce(httpTranslator(() => sseResponse(CHAT_COMPLETION_SSE_CHUNKS)));
    expect(error).toBeInstanceOf(SyntaxError);
    expect(reported).toEqual([]);
  });

  it("Workers AI binding rejects a stream it didn't ask for with a clear error instead of accepting the text {}", async () => {
    const translator = bindingTranslator(() => byteStream(CHAT_COMPLETION_SSE_CHUNKS));
    const message = `[polystella] unexpected Workers AI binding response shape (model="${MODEL}"): got a ReadableStream, not a JSON reply. This request didn't ask for a stream.`;
    const { error } = await callOnce(translator);
    expect(error).toHaveProperty("message", message);
    await expect(translateBatch({ ...batchOptions, translator, maxRetries: 0 })).rejects.toThrow(message);
  });

  it("Workers AI collects a DeepSeek stream into the reply, with its finish reason and usage, over HTTP and the binding", async () => {
    const modelId = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
    const fetchImpl = fakeFetch(() => sseResponse(CHAT_COMPLETION_SSE_CHUNKS));
    const http = createWorkersAIHttpTranslator({ accountId: "acct", apiToken: "token", modelId, maxTokens: MAX_TOKENS, fetchImpl });
    const run = async () => byteStream(CHAT_COMPLETION_SSE_CHUNKS);
    const binding = createWorkersAIBindingTranslator({ modelId, maxTokens: MAX_TOKENS, run });
    for (const translator of [http, binding]) {
      expect(await callOnce(translator)).toEqual({
        text: NOTICE_REPLY,
        reported: [{ finishReason: "stop", inputTokens: 120, outputTokens: 18 }],
      });
    }
  });

  it("Anthropic fails to parse the event stream as JSON", async () => {
    const { error } = await callOnce(anthropicTranslator(() => sseResponse(ANTHROPIC_SSE_CHUNKS)));
    expect(error).toBeInstanceOf(SyntaxError);
  });
});

describe("request shapes", () => {
  const messages = [
    { role: "system", content: "system" },
    { role: "user", content: "user" },
  ];

  it.each([
    ["an unknown model", MODEL, { messages, max_tokens: MAX_TOKENS }],
    ["GLM", "@cf/zai-org/glm-5.3", { stream_options: { include_usage: true }, messages, max_tokens: MAX_TOKENS, stream: true }],
    ["Llama", "@cf/meta/llama-4-scout-17b-16e-instruct", { messages, max_tokens: MAX_TOKENS }],
    [
      "DeepSeek",
      "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      { stream_options: { include_usage: true }, reasoning_effort: "none", messages, max_completion_tokens: MAX_TOKENS, stream: true },
    ],
    ["GPT OSS", "@cf/openai/gpt-oss-120b", { messages, max_tokens: MAX_TOKENS }],
  ])("Workers AI sends %s the request its schema documents, over HTTP and the binding", async (_family, modelId, expected) => {
    const run = vi.fn(async (_model: string, _input: WorkersAIInput) => CHAT_COMPLETION);
    await createWorkersAIBindingTranslator({ modelId, maxTokens: MAX_TOKENS, run }).translate("system", "user");
    const fetchImpl = fakeFetch(() => jsonResponse(workersAIEnvelope(CHAT_COMPLETION)));
    await createWorkersAIHttpTranslator({ accountId: "acct", apiToken: "token", modelId, maxTokens: MAX_TOKENS, fetchImpl }).translate(
      "system",
      "user",
    );

    expect(run.mock.calls[0]?.[1]).toEqual(expected);
    expect(JSON.parse(String(fetchImpl.requests[0]?.init?.body))).toEqual(expected);
  });

  it.each(["max_completion_tokens", "stream", "prompt", "response_format", "guided_json"])(
    "Workers AI rejects params that set %s",
    (key) => {
      expect(() =>
        createWorkersAIBindingTranslator({ modelId: MODEL, maxTokens: MAX_TOKENS, params: { [key]: true }, run: async () => "" }),
      ).toThrow(`[polystella] Workers AI params cannot set "${key}"; PolyStella sets it`);
    },
  );

  it("Anthropic sends one user message with the system prompt and max_tokens, without streaming", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(ANTHROPIC_MESSAGE));
    await createAnthropicTranslator({ apiKey: "key", modelId: MODEL, maxTokens: MAX_TOKENS, fetchImpl }).translate("system", "user");
    expect(JSON.parse(String(fetchImpl.requests[0]?.init?.body))).toEqual({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system: "system",
      messages: [{ role: "user", content: "user" }],
    });
  });
});
