import { describe, expect, expectTypeOf, it } from "vitest";

import { splitMarkdownText } from "../../src/adapters/index.js";
import {
  buildBatchPrompt,
  EMPTY_GLOSSARY,
  PermanentProviderError,
  translateBatch,
  translateSegments,
  type Segment,
  type TranslateBatchAttemptEvent,
} from "../../src/index.js";
import { markerReply, prefixReply, promptSegments, scriptedTranslator } from "../fixtures/engine/fakes.js";
import { LIGHTHOUSE_DOCUMENT_CONTEXT, MULTI_PARAGRAPH_TEXT, MULTI_PARAGRAPH_TRANSLATION } from "../fixtures/engine/text.js";

// Characterization: pins today's segment-path behaviour. A later change should flip an expectation here on purpose.

const locales = { sourceLocale: "en", targetLocale: "pt-PT" };
const base = { ...locales, glossary: EMPTY_GLOSSARY };
const paragraphs = MULTI_PARAGRAPH_TEXT.split("\n\n");
const translatedParagraphs = MULTI_PARAGRAPH_TRANSLATION.split("\n\n");
// A budget below any one segment puts every segment in a batch of its own.
const ONE_SEGMENT_PER_BATCH = { inputTokenBudget: 1 };

describe("plain text", () => {
  it("sends multi-paragraph text as one segment and keeps its paragraph breaks", async () => {
    const translator = scriptedTranslator([`${markerReply([["text", MULTI_PARAGRAPH_TRANSLATION]])}\n\n`]);
    const result = await translateSegments({ ...base, translator, segments: [{ id: "text", text: MULTI_PARAGRAPH_TEXT }] });

    expect(result).toMatchObject({ translations: new Map([["text", MULTI_PARAGRAPH_TRANSLATION]]), batchCount: 1 });
    expect(translator.calls[0]?.userPrompt.endsWith(`@@text@@\n${MULTI_PARAGRAPH_TEXT}`)).toBe(true);
  });

  it("accepts a one-segment reply that drops its marker line", async () => {
    const translator = scriptedTranslator([MULTI_PARAGRAPH_TRANSLATION]);
    const result = await translateSegments({ ...base, translator, segments: [{ id: "text", text: MULTI_PARAGRAPH_TEXT }] });
    expect(result.translations.get("text")).toBe(MULTI_PARAGRAPH_TRANSLATION);
  });

  it("splits text into one segment per paragraph, keeping a single line break inside its paragraph", async () => {
    const split = splitMarkdownText(MULTI_PARAGRAPH_TEXT);
    expect(split.segments).toEqual(paragraphs.map((text, index) => ({ id: `body:${index}`, text, markup: "markdown" })));

    const byParagraph = new Map(paragraphs.map((paragraph, index) => [paragraph, translatedParagraphs[index] ?? ""]));
    const translator = scriptedTranslator([
      ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, byParagraph.get(text) ?? ""])),
    ]);
    const result = await translateSegments({ ...base, translator, segments: split.segments });

    expect(result.batchCount).toBe(1);
    expect(split.apply(result.translations)).toBe(MULTI_PARAGRAPH_TRANSLATION);
  });
});

describe("context", () => {
  const segments: Segment[] = [
    { id: "a", text: "Visitors may climb the tower on Sundays." },
    { id: "b", text: "The bell rings twice an hour." },
  ];

  it("repeats the document context in every batch's system prompt and never sends it as a segment", async () => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({
      ...base,
      translator,
      segments,
      ...ONE_SEGMENT_PER_BATCH,
      documentContext: LIGHTHOUSE_DOCUMENT_CONTEXT,
    });

    expect(result.batchCount).toBe(2);
    for (const { systemPrompt, userPrompt } of translator.calls) {
      expect(systemPrompt).toContain(`\n\nDOCUMENT CONTEXT (`);
      expect(systemPrompt).toContain(`do not translate this block):\n${LIGHTHOUSE_DOCUMENT_CONTEXT}`);
      expect(userPrompt).not.toContain(LIGHTHOUSE_DOCUMENT_CONTEXT);
    }
  });

  it("selects preferred translations for terms that appear only in the document context", () => {
    const glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { lighthouse: "farol" } };
    const withContext = buildBatchPrompt({ ...locales, glossary, segments, documentContext: LIGHTHOUSE_DOCUMENT_CONTEXT });
    const withoutContext = buildBatchPrompt({ ...locales, glossary, segments });

    expect(withContext.systemPrompt).toContain("- lighthouse -> farol");
    expect(withContext.glossaryStats).toMatchObject({ sentTerms: 1 });
    expect(withoutContext.systemPrompt).not.toContain("lighthouse");
  });

  it("puts project context right after the role line", () => {
    const { systemPrompt } = buildBatchPrompt({ ...base, segments, context: "  A lighthouse museum website.  " });
    expect(systemPrompt.split("\n").slice(0, 3)).toEqual([
      "You are a professional translator.",
      "A lighthouse museum website.",
      "Translate from English (en) to European Portuguese (pt-PT).",
    ]);
  });

  it("sends a segment's hint as segment context in the system prompt, keyed by its id, leaving the user prompt as it was", () => {
    expectTypeOf<keyof Segment>().toEqualTypeOf<"id" | "text" | "markup" | "context" | "headingPath">();
    const hinted = { id: "a", text: "Open", context: "Button that opens the tower door." };
    const plain = { id: "a", text: "Open" };
    const withHint = buildBatchPrompt({ ...base, segments: [hinted] });
    const withoutHint = buildBatchPrompt({ ...base, segments: [plain] });

    expect(withHint.userPrompt).toBe(withoutHint.userPrompt);
    expect(withHint.systemPrompt).toContain('{\n  "a": "Button that opens the tower door."\n}');
    expect(withoutHint.systemPrompt).not.toContain("SEGMENT CONTEXT");
  });
});

describe("partial results and retries", () => {
  const segments: Segment[] = [
    { id: "a", text: "Visitors may climb the tower on Sundays." },
    { id: "b", text: "The bell rings twice an hour." },
  ];
  const fullReply = markerReply([
    ["a", "Os visitantes podem subir à torre aos domingos."],
    ["b", "O sino toca duas vezes por hora."],
  ]);
  const replyWithoutB = markerReply([["a", "Os visitantes podem subir à torre aos domingos."]]);

  it("fails the whole batch when the reply omits one segment, keeping nothing", async () => {
    const translator = scriptedTranslator([replyWithoutB]);
    await expect(translateBatch({ ...base, translator, segments })).rejects.toThrow(
      '[polystella] model omitted segment "b" from response. Response appears truncated after segment "a"',
    );
  });

  it("retries by resending every segment of the batch, including ones already answered", async () => {
    const translator = scriptedTranslator([replyWithoutB, fullReply]);
    const translations = await translateBatch({ ...base, translator, segments, maxRetries: 1 });

    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([
      ["a", "b"],
      ["a", "b"],
    ]);
    expect(translator.calls[1]?.systemPrompt).toBe(translator.calls[0]?.systemPrompt);
    expect([...translations.keys()]).toEqual(["a", "b"]);
  });

  it("rejects the whole document when a later batch fails, after the earlier batch succeeded", async () => {
    const translator = scriptedTranslator([prefixReply("PT:"), new Error("provider unavailable")]);
    // toEqual also checks that no partial translations ride on the error.
    await expect(translateSegments({ ...base, translator, segments, ...ONE_SEGMENT_PER_BATCH })).rejects.toEqual(
      new Error("provider unavailable"),
    );
    expect(translator.calls).toHaveLength(2);
  });

  it("spends maxRetries on the same translator and stops at once on a permanent error", async () => {
    const failing = scriptedTranslator([new Error("busy"), new Error("busy"), new Error("busy")]);
    await expect(translateBatch({ ...base, translator: failing, segments, maxRetries: 2 })).rejects.toThrow("busy");
    expect(failing.calls).toHaveLength(3);

    const denied = scriptedTranslator([new PermanentProviderError("denied"), fullReply]);
    await expect(translateBatch({ ...base, translator: denied, segments, maxRetries: 2 })).rejects.toBeInstanceOf(PermanentProviderError);
    expect(denied.calls).toHaveLength(1);
  });
});

describe("model attribution and usage", () => {
  it("returns each segment's model and attempts and the usage per model, and attempt events still carry them", async () => {
    const info = { finishReason: "stop", inputTokens: 40, outputTokens: 12 };
    const translator = scriptedTranslator([new Error("busy"), prefixReply("PT:")], { modelId: "test/primary", info });
    const events: TranslateBatchAttemptEvent[] = [];
    const result = await translateSegments({
      ...base,
      translator,
      segments: [{ id: "a", text: "Open" }],
      maxRetries: 1,
      onBatchAttempt: (event) => events.push(event),
    });

    expect(Object.keys(result).sort()).toEqual(["batchCount", "outcomes", "translations", "usage"]);
    expect(result.outcomes?.get("a")).toEqual({ status: "translated", translation: "PT:Open", modelId: "test/primary", attempts: 2 });
    expect(result.usage).toEqual(
      new Map([
        ["test/primary", { calls: 2, inputTokens: 80, cachedInputTokens: 0, outputTokens: 24, reasoningTokens: 0, unreportedCalls: 0 }],
      ]),
    );
    expect(
      events.map(({ attempt, totalAttempts, modelId, providerResponse, error }) => ({
        attempt,
        totalAttempts,
        modelId,
        providerResponse,
        error,
      })),
    ).toEqual([
      { attempt: 1, totalAttempts: 2, modelId: "test/primary", providerResponse: info, error: new Error("busy") },
      { attempt: 2, totalAttempts: 2, modelId: "test/primary", providerResponse: info, error: undefined },
    ]);
  });
});
