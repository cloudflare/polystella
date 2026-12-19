import { describe, expect, it } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  InlineMarkupError,
  isModelUnavailableError,
  isPermanentProviderError,
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  translateBatch,
  translateSegments,
  type Segment,
  type TranslateSegmentsOptions,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { createAnthropicTranslator } from "../src/providers/anthropic.js";
import { createWorkersAIHttpTranslator } from "../src/providers/workers-ai.js";
import { fakeFetch, jsonResponse, markerReply, prefixReply, promptSegments, type RecordedCall } from "./fixtures/engine/fakes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const USAGE = { inputTokens: 40, outputTokens: 10 };
const usageOf = (calls: number) => ({
  calls,
  inputTokens: 40 * calls,
  cachedInputTokens: 0,
  outputTokens: 10 * calls,
  reasoningTokens: 0,
  unreportedCalls: 0,
});

type Reply = (call: RecordedCall) => string;

/** A translator that writes its model id to the shared `log` on every call, then answers with `reply`. */
function model(log: string[], modelId: string, reply: Reply): Translator & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    modelId,
    calls,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      log.push(modelId);
      const call = { systemPrompt, userPrompt };
      calls.push(call);
      onResponse?.(USAGE);
      return reply(call);
    },
  };
}

/** Answers every segment with `PT:` + its text, except the ids `broken` names, which come back without their markup. */
const answerBreaking =
  (broken: (id: string) => boolean): Reply =>
  ({ userPrompt }) =>
    markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, broken(id) ? "texto simples" : `PT:${text}`]));
const breaksBad = answerBreaking((id) => id === "bad");
const breaksAll = answerBreaking(() => true);
const fails =
  (error: () => Error): Reply =>
  () => {
    throw error();
  };
const unknownModel = (modelId: string) => () => new PermanentProviderError("404", { cause: new ModelUnavailableError(modelId) });
const sentIds = (call: RecordedCall | undefined) => promptSegments(call?.userPrompt ?? "").map(({ id }) => id);
const caught = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const segments: Segment[] = [
  { id: "ok", text: "Save" },
  { id: "bad", text: "Read <b>this</b>", markup: "html" },
];

/** Translates `segments` with partial results, so a spent chain returns instead of throwing. */
const translate = (options: Omit<TranslateSegmentsOptions, "segments" | "glossary" | "sourceLocale" | "targetLocale">) =>
  translateSegments({ ...base, segments, partialResults: true, ...options });

describe("fallback chain on the segment path", () => {
  it.each([
    [0, ["a"]],
    [1, ["a", "a"]],
    [2, ["a", "a", "b"]],
    [3, ["a", "a", "b", "b"]],
    [4, ["a", "a", "b", "b", "c"]],
    [6, ["a", "a", "b", "b", "c", "c", "c"]],
  ])("with maxRetries %i, gives each model but the last its first call and one retry", async (maxRetries, expected) => {
    const log: string[] = [];
    await translate({
      translator: model(log, "a", breaksBad),
      fallbackTranslators: [model(log, "b", breaksBad), model(log, "c", breaksBad)],
      maxRetries,
    });
    expect(log).toEqual(expected);
  });

  it("without a chain, gives the main model every call", async () => {
    const log: string[] = [];
    await translate({ translator: model(log, "a", breaksBad), maxRetries: 4 });
    expect(log).toEqual(["a", "a", "a", "a", "a"]);
  });

  it("an empty chain is the same as none", async () => {
    const log: string[] = [];
    await translate({ translator: model(log, "a", breaksBad), fallbackTranslators: [], maxRetries: 2 });
    expect(log).toEqual(["a", "a", "a"]);
  });

  it("resends only unresolved segments and attributes each kept reply, attempts and usage to its model", async () => {
    const log: string[] = [];
    const a = model(log, "a", breaksBad);
    const b = model(log, "b", breaksBad);
    const c = model(log, "c", prefixReply("PT:"));
    const result = await translateSegments({ ...base, segments, translator: a, fallbackTranslators: [b, c], maxRetries: 4 });

    expect(log).toEqual(["a", "a", "b", "b", "c"]);
    expect(sentIds(a.calls[0])).toEqual(["ok", "bad"]);
    for (const call of [a.calls[1], ...b.calls, ...c.calls]) expect(sentIds(call)).toEqual(["bad"]);
    expect(b.calls[0]?.systemPrompt).toContain("texto simples");
    expect(result.translations).toEqual(
      new Map([
        ["ok", "PT:Save"],
        ["bad", "PT:Read <b>this</b>"],
      ]),
    );
    expect(result.outcomes?.get("ok")).toEqual({ status: "translated", translation: "PT:Save", modelId: "a", attempts: 1 });
    expect(result.outcomes?.get("bad")).toEqual({ status: "translated", translation: "PT:Read <b>this</b>", modelId: "c", attempts: 5 });
    expect(result.usage).toEqual(
      new Map([
        ["a", usageOf(2)],
        ["b", usageOf(2)],
        ["c", usageOf(1)],
      ]),
    );
  });

  it("stops after the main model with a budget of one call", async () => {
    const log: string[] = [];
    const options = { translator: model(log, "a", breaksBad), fallbackTranslators: [model(log, "b", prefixReply("PT:"))] };

    expect(await caught(translateSegments({ ...base, segments, ...options }))).toBeInstanceOf(InlineMarkupError);
    const partial = await translate(options);
    expect(log).toEqual(["a", "a"]);
    expect([...partial.translations]).toEqual([["ok", "PT:Save"]]);
    expect(partial.outcomes?.get("bad")).toMatchObject({ status: "failed", modelId: "a", attempts: 1 });
  });

  it("reports the last model tried when the chain is spent, and throws without partialResults", async () => {
    const log: string[] = [];
    const options = {
      translator: model(log, "a", breaksBad),
      fallbackTranslators: [model(log, "b", breaksBad)],
      maxRetries: 3,
    };
    const partial = await translate(options);
    expect(partial.outcomes?.get("bad")).toMatchObject({ status: "failed", modelId: "b", attempts: 4 });
    expect(partial.usage).toEqual(
      new Map([
        ["a", usageOf(2)],
        ["b", usageOf(2)],
      ]),
    );
    expect(await caught(translateSegments({ ...base, segments, ...options }))).toBeInstanceOf(InlineMarkupError);
  });

  it("moves past a model confirmed unavailable at once, permanent or not", async () => {
    for (const unavailable of [unknownModel("a"), () => new ModelUnavailableError("a")]) {
      const log: string[] = [];
      await translate({
        translator: model(log, "a", fails(unavailable)),
        fallbackTranslators: [model(log, "b", breaksBad), model(log, "c", breaksBad)],
        maxRetries: 4,
      });
      expect(log).toEqual(["a", "b", "b", "c", "c"]);
    }
  });

  it("moves on without the backoff meant for the unavailable model", async () => {
    const log: string[] = [];
    const slowBackoff = { retryMinTimeoutMs: 60_000, maxRetries: 2 };
    const segment = [{ id: "ok", text: "Save" }];
    const kept = await translateSegments({
      ...base,
      segments: segment,
      translator: model(
        log,
        "a",
        fails(() => new ModelUnavailableError("a")),
      ),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      ...slowBackoff,
    });
    const catalog = await translateCatalogEntries({
      ...base,
      entries: [{ key: "save", source: "Save" }],
      translator: model(
        log,
        "a",
        fails(() => new ModelUnavailableError("a")),
      ),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      ...slowBackoff,
    });
    expect(log).toEqual(["a", "b", "a", "b"]);
    expect(kept.translations.get("ok")).toBe("PT:Save");
    expect(catalog.translations.get("save")).toBe("PT:Save");
  });

  it("without a model next, a permanent unavailability still stops the call and an overload is still retried", async () => {
    const log: string[] = [];
    const unknown = await caught(
      translate({
        translator: model(log, "a", breaksBad),
        fallbackTranslators: [model(log, "b", fails(unknownModel("b")))],
        maxRetries: 4,
      }),
    );
    expect(isPermanentProviderError(unknown)).toBe(true);
    expect(log).toEqual(["a", "a", "b"]);

    log.length = 0;
    await translate({
      translator: model(
        log,
        "a",
        fails(() => new ModelUnavailableError("a")),
      ),
      maxRetries: 2,
    });
    expect(log).toEqual(["a", "a", "a"]);
    log.length = 0;
    expect(
      isPermanentProviderError(await caught(translate({ translator: model(log, "a", fails(unknownModel("a"))), maxRetries: 2 }))),
    ).toBe(true);
    expect(log).toEqual(["a"]);
  });

  it("retries other provider failures, a rate limit included, before moving on", async () => {
    const log: string[] = [];
    const result = await translateSegments({
      ...base,
      segments,
      translator: model(
        log,
        "a",
        fails(() => new Error("429 Too Many Requests")),
      ),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 4,
    });
    expect(log).toEqual(["a", "a", "b"]);
    expect(result.outcomes?.get("ok")).toMatchObject({ status: "translated", modelId: "b", attempts: 3 });
  });

  it("stops everything on a permanent error about the request, even with a model next", async () => {
    const log: string[] = [];
    const error = await caught(
      translate({
        translator: model(
          log,
          "a",
          fails(() => new PermanentProviderError("401 Unauthorized")),
        ),
        fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
        maxRetries: 4,
      }),
    );
    expect(isPermanentProviderError(error)).toBe(true);
    expect(log).toEqual(["a"]);
  });

  it("stops at once when cancelled during a fallback model's call", async () => {
    const log: string[] = [];
    const controller = new AbortController();
    const cancelling = model(log, "b", () => {
      controller.abort(new Error("cancelled"));
      throw new ModelUnavailableError("b");
    });
    const error = await caught(
      translate({
        translator: model(log, "a", fails(unknownModel("a"))),
        fallbackTranslators: [cancelling, model(log, "c", prefixReply("PT:"))],
        maxRetries: 4,
        signal: controller.signal,
      }),
    );
    expect(error).toEqual(new Error("cancelled"));
    expect(log).toEqual(["a", "b"]);
  });

  it("moves one segment that runs out of output tokens alone to the next model", async () => {
    const log: string[] = [];
    const exhausted = () => new OutputExhaustedError({ modelId: "a", maxTokens: 64 });
    const one: Segment[] = [{ id: "long", text: "Long text" }];
    const result = await translateSegments({
      ...base,
      segments: one,
      translator: model(log, "a", fails(exhausted)),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 2,
    });
    expect(log).toEqual(["a", "b"]);
    expect(result.outcomes?.get("long")).toMatchObject({ status: "translated", modelId: "b", attempts: 2 });

    log.length = 0;
    const alone = await caught(translateSegments({ ...base, segments: one, translator: model(log, "a", fails(exhausted)), maxRetries: 2 }));
    expect(alone).toMatchObject({ name: "OutputExhaustedError", segmentId: "long" });
    expect(log).toEqual(["a"]);
  });

  it("splits a batch that runs out of output tokens, and sends the half still unresolved to the next model", async () => {
    const log: string[] = [];
    const replies: Reply[] = [fails(() => new OutputExhaustedError({ modelId: "a", maxTokens: 64 })), prefixReply("A:")];
    const a = model(log, "a", (call) => (replies[a.calls.length - 1] ?? prefixReply("A:"))(call));
    const b = model(log, "b", prefixReply("B:"));
    const four: Segment[] = ["one", "two", "three", "four"].map((id) => ({ id, text: id }));
    const result = await translateSegments({ ...base, segments: four, translator: a, fallbackTranslators: [b], maxRetries: 2 });

    expect(log).toEqual(["a", "a", "b"]);
    expect(sentIds(b.calls[0])).toEqual(["three", "four"]);
    expect([...result.translations]).toEqual([
      ["one", "A:one"],
      ["two", "A:two"],
      ["three", "B:three"],
      ["four", "B:four"],
    ]);
    expect(result.outcomes?.get("four")).toMatchObject({ modelId: "b", attempts: 2 });
  });
});

describe("fallback chain in translateBatch", () => {
  it("moves a failing request to the next model within one budget", async () => {
    const log: string[] = [];
    const translations = await translateBatch({
      ...base,
      segments: [{ id: "a", text: "Save" }],
      translator: model(
        log,
        "a",
        fails(() => new Error("503 Service Unavailable")),
      ),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 2,
    });
    expect(log).toEqual(["a", "a", "b"]);
    expect(translations).toEqual(new Map([["a", "PT:Save"]]));
  });
});

describe("fallback chain on the catalog path", () => {
  const entries = [
    { key: "save", source: "Save" },
    { key: "greeting", source: "Hello {{name}}" },
  ];
  /** Answers every message, dropping `{{name}}` from the greeting. */
  const breaksGreeting: Reply = ({ userPrompt }) =>
    markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, text.includes("{{name}}") ? "Olá" : `PT:${text}`]));
  const fixed: Reply = ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, `PT:${text}`]));

  it("gives each model but the last two calls, resends only the failed key and attributes it", async () => {
    const log: string[] = [];
    const a = model(log, "a", breaksGreeting);
    const b = model(log, "b", breaksGreeting);
    const c = model(log, "c", fixed);
    const result = await translateCatalogEntries({ ...base, entries, translator: a, fallbackTranslators: [b, c], maxRetries: 4 });

    expect(log).toEqual(["a", "a", "b", "b", "c"]);
    for (const call of [a.calls[1], ...b.calls, ...c.calls]) expect(sentIds(call)).toEqual(["catalog:1"]);
    expect(result.outcomes).toEqual(
      new Map([
        ["save", { status: "translated", translation: "PT:Save", modelId: "a", attempts: 1 }],
        ["greeting", { status: "translated", translation: "PT:Hello {{name}}", modelId: "c", attempts: 5 }],
      ]),
    );
    expect(result.usage).toEqual(
      new Map([
        ["a", usageOf(2)],
        ["b", usageOf(2)],
        ["c", usageOf(1)],
      ]),
    );
  });

  it("stops after the main model with a budget of one call, and reports the last model when the chain is spent", async () => {
    const log: string[] = [];
    const single = await translateUiStringsForLocale({
      ...base,
      sourceDict: { greeting: "Hello {{name}}" },
      localeDict: {},
      translator: model(log, "a", breaksGreeting),
      fallbackTranslators: [model(log, "b", fixed)],
    });
    expect(log).toEqual(["a"]);
    expect(single.filled).toEqual([]);

    const spent = await translateCatalogEntries({
      ...base,
      entries,
      translator: model(log, "a", breaksGreeting),
      fallbackTranslators: [model(log, "b", breaksGreeting)],
      maxRetries: 2,
    });
    expect(spent.outcomes?.get("greeting")).toMatchObject({ status: "failed", modelId: "b", attempts: 3 });
    expect(spent.tokenFailures.map(({ key }) => key)).toEqual(["greeting"]);
  });

  it("moves past a model confirmed unavailable at once, and keeps a provider failure partial when asked", async () => {
    const log: string[] = [];
    const result = await translateCatalogEntries({
      ...base,
      entries,
      translator: model(log, "a", fails(unknownModel("a"))),
      fallbackTranslators: [model(log, "b", fixed)],
      maxRetries: 1,
    });
    expect(log).toEqual(["a", "b"]);
    expect(result.outcomes?.get("save")).toMatchObject({ status: "translated", modelId: "b", attempts: 2 });

    log.length = 0;
    const partial = await translateCatalogEntries({
      ...base,
      entries,
      translator: model(
        log,
        "a",
        fails(() => new Error("503")),
      ),
      fallbackTranslators: [
        model(
          log,
          "b",
          fails(() => new Error("503")),
        ),
      ],
      maxRetries: 3,
      partialResults: true,
    });
    expect(log).toEqual(["a", "a", "b", "b"]);
    expect(partial.outcomes?.get("save")).toMatchObject({ status: "failed", modelId: "b", attempts: 4, reasons: ["503"] });
    expect(
      await caught(
        translateCatalogEntries({
          ...base,
          entries,
          translator: model(
            log,
            "a",
            fails(() => new Error("503")),
          ),
        }),
      ),
    ).toEqual(new Error("503"));
  });

  it("stops at once when cancelled, and on a permanent error about the request", async () => {
    const log: string[] = [];
    const controller = new AbortController();
    const cancelled = await caught(
      translateCatalogEntries({
        ...base,
        entries,
        translator: model(log, "a", () => {
          controller.abort(new Error("cancelled"));
          throw new ModelUnavailableError("a");
        }),
        fallbackTranslators: [model(log, "b", fixed)],
        maxRetries: 3,
        partialResults: true,
        signal: controller.signal,
      }),
    );
    expect(cancelled).toEqual(new Error("cancelled"));
    expect(log).toEqual(["a"]);

    log.length = 0;
    const denied = await caught(
      translateCatalogEntries({
        ...base,
        entries,
        translator: model(
          log,
          "a",
          fails(() => new PermanentProviderError("403 Forbidden")),
        ),
        fallbackTranslators: [model(log, "b", fixed)],
        maxRetries: 3,
        partialResults: true,
      }),
    );
    expect(isPermanentProviderError(denied)).toBe(true);
    expect(log).toEqual(["a"]);
  });
});

describe("built-in providers confirm an unavailable model", () => {
  const workersAI = (status: number, body: unknown) =>
    createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      maxTokens: 64,
      fetchImpl: fakeFetch(() => jsonResponse(body, { status })),
    });
  const anthropic = (status: number, type: string) =>
    createAnthropicTranslator({
      apiKey: "key",
      modelId: "claude-test",
      maxTokens: 64,
      fetchImpl: fakeFetch(() => jsonResponse({ type: "error", error: { type, message: "..." } }, { status })),
    });
  const failure = async (translator: Translator) => caught(translator.translate("system", "user"));

  it.each([
    [400, 5007, true, true],
    [404, 3042, true, true],
    [403, 5018, true, true],
    [403, 5016, true, true],
    [403, 5035, true, true],
    [410, 5028, false, true],
    [429, 3040, false, true],
    [429, 3036, false, false],
    [403, 10000, true, false],
    [400, 5004, true, false],
  ])("Workers AI %i with code %i: permanent %s, unavailable %s", async (status, code, permanent, unavailable) => {
    const error = await failure(workersAI(status, { success: false, errors: [{ code, message: "..." }] }));
    expect(isPermanentProviderError(error)).toBe(permanent);
    expect(error instanceof Error && isModelUnavailableError(error.cause)).toBe(unavailable);
    if (unavailable) expect(error).toMatchObject({ cause: { modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" } });
    expect(error).toMatchObject({ message: expect.stringContaining(`[polystella] Workers AI request failed: ${status}`) });
  });

  it.each([
    [404, "not_found_error", true, true],
    [529, "overloaded_error", false, true],
    [503, "overloaded_error", false, true],
    [429, "rate_limit_error", false, false],
    [401, "authentication_error", true, false],
    [400, "invalid_request_error", true, false],
  ])("Anthropic %i %s: permanent %s, unavailable %s", async (status, type, permanent, unavailable) => {
    const error = await failure(anthropic(status, type));
    expect(isPermanentProviderError(error)).toBe(permanent);
    expect(error instanceof Error && isModelUnavailableError(error.cause)).toBe(unavailable);
  });

  it("a body that isn't JSON confirms nothing", async () => {
    const error = await failure(
      createWorkersAIHttpTranslator({
        accountId: "acct",
        apiToken: "token",
        modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        maxTokens: 64,
        fetchImpl: fakeFetch(() => new Response("<html>gone</html>", { status: 404 })),
      }),
    );
    expect(isPermanentProviderError(error)).toBe(true);
    expect(error instanceof Error && error.cause).toBeUndefined();
  });

  it("moves a translation from a Workers AI model that doesn't exist to the next model", async () => {
    const log: string[] = [];
    const result = await translateSegments({
      ...base,
      segments: [{ id: "a", text: "Save" }],
      translator: workersAI(400, { success: false, errors: [{ code: 5007, message: "No such model" }] }),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 1,
    });
    expect(result.outcomes?.get("a")).toMatchObject({ status: "translated", modelId: "b", attempts: 2 });
    expect([...(result.usage?.keys() ?? [])]).toEqual(["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "b"]);
  });
});

describe("fallback chain across concurrent batches", () => {
  const three: Segment[] = [
    { id: "s1", text: "One" },
    { id: "s2", text: "Read <b>two</b>", markup: "html" },
    { id: "s3", text: "Three" },
  ];
  // A token budget of one puts each segment in a batch of its own.
  const eachAlone = { ...base, segments: three, inputTokenBudget: 1, concurrency: 3, maxRetries: 2 };

  it("moves only the batch whose model is unavailable", async () => {
    const log: string[] = [];
    const a = model(log, "a", (call) => {
      if (sentIds(call).includes("s2")) throw new ModelUnavailableError("a");
      return prefixReply("A:")(call);
    });
    const b = model(log, "b", prefixReply("B:"));
    const result = await translateSegments({ ...eachAlone, translator: a, fallbackTranslators: [b] });

    expect(a.calls.map(sentIds).sort()).toEqual([["s1"], ["s2"], ["s3"]]);
    expect(b.calls.map(sentIds)).toEqual([["s2"]]);
    expect(result.batchCount).toBe(3);
    expect([...(result.outcomes ?? [])].map(([id, outcome]) => [id, outcome.modelId, outcome.attempts])).toEqual([
      ["s1", "a", 1],
      ["s2", "b", 2],
      ["s3", "a", 1],
    ]);
  });

  it("gives each batch its own two calls per model, resending only the segment that failed", async () => {
    const log: string[] = [];
    const a = model(
      log,
      "a",
      answerBreaking((id) => id === "s2"),
    );
    const b = model(log, "b", prefixReply("B:"));
    const result = await translateSegments({ ...eachAlone, translator: a, fallbackTranslators: [b] });

    expect(a.calls.map(sentIds).sort()).toEqual([["s1"], ["s2"], ["s2"], ["s3"]]);
    expect(b.calls.map(sentIds)).toEqual([["s2"]]);
    expect(result.outcomes?.get("s1")).toMatchObject({ modelId: "a", attempts: 1 });
    expect(result.outcomes?.get("s2")).toMatchObject({ status: "translated", modelId: "b", attempts: 3 });
    expect(result.outcomes?.get("s3")).toMatchObject({ modelId: "a", attempts: 1 });
  });

  it("lets every batch run its own chain to the end when all fail", async () => {
    const log: string[] = [];
    const result = await translateSegments({
      ...eachAlone,
      segments: three.map((segment) => ({ ...segment, markup: "html" as const, text: `<b>${segment.text}</b>` })),
      translator: model(log, "a", breaksAll),
      fallbackTranslators: [model(log, "b", breaksAll), model(log, "c", breaksAll)],
      maxRetries: 4,
      partialResults: true,
    });
    expect(log.filter((id) => id === "a")).toHaveLength(6);
    expect(log.filter((id) => id === "b")).toHaveLength(6);
    expect(log.filter((id) => id === "c")).toHaveLength(3);
    for (const id of ["s1", "s2", "s3"]) expect(result.outcomes?.get(id)).toMatchObject({ status: "failed", modelId: "c", attempts: 5 });
  });
});

describe("fallback chain when a corrective resend splits across the prompt ceiling", () => {
  const four: Segment[] = ["w", "x", "y", "z"].map((id) => ({ id, text: `<b>${id}</b>`, markup: "html" as const }));
  // The first prompt is about 318 tokens and the resend with its corrections about 436, so only the resend splits.
  const options = { ...base, segments: four, maxPromptTokens: 400, concurrency: 2, maxRetries: 4 };

  it("moves the shared budget to the next model once when requests that share it fail on the first", async () => {
    const log: string[] = [];
    const a = model(log, "a", (call) => {
      if (a.calls.length === 1) return breaksAll(call);
      throw new ModelUnavailableError("a");
    });
    const b = model(log, "b", prefixReply("B:"));
    const c = model(log, "c", prefixReply("C:"));
    const result = await translateSegments({ ...options, translator: a, fallbackTranslators: [b, c] });

    expect(result.batchCount).toBe(3);
    expect(a.calls).toHaveLength(2);
    expect(b.calls.map(sentIds).sort()).toEqual([
      ["w", "x"],
      ["y", "z"],
    ]);
    expect(c.calls).toHaveLength(0);
    expect([...(result.outcomes ?? [])].map(([id, outcome]) => [id, outcome.modelId, outcome.attempts])).toEqual([
      ["w", "b", 3],
      ["x", "b", 3],
      ["y", "b", 2],
      ["z", "b", 2],
    ]);
  });

  const serviceUnavailable = fails(() => new Error("503 Service Unavailable"));

  // Both split requests fail in the same tick, so both decide to retry before either claims its next call.
  it.each([
    [4, ["a", "a", "b", "b", "c"]],
    [3, ["a", "a", "b", "b"]],
  ])("with maxRetries %i, gives each chain step to exactly one call when split requests fail at once", async (maxRetries, expected) => {
    const log: string[] = [];
    const steps: Array<[number, string]> = [];
    const a = model(log, "a", (call) => (a.calls.length === 1 ? breaksAll(call) : serviceUnavailable(call)));
    const result = await translateSegments({
      ...options,
      maxRetries,
      translator: a,
      fallbackTranslators: [model(log, "b", serviceUnavailable), model(log, "c", serviceUnavailable)],
      partialResults: true,
      onBatchAttempt: ({ attempt, modelId }) => steps.push([attempt, modelId]),
    });

    expect(result.batchCount).toBe(3);
    expect(log).toEqual(expected);
    // Each attempt number is claimed once, with the model of that turn in the chain.
    expect(steps.sort(([left], [right]) => left - right)).toEqual(expected.map((modelId, index) => [index + 1, modelId]));
  });

  it("never spends more than the batch's budget across the requests", async () => {
    const log: string[] = [];
    const result = await translateSegments({
      ...options,
      maxRetries: 2,
      translator: model(log, "a", breaksAll),
      fallbackTranslators: [model(log, "b", breaksAll), model(log, "c", breaksAll)],
      partialResults: true,
    });
    expect(log.length).toBeLessThanOrEqual(3);
    for (const { attempts } of result.outcomes?.values() ?? []) expect(attempts).toBeLessThanOrEqual(3);
  });
});

describe("fallback chain with glossary and validator failures", () => {
  const edge = { ...EMPTY_GLOSSARY, preferredTranslations: { edge: "bordure" } };
  const one: Segment[] = [{ id: "a", text: "the edge" }];
  const fr = { ...base, targetLocale: "fr", segments: one };

  it("resends a glossary rejection to the same model once, then to the next, and keeps the fixed reply", async () => {
    const log: string[] = [];
    const a = model(log, "a", () => markerReply([["a", "le bord"]]));
    const b = model(log, "b", () => markerReply([["a", "la bordure"]]));
    const result = await translateSegments({ ...fr, glossary: edge, translator: a, fallbackTranslators: [b], maxRetries: 4 });

    expect(log).toEqual(["a", "a", "b"]);
    expect(b.calls[0]?.systemPrompt).toContain("le bord");
    expect(result.outcomes?.get("a")).toEqual({ status: "translated", translation: "la bordure", modelId: "b", attempts: 3 });
  });

  it("reports the last model when the glossary rejection outlasts the chain", async () => {
    const log: string[] = [];
    const bad = () => markerReply([["a", "le bord"]]);
    const result = await translateSegments({
      ...fr,
      glossary: edge,
      translator: model(log, "a", bad),
      fallbackTranslators: [model(log, "b", bad)],
      maxRetries: 3,
      partialResults: true,
    });
    expect(log).toEqual(["a", "a", "b", "b"]);
    expect(result.translations.size).toBe(0);
    expect(result.outcomes?.get("a")).toMatchObject({ status: "failed", modelId: "b", attempts: 4 });
  });

  it("follows the same chain for a blocking finding, whose message reaches the next model", async () => {
    const log: string[] = [];
    const seen: string[][] = [];
    const validator: TranslationValidator = ({ translations }) => {
      seen.push(translations.map(({ translation }) => translation));
      return translations
        .filter(({ translation }) => !translation.startsWith("B:"))
        .map(({ segment }) => ({ id: segment.id, severity: "blocking" as const, message: "Must come from model b." }));
    };
    const b = model(log, "b", prefixReply("B:"));
    const result = await translateSegments({
      ...base,
      segments: [{ id: "a", text: "Save" }],
      translator: model(log, "a", prefixReply("A:")),
      fallbackTranslators: [b],
      maxRetries: 4,
      validator,
    });
    expect(log).toEqual(["a", "a", "b"]);
    expect(seen).toEqual([["A:Save"], ["A:Save"], ["B:Save"]]);
    expect(b.calls[0]?.systemPrompt).toContain("Must come from model b.");
    expect(result.outcomes?.get("a")).toEqual({ status: "translated", translation: "B:Save", modelId: "b", attempts: 3 });
  });

  it("keeps the blocking finding in a failed outcome naming the last model, and throws without partial results", async () => {
    const log: string[] = [];
    const finding = { id: "a", severity: "blocking" as const, message: "Never good." };
    const options = {
      ...base,
      segments: [{ id: "a", text: "Save" }],
      translator: model(log, "a", prefixReply("A:")),
      fallbackTranslators: [model(log, "b", prefixReply("B:"))],
      maxRetries: 3,
      validator: () => [finding],
    };
    const partial = await translateSegments({ ...options, partialResults: true });
    expect(log).toEqual(["a", "a", "b", "b"]);
    expect(partial.outcomes?.get("a")).toMatchObject({ status: "failed", modelId: "b", attempts: 4, findings: [finding] });
    expect(partial.outcomes?.get("a")?.status === "failed" && partial.outcomes.get("a")).toMatchObject({ reasons: ["Never good."] });
    expect(await caught(translateSegments(options))).toMatchObject({ message: expect.stringContaining("validator blocked 1 segment(s)") });
  });
});

describe("fallback chain events", () => {
  const save: Segment[] = [{ id: "a", text: "Save" }];
  const unavailable = fails(() => new ModelUnavailableError("a"));

  it("names the model of each call in onBatchAttempt, the failed ones included", async () => {
    const log: string[] = [];
    const events: Array<[number, number, string, boolean]> = [];
    await translateBatch({
      ...base,
      segments: save,
      translator: model(
        log,
        "a",
        fails(() => new Error("503")),
      ),
      fallbackTranslators: [
        model(
          log,
          "b",
          fails(() => new Error("503")),
        ),
        model(log, "c", prefixReply("PT:")),
      ],
      maxRetries: 4,
      retryMinTimeoutMs: 1,
      onBatchAttempt: ({ attempt, totalAttempts, modelId, error }) => events.push([attempt, totalAttempts, modelId, error !== undefined]),
    });
    expect(events).toEqual([
      [1, 5, "a", true],
      [2, 5, "a", true],
      [3, 5, "b", true],
      [4, 5, "b", true],
      [5, 5, "c", false],
    ]);
  });

  it("fires onRetry when a model hands over, and not for a call the budget can't pay for", async () => {
    const log: string[] = [];
    const retries: Array<[number, number, boolean]> = [];
    const onRetry = ({ attempt, totalAttempts, error }: { attempt: number; totalAttempts: number; error: Error }) =>
      retries.push([attempt, totalAttempts, error instanceof ModelUnavailableError]);
    await translateBatch({
      ...base,
      segments: save,
      translator: model(log, "a", unavailable),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 1,
      onRetry,
    });
    expect(retries).toEqual([[1, 2, true]]);

    retries.length = 0;
    log.length = 0;
    const error = await caught(
      translateBatch({
        ...base,
        segments: save,
        translator: model(log, "a", unavailable),
        fallbackTranslators: [model(log, "b", unavailable), model(log, "c", prefixReply("PT:"))],
        maxRetries: 1,
        onRetry,
      }),
    );
    expect(isModelUnavailableError(error)).toBe(true);
    expect(log).toEqual(["a", "b"]);
    expect(retries).toEqual([[1, 2, true]]);
  });

  it("hands over at once from each unavailable model in a row, one call each", async () => {
    const log: string[] = [];
    await translateBatch({
      ...base,
      segments: save,
      translator: model(log, "a", unavailable),
      fallbackTranslators: [model(log, "b", unavailable), model(log, "c", prefixReply("PT:"))],
      maxRetries: 3,
    });
    expect(log).toEqual(["a", "b", "c"]);
  });

  it("carries the model through translateSegments's onBatchAttempt", async () => {
    const log: string[] = [];
    const models: string[] = [];
    await translateSegments({
      ...base,
      segments: save,
      translator: model(log, "a", unavailable),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 2,
      onBatchAttempt: ({ modelId }) => models.push(modelId),
    });
    expect(models).toEqual(["a", "b"]);
  });
});

describe("fallback chain in translateUiStringsForLocale", () => {
  it("fills keys that a fallback model translated and attributes each to its model", async () => {
    const log: string[] = [];
    const result = await translateUiStringsForLocale({
      ...base,
      sourceDict: { save: "Save", greeting: "Hello {{name}}", done: "Done" },
      localeDict: { done: "Feito" },
      translator: model(log, "a", fails(unknownModel("a"))),
      fallbackTranslators: [model(log, "b", prefixReply("PT:"))],
      maxRetries: 1,
    });
    expect(log).toEqual(["a", "b"]);
    expect(result.filled).toEqual(["greeting", "save"]);
    expect(result.dict).toEqual({ save: "PT:Save", greeting: "PT:Hello {{name}}", done: "Feito" });
    expect(result.tokenFailures).toEqual([]);
    expect(result.outcomes?.get("save")).toMatchObject({ status: "translated", modelId: "b", attempts: 2 });
    expect(result.outcomes?.has("done")).toBe(false);
    expect([...(result.usage?.keys() ?? [])]).toContain("b");
  });

  it("leaves a key empty when no model in the chain keeps its placeholders", async () => {
    const log: string[] = [];
    const dropsName: Reply = ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id }) => [id, "Olá"]));
    const result = await translateUiStringsForLocale({
      ...base,
      sourceDict: { greeting: "Hello {{name}}" },
      localeDict: {},
      translator: model(log, "a", dropsName),
      fallbackTranslators: [model(log, "b", dropsName)],
      maxRetries: 2,
    });
    expect(log).toEqual(["a", "a", "b"]);
    expect(result.filled).toEqual([]);
    expect(result.dict).toEqual({});
    expect(result.tokenFailures.map(({ key }) => key)).toEqual(["greeting"]);
  });
});

describe("without a chain", () => {
  const body = { success: false, errors: [{ code: 5007, message: "No such model" }] };
  const workersAIFetch = () => fakeFetch(() => jsonResponse(body, { status: 400 }));
  const workersAI = (fetchImpl: typeof fetch) =>
    createWorkersAIHttpTranslator({ accountId: "acct", apiToken: "token", modelId: "@cf/test/model", maxTokens: 64, fetchImpl });

  it("a Workers AI 5007 error is the same permanent error as before, with the same message, and is not retried", async () => {
    const fetchImpl = workersAIFetch();
    const error = await caught(
      translateSegments({ ...base, segments: [{ id: "a", text: "Save" }], translator: workersAI(fetchImpl), maxRetries: 3 }),
    );
    expect(error).toBeInstanceOf(PermanentProviderError);
    expect(error).toMatchObject({ name: "PermanentProviderError", _tag: "PermanentProviderError" });
    expect((error as Error).message).toBe(`[polystella] Workers AI request failed: 400 \n${JSON.stringify(body)}`);
    expect(fetchImpl.requests).toHaveLength(1);
  });

  it("an overloaded Workers AI model (3040) is retried through the whole budget, then thrown unchanged", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse({ success: false, errors: [{ code: 3040, message: "capacity" }] }, { status: 429 }));
    const error = await caught(
      translateBatch({
        ...base,
        segments: [{ id: "a", text: "Save" }],
        translator: workersAI(fetchImpl),
        maxRetries: 2,
        retryMinTimeoutMs: 1,
      }),
    );
    expect(fetchImpl.requests).toHaveLength(3);
    expect(error).not.toBeInstanceOf(PermanentProviderError);
    expect(isPermanentProviderError(error)).toBe(false);
    expect((error as Error).message).toContain("[polystella] Workers AI request failed: 429");
  });
});

describe("fallback chain entries that repeat", () => {
  it("a chain that repeats one translator instance respects the budget", async () => {
    const log: string[] = [];
    const a = model(log, "a", breaksBad);
    const result = await translate({ translator: a, fallbackTranslators: [a, a], maxRetries: 4 });
    expect(log).toEqual(["a", "a", "a", "a", "a"]);
    expect(result.outcomes?.get("bad")).toMatchObject({ status: "failed", modelId: "a", attempts: 5 });
  });

  it("a fallback that shares the main translator's model id is a separate model, with usage summed under the id", async () => {
    const log: string[] = [];
    const result = await translateSegments({
      ...base,
      segments,
      translator: model(log, "same", breaksBad),
      fallbackTranslators: [model(log, "same", prefixReply("PT:"))],
      maxRetries: 2,
    });
    expect(log).toEqual(["same", "same", "same"]);
    expect(result.outcomes?.get("bad")).toMatchObject({ status: "translated", modelId: "same", attempts: 3 });
    expect(result.usage).toEqual(new Map([["same", usageOf(3)]]));
  });

  it("moves past an unavailable translator at once even when a later entry has its model id", async () => {
    const log: string[] = [];
    const first = model(
      log,
      "same",
      fails(() => new ModelUnavailableError("same")),
    );
    const second = model(log, "same", prefixReply("PT:"));
    await translateBatch({
      ...base,
      segments: [{ id: "a", text: "Save" }],
      translator: first,
      fallbackTranslators: [second],
      maxRetries: 1,
    });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
  });

  it("stops on a permanent unavailability from the last model, even when that instance also appears earlier", async () => {
    const log: string[] = [];
    const a = model(log, "a", fails(unknownModel("a")));
    const error = await caught(
      translateBatch({ ...base, segments: [{ id: "a", text: "Save" }], translator: a, fallbackTranslators: [a], maxRetries: 4 }),
    );
    expect(isPermanentProviderError(error)).toBe(true);
    // The first call moves to the second entry; its failure has no model next, so it is permanent as without a chain.
    expect(log).toEqual(["a", "a"]);
  });
});
