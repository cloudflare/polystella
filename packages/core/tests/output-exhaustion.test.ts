import { describe, expect, it } from "vitest";

import { estimateInputTokens } from "../src/batch.js";
import { translateCatalogEntries } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  isOutputExhaustedError,
  OutputExhaustedError,
  PermanentProviderError,
  translateBatch,
  translateSegments,
  type Segment,
  type TranslateBatchAttemptEvent,
  type TranslateBatchRetryEvent,
} from "../src/index.js";
import { createAnthropicTranslator } from "../src/providers/anthropic.js";
import { createWorkersAIBindingTranslator, createWorkersAIHttpTranslator } from "../src/providers/workers-ai.js";
import { fakeFetch, jsonResponse, markerReply, prefixReply, promptSegments, scriptedTranslator } from "./fixtures/engine/fakes.js";
import {
  ANTHROPIC_CUT_OFF,
  ANTHROPIC_MESSAGE,
  CHAT_COMPLETION,
  CHAT_COMPLETION_CUT_OFF,
  workersAIEnvelope,
} from "./fixtures/engine/provider-responses.js";

const MODEL = "test/model";
const MAX_TOKENS = 512;
const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const segments: Segment[] = [
  { id: "a", text: "The lighthouse opens at nine." },
  { id: "b", text: "The keeper logs every ship." },
  { id: "c", text: "The bell rings twice an hour." },
  { id: "d", text: "Visitors may climb the tower." },
];
const ids = (list: ReadonlyArray<{ id: string }>) => list.map(({ id }) => id);
const exhausted = () => new OutputExhaustedError({ modelId: MODEL, maxTokens: MAX_TOKENS });
const requestIds = (translator: { calls: Array<{ userPrompt: string }> }) =>
  translator.calls.map(({ userPrompt }) => ids(promptSegments(userPrompt)));

/** A Workers AI binding whose replies stop at the output token limit whenever a request carries more than `fits` segments. */
function bindingThatFits(fits: number) {
  const requests: string[][] = [];
  const translator = createWorkersAIBindingTranslator({
    modelId: MODEL,
    maxTokens: MAX_TOKENS,
    run: async (_model, input) => {
      const sent = promptSegments(input.messages?.find(({ role }) => role === "user")?.content ?? "");
      requests.push(ids(sent));
      if (sent.length > fits) return CHAT_COMPLETION_CUT_OFF;
      const content = markerReply(sent.map(({ id, text }) => [id, `PT:${text}`]));
      return { ...CHAT_COMPLETION, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] };
    },
  });
  return { translator, requests };
}

describe("detection", () => {
  it.each([
    [
      "a Workers AI HTTP 500 whose body mentions max_tokens",
      () =>
        createWorkersAIHttpTranslator({
          accountId: "acct",
          apiToken: "token",
          modelId: MODEL,
          maxTokens: MAX_TOKENS,
          fetchImpl: fakeFetch(() => new Response("max_tokens exceeded: model ran out of output tokens", { status: 500 })),
        }),
    ],
    [
      "a Workers AI error envelope that mentions max tokens",
      () =>
        createWorkersAIHttpTranslator({
          accountId: "acct",
          apiToken: "token",
          modelId: MODEL,
          maxTokens: MAX_TOKENS,
          fetchImpl: fakeFetch(() =>
            jsonResponse({ success: false, errors: [{ code: 5021, message: "max tokens exceeded" }], messages: [], result: null }),
          ),
        }),
    ],
    [
      "a Workers AI binding failure that mentions max tokens",
      () =>
        createWorkersAIBindingTranslator({
          modelId: MODEL,
          maxTokens: MAX_TOKENS,
          run: async () => {
            throw new Error("[polystella] model ran out of output tokens: max_tokens reached");
          },
        }),
    ],
    [
      "an Anthropic 400 whose body mentions max_tokens",
      () =>
        createAnthropicTranslator({
          apiKey: "key",
          modelId: MODEL,
          maxTokens: MAX_TOKENS,
          fetchImpl: fakeFetch(() => new Response('{"error":{"message":"max_tokens: too large"}}', { status: 400 })),
        }),
    ],
  ])("does not treat %s as output exhaustion", async (_name, create) => {
    const error: unknown = await create()
      .translate("system", "user")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(isOutputExhaustedError(error)).toBe(false);
  });

  it("returns a complete reply whose text mentions max tokens", async () => {
    const content = "@@a@@\nO limite max_tokens acabou; ran out of output tokens.";
    const reply = { ...CHAT_COMPLETION, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] };
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: MODEL,
      maxTokens: MAX_TOKENS,
      fetchImpl: fakeFetch(() => jsonResponse(workersAIEnvelope(reply))),
    });
    expect(await translator.translate("system", "user")).toBe(content);
  });

  it("retries an error that only says it ran out of tokens like any failure, resending the whole batch", async () => {
    const lookalike = new Error(`[polystella] model ran out of output tokens (model="${MODEL}", max_tokens=${MAX_TOKENS}).`);
    const translator = scriptedTranslator([lookalike, prefixReply("PT:")]);
    const translations = await translateBatch({ ...base, translator, segments, maxRetries: 1 });
    expect(requestIds(translator)).toEqual([ids(segments), ids(segments)]);
    expect([...translations.keys()]).toEqual(ids(segments));
  });
});

describe("splitting on output exhaustion", () => {
  it("sends four segments that run out together as two smaller requests, in order, without resending the original", async () => {
    const { translator, requests } = bindingThatFits(2);
    const translations = await translateBatch({ ...base, translator, segments, maxRetries: 2 });

    expect(requests).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
    ]);
    expect([...translations]).toEqual(segments.map(({ id, text }) => [id, `PT:${text}`]));
  });

  it("stops with an error naming a segment that runs out on its own", async () => {
    const { translator, requests } = bindingThatFits(0);
    const error: unknown = await translateBatch({ ...base, translator, segments: segments.slice(0, 2), maxRetries: 5 }).catch(
      (caught: unknown) => caught,
    );

    expect(requests).toEqual([["a", "b"], ["a"]]);
    expect(error).toBeInstanceOf(OutputExhaustedError);
    expect(error).toMatchObject({ segmentId: "a", modelId: MODEL, maxTokens: MAX_TOKENS });
    expect(error).toHaveProperty("message", expect.stringContaining('ran out of output tokens on segment "a" alone'));
  });

  it("keeps group order when a split crosses groups", async () => {
    const heading1 = { id: "h1", text: "Opening hours" };
    const paragraph1 = { id: "p1", text: "The lighthouse opens at nine." };
    const heading2 = { id: "h2", text: "The bell" };
    const paragraph2 = { id: "p2", text: "It rings twice an hour." };
    const paragraph3 = { id: "p3", text: "The second ring is shorter." };
    const groups = [
      [heading1, paragraph1],
      [heading2, paragraph2, paragraph3],
    ];
    const { translator, requests } = bindingThatFits(2);
    const result = await translateSegments({ ...base, translator, segments: groups.flat(), groups, maxRetries: 4 });

    expect(requests).toEqual([["h1", "p1", "h2", "p2", "p3"], ["h1", "p1", "h2"], ["h1", "p1"], ["h2"], ["p2", "p3"]]);
    expect([...result.translations.keys()]).toEqual(["h1", "p1", "h2", "p2", "p3"]);
    expect(result.batchCount).toBe(1);
  });
});

describe("one attempt budget per batch", () => {
  it("never resets the budget for smaller requests", async () => {
    const tight = bindingThatFits(1);
    const tightError: unknown = await translateBatch({ ...base, translator: tight.translator, segments, maxRetries: 4 }).catch(
      (caught: unknown) => caught,
    );
    // Five calls: [a,b,c,d] → [a,b] → [a] → [b] → [c,d], which needs two more calls but has none left.
    expect(tight.requests).toEqual([["a", "b", "c", "d"], ["a", "b"], ["a"], ["b"], ["c", "d"]]);
    expect(tightError).toBeInstanceOf(OutputExhaustedError);
    expect(tightError).toHaveProperty("segmentId", undefined);

    const enough = bindingThatFits(1);
    const translations = await translateBatch({ ...base, translator: enough.translator, segments, maxRetries: 6 });
    expect(enough.requests).toHaveLength(7);
    expect([...translations.keys()]).toEqual(ids(segments));
  });

  it("does not split when the budget has no room for both halves", async () => {
    const { translator, requests } = bindingThatFits(2);
    await expect(translateBatch({ ...base, translator, segments, maxRetries: 1 })).rejects.toBeInstanceOf(OutputExhaustedError);
    expect(requests).toEqual([["a", "b", "c", "d"]]);
  });

  it("counts retries of other failures against the same budget and reports every attempt in order", async () => {
    const script = () => scriptedTranslator([exhausted(), new Error("busy"), prefixReply("PT:"), prefixReply("PT:")]);
    const attempts: TranslateBatchAttemptEvent[] = [];
    const retries: TranslateBatchRetryEvent[] = [];
    const enough = script();
    await translateBatch({
      ...base,
      translator: enough,
      segments,
      maxRetries: 3,
      onBatchAttempt: (event) => attempts.push(event),
      onRetry: (event) => retries.push(event),
    });

    expect(requestIds(enough)).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(attempts.map(({ attempt, totalAttempts, segments: sent }) => [attempt, totalAttempts, ids(sent)])).toEqual([
      [1, 4, ["a", "b", "c", "d"]],
      [2, 4, ["a", "b"]],
      [3, 4, ["a", "b"]],
      [4, 4, ["c", "d"]],
    ]);
    expect(retries.map(({ attempt, totalAttempts, error }) => [attempt, totalAttempts, error.message])).toEqual([
      [1, 4, exhausted().message],
      [2, 4, "busy"],
    ]);

    // One call fewer: the retry spent the call the second half needed.
    const short = script();
    await expect(translateBatch({ ...base, translator: short, segments, maxRetries: 2 })).rejects.toBeInstanceOf(OutputExhaustedError);
    expect(requestIds(short)).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["a", "b"],
    ]);
  });

  it("stops at once on a permanent error during recovery", async () => {
    const translator = scriptedTranslator([exhausted(), new PermanentProviderError("denied"), prefixReply("PT:")]);
    await expect(translateBatch({ ...base, translator, segments, maxRetries: 5 })).rejects.toBeInstanceOf(PermanentProviderError);
    expect(translator.calls).toHaveLength(2);
  });

  it("stops when cancelled during recovery", async () => {
    const controller = new AbortController();
    const translator = scriptedTranslator([
      exhausted(),
      (call) => {
        controller.abort(new Error("cancelled"));
        return prefixReply("PT:")(call);
      },
      prefixReply("PT:"),
    ]);
    await expect(translateBatch({ ...base, translator, segments, maxRetries: 5, signal: controller.signal })).rejects.toThrow("cancelled");
    expect(translator.calls).toHaveLength(2);
  });
});

describe("catalog fill", () => {
  const entries = [
    { key: "hours.open", source: "Opens at {{time}}" },
    { key: "hours.close", source: "Closes at {{time}}" },
    { key: "bell.label", source: "Bell" },
    { key: "tower.label", source: "Tower" },
  ];
  const catalogBase = { ...base, entries };

  it("splits on output exhaustion within the same budget as corrective retries", async () => {
    const dropsToken = (call: { userPrompt: string }) =>
      markerReply(promptSegments(call.userPrompt).map(({ id, text }) => [id, id === "catalog:1" ? "Fecha" : `PT:${text}`]));
    const script = () => scriptedTranslator([exhausted(), dropsToken, prefixReply("PT:"), prefixReply("PT:")]);

    const enough = script();
    const fixed = await translateCatalogEntries({ ...catalogBase, translator: enough, maxRetries: 3 });
    expect(requestIds(enough)).toEqual([
      ["catalog:0", "catalog:1", "catalog:2", "catalog:3"],
      ["catalog:0", "catalog:1"],
      ["catalog:2", "catalog:3"],
      ["catalog:1"],
    ]);
    expect(enough.calls[3]?.systemPrompt).toContain("- Segment catalog:1");
    expect(enough.calls[2]?.systemPrompt).not.toContain("CORRECTIONS");
    expect(Object.fromEntries(fixed.translations)).toEqual({
      "hours.open": "PT:Opens at {{time}}",
      "hours.close": "PT:Closes at {{time}}",
      "bell.label": "PT:Bell",
      "tower.label": "PT:Tower",
    });
    expect(fixed.tokenFailures).toEqual([]);

    // The split used the call the correction needed, so the invalid key is reported instead.
    const short = script();
    const partial = await translateCatalogEntries({ ...catalogBase, translator: short, maxRetries: 2 });
    expect(short.calls).toHaveLength(3);
    expect([...partial.translations.keys()]).toEqual(["hours.open", "bell.label", "tower.label"]);
    expect(partial.tokenFailures.map(({ key }) => key)).toEqual(["hours.close"]);
  });

  it("names the catalog key that runs out on its own", async () => {
    const { translator, requests } = bindingThatFits(0);
    const error: unknown = await translateCatalogEntries({ ...catalogBase, entries: entries.slice(2, 3), translator, maxRetries: 2 }).catch(
      (caught: unknown) => caught,
    );
    expect(requests).toHaveLength(1);
    expect(error).toBeInstanceOf(OutputExhaustedError);
    expect(error).toMatchObject({ segmentId: "bell.label" });
    expect(error).toHaveProperty("message", expect.stringContaining('on segment "bell.label" alone'));
  });
});

describe("provider HTTP transports through translateBatch", () => {
  const lastUserContent = (init: RequestInit | undefined) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
    return messages.filter(({ role }) => role === "user").at(-1)?.content ?? "";
  };
  const sentIds = (init: RequestInit | undefined) => ids(promptSegments(lastUserContent(init)));
  const translatedText = (init: RequestInit | undefined) =>
    markerReply(promptSegments(lastUserContent(init)).map(({ id, text }) => [id, `PT:${text}`]));

  it("splits an Anthropic max_tokens reply into smaller requests and still reports usage for the cut-off attempt", async () => {
    const fetchImpl = fakeFetch(({ init }) =>
      sentIds(init).length > 2
        ? jsonResponse(ANTHROPIC_CUT_OFF)
        : jsonResponse({ ...ANTHROPIC_MESSAGE, content: [{ type: "text", text: translatedText(init) }] }),
    );
    const translator = createAnthropicTranslator({ apiKey: "key", modelId: MODEL, maxTokens: MAX_TOKENS, fetchImpl });
    const attempts: TranslateBatchAttemptEvent[] = [];
    const translations = await translateBatch({
      ...base,
      translator,
      segments,
      maxRetries: 2,
      onBatchAttempt: (event) => attempts.push(event),
    });

    expect(fetchImpl.requests.map(({ init }) => sentIds(init))).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
    ]);
    expect([...translations]).toEqual(segments.map(({ id, text }) => [id, `PT:${text}`]));
    expect(attempts[0]).toMatchObject({ attempt: 1, providerResponse: { finishReason: "max_tokens", outputTokens: 8 } });
    expect(attempts[0]?.error).toBeInstanceOf(OutputExhaustedError);
    expect(attempts.slice(1).every(({ error }) => error === undefined)).toBe(true);
  });

  it("splits a Workers AI HTTP finish_reason length reply the same way", async () => {
    const fetchImpl = fakeFetch(({ init }) => {
      if (sentIds(init).length > 2) return jsonResponse(workersAIEnvelope(CHAT_COMPLETION_CUT_OFF));
      const choices = [{ index: 0, message: { role: "assistant", content: translatedText(init) }, finish_reason: "stop" }];
      return jsonResponse(workersAIEnvelope({ ...CHAT_COMPLETION, choices }));
    });
    const translator = createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: MODEL,
      maxTokens: MAX_TOKENS,
      fetchImpl,
    });
    const translations = await translateBatch({ ...base, translator, segments, maxRetries: 2 });

    expect(fetchImpl.requests.map(({ init }) => sentIds(init))).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
    ]);
    expect([...translations.keys()]).toEqual(ids(segments));
  });
});

describe("edge cases", () => {
  it("attaches the provider response to the final exhaustion error without making it enumerable", async () => {
    const info = { finishReason: "max_tokens", outputTokens: 9 };
    const translator = scriptedTranslator([exhausted()], { info });
    const error: unknown = await translateBatch({ ...base, translator, segments, maxRetries: 0 }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OutputExhaustedError);
    expect(error).toHaveProperty("providerResponse", info);
    expect(Object.keys(error as object)).not.toContain("providerResponse");
  });

  it.each([3, 5])("splits %i segments with the larger half first, in order", async (count) => {
    const list = Array.from({ length: count }, (_, index) => ({ id: `s${index}`, text: `Lamp number ${index} is lit.` }));
    const middle = Math.ceil(count / 2);
    const { translator, requests } = bindingThatFits(middle);
    const translations = await translateBatch({ ...base, translator, segments: list, maxRetries: 2 });

    expect(requests).toEqual([ids(list), ids(list.slice(0, middle)), ids(list.slice(middle))]);
    expect([...translations.keys()]).toEqual(ids(list));
  });

  it("with the default maxRetries throws the provider's error after one call, naming a segment only when alone", async () => {
    const multi = scriptedTranslator([exhausted(), prefixReply("PT:")]);
    const multiError: unknown = await translateBatch({ ...base, translator: multi, segments }).catch((caught: unknown) => caught);
    expect(multi.calls).toHaveLength(1);
    expect(multiError).toBeInstanceOf(OutputExhaustedError);
    expect(multiError).toHaveProperty("segmentId", undefined);

    const single = scriptedTranslator([exhausted(), prefixReply("PT:")]);
    const singleError: unknown = await translateBatch({ ...base, translator: single, segments: segments.slice(0, 1) }).catch(
      (caught: unknown) => caught,
    );
    expect(single.calls).toHaveLength(1);
    expect(singleError).toMatchObject({ segmentId: "a" });
  });

  it("keeps a segmentId the error already carries instead of wrapping it", async () => {
    const named = new OutputExhaustedError({ modelId: MODEL, maxTokens: MAX_TOKENS, segmentId: "elsewhere" });
    const error: unknown = await translateBatch({ ...base, translator: scriptedTranslator([named]), segments: segments.slice(0, 1) }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBe(named);
  });

  it("makes no call when already cancelled", async () => {
    const translator = scriptedTranslator([prefixReply("PT:")]);
    await expect(translateBatch({ ...base, translator, segments, signal: AbortSignal.abort(new Error("cancelled")) })).rejects.toThrow(
      "cancelled",
    );
    expect(translator.calls).toHaveLength(0);
  });

  it("translateSegments splits one batch of several without disturbing the others", async () => {
    const list = Array.from({ length: 6 }, (_, index) => ({ id: `s${index}`, text: `Lamp number ${index} is lit.` }));
    const groups = [list.slice(0, 2), list.slice(2, 4), list.slice(4)];
    const requests: string[][] = [];
    const translator = createWorkersAIBindingTranslator({
      modelId: MODEL,
      maxTokens: MAX_TOKENS,
      run: async (_model, input) => {
        const sent = promptSegments(input.messages?.find(({ role }) => role === "user")?.content ?? "");
        requests.push(ids(sent));
        // Only the batch holding s2 and s3 together runs out, so only it splits.
        if (ids(sent).includes("s2") && ids(sent).includes("s3")) return CHAT_COMPLETION_CUT_OFF;
        const content = markerReply(sent.map(({ id, text }) => [id, `PT:${text}`]));
        return { ...CHAT_COMPLETION, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] };
      },
    });
    const result = await translateSegments({
      ...base,
      translator,
      segments: list,
      groups,
      inputTokenBudget: estimateInputTokens(groups[0] ?? []),
      maxRetries: 2,
      concurrency: 2,
    });

    expect(result.batchCount).toBe(3);
    expect([...result.translations.keys()].toSorted()).toEqual(ids(list));
    expect(result.translations.get("s3")).toBe("PT:Lamp number 3 is lit.");
    expect(requests).toContainEqual(["s0", "s1"]);
    expect(requests).toContainEqual(["s4", "s5"]);
    expect(requests).toContainEqual(["s2"]);
    expect(requests).toContainEqual(["s3"]);
  });
});

describe("isOutputExhaustedError", () => {
  it("matches on the tag, so a copy from another bundle still counts", () => {
    expect(isOutputExhaustedError({ _tag: "OutputExhaustedError", modelId: MODEL })).toBe(true);
    expect(isOutputExhaustedError(new Error("ran out of output tokens"))).toBe(false);
    expect(isOutputExhaustedError(null)).toBe(false);
    expect(isOutputExhaustedError("OutputExhaustedError")).toBe(false);
  });
});

describe("catalog fill, transient failures", () => {
  const entries = [
    { key: "hours.open", source: "Opens at {{time}}" },
    { key: "hours.close", source: "Closes at {{time}}" },
    { key: "bell.label", source: "Bell" },
    { key: "tower.label", source: "Tower" },
  ];

  it("retries a TypeError from a smaller request within the shared budget, resending only that request", async () => {
    const translator = scriptedTranslator([
      exhausted(),
      prefixReply("PT:"),
      new TypeError("fetch failed"),
      prefixReply("PT:"),
      prefixReply("PT:"),
    ]);
    const retries: TranslateBatchRetryEvent[] = [];
    const result = await translateCatalogEntries({ ...base, entries, translator, maxRetries: 4, onRetry: (event) => retries.push(event) });

    expect(requestIds(translator)).toEqual([
      ["catalog:0", "catalog:1", "catalog:2", "catalog:3"],
      ["catalog:0", "catalog:1"],
      ["catalog:2", "catalog:3"],
      ["catalog:2", "catalog:3"],
    ]);
    expect(retries.map(({ attempt, totalAttempts, error }) => [attempt, totalAttempts, error.message])).toEqual([
      [1, 5, exhausted().message],
      [3, 5, "fetch failed"],
    ]);
    expect([...result.translations.keys()].toSorted()).toEqual(entries.map(({ key }) => key).toSorted());
  });
});
