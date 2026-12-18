import { describe, expect, it, vi } from "vitest";

import { EMPTY_GLOSSARY, OutputExhaustedError, translateBatch, type ProviderResponseInfo, type Segment } from "../../src/index.js";
import {
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
  RESERVED_WORKERS_AI_PARAMS,
  workersAIParamsProblem,
  workersAIRequestParams,
  type WorkersAIInput,
} from "../../src/providers/workers-ai.js";
import { fakeFetch, jsonResponse, markerReply, promptSegments } from "../fixtures/engine/fakes.js";
import {
  CHAT_COMPLETION,
  NOTICE_REPLY,
  RESPONSES_OUTPUT,
  RESPONSES_OUTPUT_CUT_OFF,
  workersAIEnvelope,
} from "../fixtures/engine/provider-responses.js";

const MAX_TOKENS = 512;
const GPT_OSS = "@cf/openai/gpt-oss-120b";
const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const GLM = "@cf/zai-org/glm-4.7-flash";
const LLAMA = "@cf/meta/llama-4-scout-17b-16e-instruct";
const UNKNOWN = "@cf/example/unknown-model";

type Params = Readonly<Record<string, unknown>> | undefined;
type Reply = (input: WorkersAIInput) => unknown;

/** A translator over one transport, the inputs it sent, and each request exactly as it went out. */
interface Harness {
  translator: ReturnType<typeof createWorkersAIBindingTranslator>;
  inputs: WorkersAIInput[];
  sent: string[];
}

const transports: Array<[string, (modelId: string, reply: Reply, params?: Params) => Harness]> = [
  [
    "HTTP",
    (modelId, reply, params) => {
      const inputs: WorkersAIInput[] = [];
      const sent: string[] = [];
      const fetchImpl = fakeFetch(({ init }) => {
        sent.push(String(init?.body));
        const input = JSON.parse(String(init?.body)) as WorkersAIInput;
        inputs.push(input);
        return jsonResponse(workersAIEnvelope(reply(input)));
      });
      const translator = createWorkersAIHttpTranslator({
        accountId: "acct",
        apiToken: "token",
        modelId,
        maxTokens: MAX_TOKENS,
        params,
        fetchImpl,
      });
      return { translator, inputs, sent };
    },
  ],
  [
    "the binding",
    (modelId, reply, params) => {
      const inputs: WorkersAIInput[] = [];
      const sent: string[] = [];
      const run = async (_model: string, input: WorkersAIInput) => {
        sent.push(JSON.stringify(input));
        inputs.push(input);
        return reply(input);
      };
      return { translator: createWorkersAIBindingTranslator({ modelId, maxTokens: MAX_TOKENS, params, run }), inputs, sent };
    },
  ],
];

const messages = (system: string, user: string) => [
  { role: "system", content: system },
  { role: "user", content: user },
];
const userContent = (input: WorkersAIInput) => (input.input ?? input.messages)?.find(({ role }) => role === "user")?.content ?? "";
const sentIds = (input: WorkersAIInput) => promptSegments(userContent(input)).map(({ id }) => id);
const translated = (input: WorkersAIInput) => markerReply(promptSegments(userContent(input)).map(({ id, text }) => [id, `PT:${text}`]));

/** A Responses-format reply carrying `text` in its message item, placed before or after the reasoning item. */
function responsesReply(text: string, order: "reasoning first" | "message first" = "reasoning first") {
  const [reasoning, message] = RESPONSES_OUTPUT.output;
  const answer = { ...message, content: [{ type: "output_text", text, annotations: [] }] };
  return { ...RESPONSES_OUTPUT, output: order === "reasoning first" ? [reasoning, answer] : [answer, reasoning] };
}

const chatReply = (input: WorkersAIInput) => ({
  ...CHAT_COMPLETION,
  choices: [{ index: 0, message: { role: "assistant", content: translated(input) }, finish_reason: "stop" }],
});

const segments: Segment[] = [
  { id: "a", text: "Open daily." },
  { id: "b", text: "Closed on Mondays." },
  { id: "c", text: "Free entry." },
  { id: "d", text: "Guided tours at noon." },
];
const batch = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT", retryMinTimeoutMs: 0 };

describe.each(transports)("Workers AI model formats over %s", (_transport, harness) => {
  it.each(["reasoning first", "message first"] as const)(
    "sends GPT OSS a Responses-format request and reads the message item with its usage (%s)",
    async (order) => {
      const { translator, inputs } = harness(GPT_OSS, (input) => responsesReply(translated(input), order));
      const reported: Array<ProviderResponseInfo | undefined> = [];
      const translations = await translateBatch({
        ...batch,
        segments: segments.slice(0, 2),
        translator,
        onBatchAttempt: ({ providerResponse }) => reported.push(providerResponse),
      });

      expect(Object.keys(inputs[0] ?? {})).toEqual(["input", "max_output_tokens"]);
      expect(inputs[0]).toMatchObject({ input: messages(expect.any(String), expect.any(String)), max_output_tokens: MAX_TOKENS });
      expect([...translations]).toEqual([
        ["a", "PT:Open daily."],
        ["b", "PT:Closed on Mondays."],
      ]);
      expect(reported).toEqual([
        {
          finishReason: "completed",
          reasoningCharacters: 14,
          inputTokens: 120,
          cachedInputTokens: 0,
          outputTokens: 30,
          reasoningTokens: 12,
        },
      ]);
    },
  );

  it("splits a Responses-format reply cut off at max_output_tokens into two smaller requests, without resending it", async () => {
    const { translator, inputs } = harness(GPT_OSS, (input) =>
      sentIds(input).length > 2 ? RESPONSES_OUTPUT_CUT_OFF : responsesReply(translated(input)),
    );
    const translations = await translateBatch({ ...batch, segments, translator, maxRetries: 2 });

    expect(inputs.map(sentIds)).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
    ]);
    expect([...translations.keys()]).toEqual(["a", "b", "c", "d"]);
  });

  it("throws OutputExhaustedError for a Responses-format cut-off on its own", async () => {
    const { translator } = harness(GPT_OSS, () => RESPONSES_OUTPUT_CUT_OFF);
    const error: unknown = await translator.translate("system", "user").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutputExhaustedError);
    expect(error).toMatchObject({ modelId: GPT_OSS, maxTokens: MAX_TOKENS });
  });

  it("sends DeepSeek max_completion_tokens with thinking off, unless params choose its thinking", async () => {
    const plain = harness(DEEPSEEK, chatReply);
    const effort = harness(DEEPSEEK, chatReply, { reasoning_effort: "low" });
    const thinking = harness(DEEPSEEK, chatReply, { enable_thinking: true });
    for (const { translator } of [plain, effort, thinking]) await translator.translate("system", "user");

    expect(plain.inputs[0]).toEqual({ reasoning_effort: "none", messages: messages("system", "user"), max_completion_tokens: MAX_TOKENS });
    expect(effort.inputs[0]).toEqual({ reasoning_effort: "low", messages: messages("system", "user"), max_completion_tokens: MAX_TOKENS });
    expect(thinking.inputs[0]).toEqual({
      chat_template_kwargs: { enable_thinking: true },
      messages: messages("system", "user"),
      max_completion_tokens: MAX_TOKENS,
    });
  });

  it("sends GLM max_tokens with its thinking switch in chat_template_kwargs", async () => {
    const { translator, inputs } = harness(GLM, chatReply, { enable_thinking: false });
    expect(await translator.translate("system", "@@a@@\nHello")).toBe("@@a@@\nPT:Hello");
    expect(inputs[0]).toEqual({
      chat_template_kwargs: { enable_thinking: false },
      messages: messages("system", "@@a@@\nHello"),
      max_tokens: MAX_TOKENS,
    });
  });

  it("never sends Llama a JSON schema with the marker prompt, and refuses params that would add one", async () => {
    const { translator, inputs } = harness(LLAMA, chatReply);
    await translateBatch({ ...batch, segments: segments.slice(0, 1), translator });
    expect(inputs[0]).toEqual({
      messages: messages(expect.stringContaining("@@<segment-id>@@"), expect.stringContaining("@@a@@\nOpen daily.")),
      max_tokens: MAX_TOKENS,
    });
    for (const params of [
      { response_format: { type: "json_schema", json_schema: { type: "object" } } },
      { guided_json: { type: "object" } },
    ]) {
      expect(() => harness(LLAMA, chatReply, params)).toThrow(
        `[polystella] Workers AI params cannot set "${Object.keys(params)[0]}"; PolyStella sets it`,
      );
    }
  });

  it.each([UNKNOWN, "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b"])(
    "sends %s the generic request, byte for byte as before",
    async (modelId) => {
      const { translator, sent } = harness(modelId, chatReply, { temperature: 0.2, chat_template_kwargs: { clear_thinking: true } });
      await translator.translate("system", "user");
      expect(sent).toEqual([
        JSON.stringify({
          temperature: 0.2,
          chat_template_kwargs: { clear_thinking: true },
          messages: messages("system", "user"),
          max_tokens: MAX_TOKENS,
        }),
      ]);
    },
  );

  it.each([GPT_OSS, DEEPSEEK, GLM, LLAMA, UNKNOWN])("keeps every reserved param out of params for %s", (modelId) => {
    for (const key of RESERVED_WORKERS_AI_PARAMS) {
      expect(() => harness(modelId, chatReply, { [key]: 1 })).toThrow(
        `[polystella] Workers AI params cannot set "${key}"; PolyStella sets it`,
      );
    }
  });

  it.each([
    ["an empty output list", []],
    ["only a reasoning item", [RESPONSES_OUTPUT.output[0]]],
    ["a message item with no output_text part", [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no" }] }]],
  ])("fails with an unexpected-shape error, not empty text, for a Responses reply with %s", async (_name, output) => {
    const { translator } = harness(GPT_OSS, () => ({ ...RESPONSES_OUTPUT, output }));
    await expect(translator.translate("system", "user")).rejects.toThrow(/unexpected Workers AI (binding )?response/);
  });

  it("does not treat an incomplete Responses reply stopped for another reason as output exhaustion", async () => {
    const reply = { ...RESPONSES_OUTPUT, status: "incomplete", incomplete_details: { reason: "content_filter" } };
    const { translator } = harness(GPT_OSS, () => reply);
    const reported: Array<ProviderResponseInfo | undefined> = [];
    const text = await translator.translate("system", "user", undefined, (info) => reported.push(info));

    expect(text).toBe(NOTICE_REPLY);
    expect(reported[0]?.finishReason).toBe("content_filter");
  });

  it("still throws OutputExhaustedError for a chat reply cut off at the limit, even with a completed status field", async () => {
    const { translator } = harness(GPT_OSS, () => ({
      ...CHAT_COMPLETION,
      status: "completed",
      choices: [{ message: { content: "x" }, finish_reason: "length" }],
    }));
    await expect(translator.translate("system", "user")).rejects.toBeInstanceOf(OutputExhaustedError);
  });

  it("reports a chat reply's own finish reason and usage even when it also carries a Responses status", async () => {
    const { translator } = harness(LLAMA, (input) => ({ ...chatReply(input), status: "completed" }));
    const reported: Array<ProviderResponseInfo | undefined> = [];
    await translator.translate("system", "user", undefined, (info) => reported.push(info));
    expect(reported).toEqual([{ finishReason: "stop", inputTokens: 120, outputTokens: 18 }]);
  });

  it.each([
    ["kwargs on", { chat_template_kwargs: { enable_thinking: true } }, { chat_template_kwargs: { enable_thinking: true } }],
    [
      "kwargs off",
      { chat_template_kwargs: { enable_thinking: false } },
      { reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } },
    ],
    ["a top-level switch off", { enable_thinking: false }, { reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } }],
  ])("keeps DeepSeek's thinking off unless params turn it on (%s)", async (_name, params, expected) => {
    const { translator, inputs } = harness(DEEPSEEK, chatReply, params);
    await translator.translate("system", "user");
    expect(inputs[0]).toEqual({ ...expected, messages: messages("system", "user"), max_completion_tokens: MAX_TOKENS });
  });

  it("sends GPT OSS a reasoning_effort choice as reasoning.effort, which a Responses-format request reads", async () => {
    const { translator, inputs } = harness(GPT_OSS, (input) => responsesReply(translated(input)), {
      reasoning: { effort: "high", summary: "auto" },
      reasoning_effort: "low",
    });
    await translator.translate("system", "user");
    expect(inputs[0]).toEqual({
      reasoning: { effort: "low", summary: "auto" },
      input: messages("system", "user"),
      max_output_tokens: MAX_TOKENS,
    });
  });

  it("passes GPT OSS params through next to input and max_output_tokens", async () => {
    const { translator, inputs } = harness(GPT_OSS, (input) => responsesReply(translated(input)), {
      reasoning: { effort: "low" },
      temperature: 0.1,
    });
    await translator.translate("system", "user");
    expect(inputs[0]).toEqual({
      reasoning: { effort: "low" },
      temperature: 0.1,
      input: messages("system", "user"),
      max_output_tokens: MAX_TOKENS,
    });
  });
});

describe("Workers AI model formats", () => {
  it("joins every text part of a Responses-format message item and skips items of other types", async () => {
    const reply = {
      ...RESPONSES_OUTPUT,
      output: [
        { type: "function_call", id: "fc-test", name: "lookup", arguments: "{}" },
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "@@a@@\n" },
            { type: "refusal", refusal: "ignored" },
            { type: "output_text", text: "PT:Open daily." },
          ],
        },
        RESPONSES_OUTPUT.output[0],
      ],
    };
    const translator = createWorkersAIBindingTranslator({ modelId: GPT_OSS, maxTokens: MAX_TOKENS, run: async () => reply });
    expect(await translator.translate("system", "user")).toBe("@@a@@\nPT:Open daily.");
  });

  it("shows each family's thinking fields in the params it reports, and nothing extra without a model", () => {
    expect(workersAIRequestParams(undefined, DEEPSEEK)).toEqual({ reasoning_effort: "none" });
    expect(workersAIRequestParams({ enable_thinking: true }, DEEPSEEK)).toEqual({ chat_template_kwargs: { enable_thinking: true } });
    expect(workersAIRequestParams({ reasoning_effort: "medium" }, GPT_OSS)).toEqual({ reasoning: { effort: "medium" } });
    expect(workersAIRequestParams({ reasoning_effort: "medium" })).toEqual({ reasoning_effort: "medium" });
    expect(workersAIRequestParams(undefined)).toBeUndefined();
    expect(workersAIRequestParams(undefined, GLM)).toBeUndefined();
    expect(workersAIParamsProblem({ response_format: { type: "json_object" } })).toBe('cannot set "response_format"; PolyStella sets it');
  });

  it.each([
    ["a ReadableStream", () => new ReadableStream(), "ReadableStream"],
    ["a byte array", () => new TextEncoder().encode("{}"), "Uint8Array"],
    ["a Response", () => new Response("{}"), "Response"],
  ])("rejects %s from the binding with a clear error instead of treating it as text", async (_name, result, kind) => {
    const translator = createWorkersAIBindingTranslator({ modelId: GPT_OSS, maxTokens: MAX_TOKENS, run: async () => result() });
    await expect(translateBatch({ ...batch, segments: segments.slice(0, 1), translator, maxRetries: 0 })).rejects.toThrow(
      `[polystella] unexpected Workers AI binding response (model="${GPT_OSS}"): got a ${kind}, not a JSON reply. Streamed replies are not supported.`,
    );
  });

  it.each([
    ["null", null],
    ["a number", 42],
  ])("fails clearly when the binding returns %s", async (_name, result) => {
    const translator = createWorkersAIBindingTranslator({ modelId: GPT_OSS, maxTokens: MAX_TOKENS, run: async () => result });
    await expect(translator.translate("system", "user")).rejects.toThrow(
      `[polystella] unexpected Workers AI binding response shape (model="${GPT_OSS}")`,
    );
  });

  it("accepts a null-prototype plain object from the binding as JSON", async () => {
    const reply = Object.assign(Object.create(null) as Record<string, unknown>, responsesReply("@@a@@\nPT:Open daily."));
    const translator = createWorkersAIBindingTranslator({ modelId: GPT_OSS, maxTokens: MAX_TOKENS, run: async () => reply });
    expect(await translator.translate("system", "user")).toBe("@@a@@\nPT:Open daily.");
  });

  it("reads a Responses reply at the top level of the HTTP body, without the result envelope", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(responsesReply("@@a@@\nPT:Open daily.")));
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: GPT_OSS,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    });
    const reported: Array<ProviderResponseInfo | undefined> = [];
    expect(await translator.translate("system", "user", undefined, (info) => reported.push(info))).toBe("@@a@@\nPT:Open daily.");
    expect(reported[0]).toMatchObject({ finishReason: "completed", inputTokens: 120, outputTokens: 30 });
  });

  it("throws OutputExhaustedError for a cut-off Responses reply at the top level of the HTTP body", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(RESPONSES_OUTPUT_CUT_OFF));
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: GPT_OSS,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    });
    await expect(translator.translate("system", "user")).rejects.toBeInstanceOf(OutputExhaustedError);
  });

  it("aborts an in-flight GPT OSS HTTP request when cancelled", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const fetchImpl: typeof fetch = async (_url, init) =>
      await new Promise<Response>((_resolve, reject) => {
        requestSignal = init?.signal ?? undefined;
        requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason));
      });
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: GPT_OSS,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    });
    const pending = translateBatch({ ...batch, segments: segments.slice(0, 1), translator, signal: controller.signal });
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    expect(requestSignal?.aborted).toBe(true);
  });

  it("stops after a GPT OSS binding call when cancelled meanwhile, and makes no call when already cancelled", async () => {
    const controller = new AbortController();
    const run = vi.fn(async (_model: string, input: WorkersAIInput) => {
      controller.abort(new Error("cancelled"));
      return responsesReply(translated(input));
    });
    const translator = createWorkersAIBindingTranslator({ modelId: GPT_OSS, maxTokens: MAX_TOKENS, run });
    await expect(translateBatch({ ...batch, segments: segments.slice(0, 1), translator, signal: controller.signal })).rejects.toThrow(
      "cancelled",
    );
    await expect(translateBatch({ ...batch, segments: segments.slice(0, 1), translator, signal: controller.signal })).rejects.toThrow(
      "cancelled",
    );
    expect(run).toHaveBeenCalledOnce();
  });
});
