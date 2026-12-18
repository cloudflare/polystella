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

describe("Responses-style output items (not supported yet)", () => {
  const replies = [
    ["reasoning item first", RESPONSES_OUTPUT],
    ["message item first", RESPONSES_OUTPUT_MESSAGE_FIRST],
    ["cut off at the output limit", RESPONSES_OUTPUT_CUT_OFF],
  ] as const;

  it.each(replies)("Workers AI HTTP rejects the reply as an unexpected shape (%s) and reports no usage", async (_name, reply) => {
    const { error, reported } = await callOnce(httpTranslator(() => jsonResponse(workersAIEnvelope(reply))));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentProviderError);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(
        `[polystella] unexpected Workers AI response shape (model="${MODEL}"): none of result.response, result.choices[0].message.content, or choices[0].message.content held a usable string or object. Raw response was:\n{"success":true`,
      ),
    );
    expect(reported).toEqual([{}]);
  });

  it.each(replies)(
    "Workers AI binding returns the whole reply as JSON text (%s), which the marker parser then rejects",
    async (_name, reply) => {
      const translator = bindingTranslator(() => reply);
      expect(await callOnce(translator)).toEqual({ text: JSON.stringify(reply), reported: [{}] });
      await expect(translateBatch({ ...batchOptions, translator })).rejects.toThrow(
        '[polystella] no segment markers in the model response. Expected 1 markers of the form "@@<id>@@"',
      );
    },
  );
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

describe("streamed server-sent events (not supported yet)", () => {
  it("Workers AI HTTP fails to parse the event stream as JSON, before reporting anything", async () => {
    const { error, reported } = await callOnce(httpTranslator(() => sseResponse(CHAT_COMPLETION_SSE_CHUNKS)));
    expect(error).toBeInstanceOf(SyntaxError);
    expect(reported).toEqual([]);
  });

  it("Workers AI binding turns a returned stream into the text {}, which one-segment parsing accepts as the translation", async () => {
    const translator = bindingTranslator(() => byteStream(CHAT_COMPLETION_SSE_CHUNKS));
    expect(await callOnce(translator)).toEqual({ text: "{}", reported: [{}] });
    const translations = await translateBatch({ ...batchOptions, translator });
    expect([...translations]).toEqual([[NOTICE_SEGMENT.id, "{}"]]);
  });

  it("Anthropic fails to parse the event stream as JSON", async () => {
    const { error } = await callOnce(anthropicTranslator(() => sseResponse(ANTHROPIC_SSE_CHUNKS)));
    expect(error).toBeInstanceOf(SyntaxError);
  });
});

describe("request shapes", () => {
  it("Workers AI sends chat messages and max_tokens to every model, over HTTP and the binding", async () => {
    const run = vi.fn(async (_model: string, _input: WorkersAIInput) => CHAT_COMPLETION);
    await createWorkersAIBindingTranslator({ modelId: MODEL, maxTokens: MAX_TOKENS, params: { reasoning_effort: "none" }, run }).translate(
      "system",
      "user",
    );
    const fetchImpl = fakeFetch(() => jsonResponse(workersAIEnvelope(CHAT_COMPLETION)));
    await createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: MODEL,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    }).translate("system", "user");

    const messages = [
      { role: "system", content: "system" },
      { role: "user", content: "user" },
    ];
    expect(run.mock.calls[0]?.[1]).toEqual({ reasoning_effort: "none", messages, max_tokens: MAX_TOKENS });
    expect(JSON.parse(String(fetchImpl.requests[0]?.init?.body))).toEqual({ messages, max_tokens: MAX_TOKENS });
  });

  it.each(["max_completion_tokens", "stream", "prompt"])("Workers AI rejects params that set %s", (key) => {
    expect(() =>
      createWorkersAIBindingTranslator({ modelId: MODEL, maxTokens: MAX_TOKENS, params: { [key]: true }, run: async () => "" }),
    ).toThrow(`[polystella] Workers AI params cannot set "${key}"; PolyStella sets it`);
  });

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
