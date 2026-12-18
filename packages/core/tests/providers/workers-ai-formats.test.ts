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
import { CHAT_COMPLETION, RESPONSES_OUTPUT, RESPONSES_OUTPUT_CUT_OFF, workersAIEnvelope } from "../fixtures/engine/provider-responses.js";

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

  it("shows DeepSeek's thinking default in the params it reports, and nothing extra without a model", () => {
    expect(workersAIRequestParams(undefined, DEEPSEEK)).toEqual({ reasoning_effort: "none" });
    expect(workersAIRequestParams({ chat_template_kwargs: { enable_thinking: false } }, DEEPSEEK)).toEqual({
      chat_template_kwargs: { enable_thinking: false },
    });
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
