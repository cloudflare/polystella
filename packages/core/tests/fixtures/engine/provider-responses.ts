import type { Segment } from "../../../src/index.js";

/** The one segment every reply below answers, so a reply can also run through `translateBatch`. */
export const NOTICE_SEGMENT: Segment = { id: "notice", text: "The reading room opens at nine." };

export const NOTICE_TRANSLATION = "A sala de leitura abre às nove.";

export const NOTICE_REPLY = `@@notice@@\n${NOTICE_TRANSLATION}`;

const CUT_OFF_REPLY = "@@notice@@\nA sala de lei";

const CHAT_USAGE = { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 };

/** Chat completion: `choices[0].message.content` and prompt/completion usage, as chat models on Workers AI reply. */
export const CHAT_COMPLETION = {
  id: "chatcmpl-test",
  object: "chat.completion",
  choices: [
    { index: 0, message: { role: "assistant", content: NOTICE_REPLY, reasoning_content: "Keep it short." }, finish_reason: "stop" },
  ],
  usage: CHAT_USAGE,
};

/** A chat completion cut off at the output token limit. */
export const CHAT_COMPLETION_CUT_OFF = {
  ...CHAT_COMPLETION,
  choices: [{ index: 0, message: { role: "assistant", content: CUT_OFF_REPLY }, finish_reason: "length" }],
  usage: { prompt_tokens: 120, completion_tokens: 64, total_tokens: 184 },
};

/** `{ response }` text with usage, as text-generation models reply. */
export const TEXT_RESPONSE = { response: NOTICE_REPLY, usage: CHAT_USAGE };

/** `{ response }` holding an already parsed object, as a JSON-mode reply arrives. */
export const PARSED_OBJECT_RESPONSE = { response: { notice: NOTICE_TRANSLATION }, usage: CHAT_USAGE };

/** Responses-style reply: typed `output` items with the answer in the `message` item, and input/output usage. */
export const RESPONSES_OUTPUT = {
  id: "resp-test",
  object: "response",
  status: "completed",
  output: [
    { type: "reasoning", id: "rs-test", status: "completed", content: [{ type: "reasoning_text", text: "Keep it short." }] },
    {
      type: "message",
      id: "msg-test",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: NOTICE_REPLY, annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 120,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 30,
    output_tokens_details: { reasoning_tokens: 12 },
    total_tokens: 150,
  },
};

/** The same reply with the `message` item first: item order is not fixed. */
export const RESPONSES_OUTPUT_MESSAGE_FIRST = { ...RESPONSES_OUTPUT, output: [...RESPONSES_OUTPUT.output].reverse() };

/** A Responses-style reply cut off at the output token limit. */
export const RESPONSES_OUTPUT_CUT_OFF = {
  ...RESPONSES_OUTPUT,
  status: "incomplete",
  incomplete_details: { reason: "max_output_tokens" },
  output: [
    RESPONSES_OUTPUT.output[0],
    {
      type: "message",
      id: "msg-test",
      role: "assistant",
      status: "incomplete",
      content: [{ type: "output_text", text: CUT_OFF_REPLY, annotations: [] }],
    },
  ],
  usage: { ...RESPONSES_OUTPUT.usage, output_tokens: 64, total_tokens: 184 },
};

/** Workers AI REST envelope around a model result. */
export function workersAIEnvelope(result: unknown): unknown {
  return { success: true, errors: [], messages: [], result };
}

export const WORKERS_AI_ERROR_ENVELOPE = {
  success: false,
  errors: [{ code: 5006, message: "invented input error" }],
  messages: [],
  result: null,
};

/** Anthropic Messages reply. */
export const ANTHROPIC_MESSAGE = {
  id: "msg-test",
  type: "message",
  role: "assistant",
  model: "claude-test",
  content: [{ type: "text", text: NOTICE_REPLY }],
  stop_reason: "end_turn",
  usage: { input_tokens: 120, output_tokens: 20 },
};

/** An Anthropic reply whose text block follows a thinking block. */
export const ANTHROPIC_MESSAGE_WITH_THINKING = {
  ...ANTHROPIC_MESSAGE,
  content: [{ type: "thinking", thinking: "Keep it short.", signature: "signature-test" }, ...ANTHROPIC_MESSAGE.content],
};

/** An Anthropic reply cut off at the output token limit. */
export const ANTHROPIC_CUT_OFF = {
  ...ANTHROPIC_MESSAGE,
  content: [{ type: "text", text: "@@notice@@\nA sala" }],
  stop_reason: "max_tokens",
  usage: { input_tokens: 120, output_tokens: 8 },
};

const sseFrame = (data: unknown, event?: string): string =>
  `${event === undefined ? "" : `event: ${event}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

/** Cuts `stream` into network chunks at `offsets`, so frames arrive split mid-line. */
const chunksAt = (stream: string, offsets: readonly number[]): string[] =>
  [0, ...offsets].map((start, index) => stream.slice(start, offsets[index]));

const chunk = (choice: unknown, usage?: unknown) => ({
  id: "chatcmpl-test",
  object: "chat.completion.chunk",
  choices: choice === undefined ? [] : [choice],
  ...(usage === undefined ? {} : { usage }),
});

/** A chat completion streamed as server-sent events, in network chunks that cut frames mid-line. */
export const CHAT_COMPLETION_SSE_CHUNKS = chunksAt(
  [
    sseFrame(chunk({ index: 0, delta: { role: "assistant", content: "@@notice@@\nA sala " } })),
    sseFrame(chunk({ index: 0, delta: { content: "de leitura abre às nove." }, finish_reason: "stop" })),
    sseFrame(chunk(undefined, CHAT_USAGE)),
    sseFrame("[DONE]"),
  ].join(""),
  [50, 150],
);

/** An Anthropic Messages reply streamed as named server-sent events, in chunks that cut frames mid-line. */
export const ANTHROPIC_SSE_CHUNKS = chunksAt(
  [
    sseFrame(
      {
        type: "message_start",
        message: { ...ANTHROPIC_MESSAGE, content: [], stop_reason: null, usage: { input_tokens: 120, output_tokens: 1 } },
      },
      "message_start",
    ),
    sseFrame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start"),
    sseFrame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "@@notice@@\nA sala " } }, "content_block_delta"),
    sseFrame(
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "de leitura abre às nove." } },
      "content_block_delta",
    ),
    sseFrame({ type: "content_block_stop", index: 0 }, "content_block_stop"),
    sseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } }, "message_delta"),
    sseFrame({ type: "message_stop" }, "message_stop"),
  ].join(""),
  [80, 400],
);
