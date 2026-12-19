import { describe, expect, it } from "vitest";

import { estimatePromptTokens } from "../src/batch.js";
import { jsonAdapter } from "../src/adapters/index.js";
import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  InlineMarkupError,
  OutputExhaustedError,
  PermanentProviderError,
  translateSegments,
  type Glossary,
  type Segment,
  type TranslationFinding,
  type Translator,
} from "../src/index.js";
import { createWorkersAIHttpTranslator } from "../src/providers/workers-ai.js";
import { PromptTooLargeError } from "../src/translate-segments.js";
import {
  fakeFetch,
  markerReply,
  prefixReply,
  promptSegments,
  scriptedTranslator,
  sseResponse,
  type RecordedCall,
} from "./fixtures/engine/fakes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const MODEL = "test/outcomes";
const USAGE = { inputTokens: 40, outputTokens: 10 };
const usageOf = (calls: number) => ({
  calls,
  inputTokens: 40 * calls,
  cachedInputTokens: 0,
  outputTokens: 10 * calls,
  reasoningTokens: 0,
  unreportedCalls: 0,
});

/** Answers every segment with `PT:` + its text, except the ids `broken` names, which come back as plain text. */
const answerBreaking =
  (broken: (id: string) => boolean) =>
  ({ userPrompt }: RecordedCall): string =>
    markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, broken(id) ? "texto simples" : `PT:${text}`]));

const caught = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("selective recovery in a catalog", () => {
  const entries = [
    { key: "save", source: "Save" },
    { key: "greeting", source: "Hello {{name}}" },
  ];

  it("keeps the accepted key and resends only the failed one, with its correction", async () => {
    const translator = scriptedTranslator(
      [
        markerReply([
          ["catalog:0", "Guardar"],
          ["catalog:1", "Olá"],
        ]),
        markerReply([["catalog:1", "Olá {{name}}"]]),
      ],
      { modelId: MODEL, info: USAGE },
    );
    const result = await translateCatalogEntries({ ...base, translator, entries, maxRetries: 1 });

    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["catalog:1"]);
    expect(translator.calls[1]?.systemPrompt).toContain("missing {{name}}");
    expect(result.outcomes).toEqual(
      new Map([
        ["save", { status: "translated", translation: "Guardar", modelId: MODEL, attempts: 1 }],
        ["greeting", { status: "translated", translation: "Olá {{name}}", modelId: MODEL, attempts: 2 }],
      ]),
    );
    expect(result.usage).toEqual(new Map([[MODEL, usageOf(2)]]));
  });

  it("reports a key still failing as a failed outcome with its placeholder problem, without throwing, as before", async () => {
    const reply = markerReply([
      ["catalog:0", "Guardar"],
      ["catalog:1", "Olá"],
    ]);
    const translator = scriptedTranslator([reply, markerReply([["catalog:1", "Olá"]])], { modelId: MODEL });
    const result = await translateCatalogEntries({ ...base, translator, entries, maxRetries: 1 });

    expect(result.tokenFailures.map(({ key }) => key)).toEqual(["greeting"]);
    expect(result.outcomes?.get("greeting")).toEqual({ status: "failed", reasons: ["missing {{name}}"], modelId: MODEL, attempts: 2 });
    expect(result.outcomes?.get("save")).toMatchObject({ status: "translated", attempts: 1 });
  });

  it("counts each message's calls across an output-exhaustion split", async () => {
    const four = ["One", "Two", "Three", "Four"].map((source, index) => ({ key: `k${index}`, source }));
    const exhausted = new OutputExhaustedError({ modelId: MODEL, maxTokens: 64 });
    const translator = scriptedTranslator([exhausted, prefixReply("PT:"), prefixReply("PT:")], { modelId: MODEL, info: USAGE });
    const result = await translateCatalogEntries({ ...base, translator, entries: four, maxRetries: 2 });

    expect([...(result.outcomes?.values() ?? [])].map(({ status, attempts, modelId }) => ({ status, attempts, modelId }))).toEqual(
      Array.from({ length: 4 }, () => ({ status: "translated", attempts: 2, modelId: MODEL })),
    );
    expect(result.usage?.get(MODEL)).toEqual(usageOf(3));
  });
});

describe("malformed replies", () => {
  const segments: Segment[] = [
    { id: "a", text: "Alpha" },
    { id: "b", text: "Beta" },
  ];

  it("accepts nothing from a reply with a missing marker and takes both segments from the retry", async () => {
    const translator = scriptedTranslator([markerReply([["a", "PRIMEIRO"]]), prefixReply("PT:")], { modelId: MODEL });
    const result = await translateSegments({ ...base, translator, segments, maxRetries: 1 });

    expect(Object.fromEntries(result.translations)).toEqual({ a: "PT:Alpha", b: "PT:Beta" });
    expect([...(result.outcomes?.values() ?? [])].map(({ attempts }) => attempts)).toEqual([2, 2]);
  });

  const deepSeekStreamCutShort = () =>
    createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      maxTokens: 512,
      fetchImpl: fakeFetch(() =>
        sseResponse([`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "@@a@@\nOlá" } }] })}\n\n`]),
      ),
    });
  const unparseableJson = () =>
    createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      maxTokens: 512,
      fetchImpl: fakeFetch(() => new Response("<html>busy</html>", { headers: { "Content-Type": "application/json" } })),
    });
  const missingMarker = () => scriptedTranslator(Array.from({ length: 3 }, () => markerReply([["a", "Olá"]])));

  it.each([
    ["a missing marker", missingMarker, '[polystella] model omitted segment "b" from response.'],
    ["unparseable JSON", unparseableJson, "Unexpected token"],
    ["an interrupted stream", deepSeekStreamCutShort, "[polystella] Workers AI stream ended before the model finished its reply"],
  ])("establishes no accepted segment from %s, and fails each segment with only the error's first line", async (_kind, create, reason) => {
    const failing: Translator = create();
    await expect(translateSegments({ ...base, translator: create(), segments, maxRetries: 1 })).rejects.toThrow();
    const result = await translateSegments({ ...base, translator: failing, segments, maxRetries: 1, partialResults: true });

    expect(result.translations.size).toBe(0);
    for (const id of ["a", "b"]) {
      const outcome = result.outcomes?.get(id);
      expect(outcome).toMatchObject({ status: "failed", attempts: 2, modelId: failing.modelId });
      const reasons = outcome?.status === "failed" ? outcome.reasons : [];
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain(reason);
      expect(reasons[0]).not.toContain("\n");
    }
  });
});

describe("one budget per batch for splits, retries and corrections", () => {
  const segments: Segment[] = [
    { id: "a", text: "Alpha" },
    { id: "b", text: "Beta" },
    { id: "c", text: "See <b>Gamma</b>", markup: "html" },
    { id: "d", text: "Delta" },
  ];
  const script = () =>
    scriptedTranslator(
      [
        new OutputExhaustedError({ modelId: MODEL, maxTokens: 64 }),
        answerBreaking(() => false),
        answerBreaking((id) => id === "c"),
        answerBreaking((id) => id === "c"),
        answerBreaking(() => false),
      ],
      { modelId: MODEL, info: USAGE },
    );

  it("splits on exhaustion and resends a correction from the same budget, which is never reset", async () => {
    const translator = script();
    const result = await translateSegments({ ...base, translator, segments, maxRetries: 3, partialResults: true });

    // The whole batch, its two halves, then one corrective resend of c: four calls for maxRetries 3, never a fifth.
    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([
      ["a", "b", "c", "d"],
      ["a", "b"],
      ["c", "d"],
      ["c"],
    ]);
    expect(translator.calls[3]?.systemPrompt).toContain("- Segment c");
    expect([...result.translations.keys()]).toEqual(["a", "b", "d"]);
    expect(result.outcomes?.get("a")).toEqual({ status: "translated", translation: "PT:Alpha", modelId: MODEL, attempts: 2 });
    const gamma = result.outcomes?.get("c");
    expect(gamma).toMatchObject({ status: "failed", modelId: MODEL, attempts: 3 });
    expect(gamma?.status === "failed" ? gamma.reasons.join(" ") : "").toMatch(/ps_1/);
    expect(result.usage).toEqual(new Map([[MODEL, usageOf(4)]]));
  });

  it("throws the same error as before without partialResults, after the same calls", async () => {
    const translator = script();
    const error = await caught(translateSegments({ ...base, translator, segments, maxRetries: 3 }));

    expect(error).toBeInstanceOf(InlineMarkupError);
    expect(translator.calls).toHaveLength(4);
  });

  it("gives no corrective resend once the split has spent the batch's budget", async () => {
    const translator = script();
    const result = await translateSegments({ ...base, translator, segments, maxRetries: 2, partialResults: true });

    expect(translator.calls).toHaveLength(3);
    expect(result.outcomes?.get("c")).toMatchObject({ status: "failed", attempts: 2 });
    expect(result.outcomes?.get("d")).toMatchObject({ status: "translated", attempts: 2 });

    const throwing = script();
    expect(await caught(translateSegments({ ...base, translator: throwing, segments, maxRetries: 2 }))).toBeInstanceOf(InlineMarkupError);
    expect(throwing.calls).toHaveLength(3);
  });

  it("gives no corrective resend when the batch's budget is spent", async () => {
    const translator = scriptedTranslator([answerBreaking((id) => id === "c")], { modelId: MODEL });
    const result = await translateSegments({ ...base, translator, segments, partialResults: true });

    expect(translator.calls).toHaveLength(1);
    expect(result.outcomes?.get("c")).toMatchObject({ status: "failed", attempts: 1 });
  });
});

describe("partial results", () => {
  const providerFailure = () =>
    new Error("[polystella] Workers AI request failed: 500 Internal Server Error\nresponse body the editor must not see");

  it("throws a catalog batch's provider failure by default, and with partialResults keeps the other batches", async () => {
    const entries = [
      { key: "save", source: "Save" },
      { key: "open", source: "Open" },
    ];
    const replies = () => [markerReply([["catalog:0", "Guardar"]]), providerFailure()];
    const options = { ...base, entries, maxSegmentsPerBatch: 1 };
    await expect(translateCatalogEntries({ ...options, translator: scriptedTranslator(replies()) })).rejects.toThrow("500");

    const result = await translateCatalogEntries({
      ...options,
      translator: scriptedTranslator(replies(), { modelId: MODEL }),
      partialResults: true,
    });
    expect(result.translations).toEqual(new Map([["save", "Guardar"]]));
    expect(result.tokenFailures).toEqual([]);
    expect(result.outcomes?.get("open")).toEqual({
      status: "failed",
      reasons: ["[polystella] Workers AI request failed: 500 Internal Server Error"],
      modelId: MODEL,
      attempts: 1,
    });
  });

  it("keeps concurrent batches running when one fails, and fails only its segments", async () => {
    const groups = ["a", "b", "c"].map((id): Segment[] => [{ id, text: id.toUpperCase() }]);
    const calls: string[] = [];
    const translator: Translator = {
      modelId: MODEL,
      async translate(_system, user) {
        const [only] = promptSegments(user);
        calls.push(only?.id ?? "");
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (only?.id === "b") throw providerFailure();
        return markerReply([[only?.id ?? "", `PT:${only?.text ?? ""}`]]);
      },
    };
    const result = await translateSegments({
      ...base,
      translator,
      segments: groups.flat(),
      groups,
      inputTokenBudget: 1,
      concurrency: 2,
      partialResults: true,
    });

    expect(calls.sort()).toEqual(["a", "b", "c"]);
    expect(Object.fromEntries(result.translations)).toEqual({ a: "PT:A", c: "PT:C" });
    expect(result.outcomes?.get("b")).toMatchObject({
      status: "failed",
      reasons: ["[polystella] Workers AI request failed: 500 Internal Server Error"],
    });
  });

  it("still throws a permanent provider error", async () => {
    const segments: Segment[] = [{ id: "a", text: "Alpha" }];
    await expect(
      translateSegments({
        ...base,
        translator: scriptedTranslator([new PermanentProviderError("bad credentials")]),
        segments,
        partialResults: true,
      }),
    ).rejects.toThrow("bad credentials");
    await expect(
      translateCatalogEntries({
        ...base,
        translator: scriptedTranslator([new PermanentProviderError("bad credentials")]),
        entries: [{ key: "a", source: "Alpha" }],
        partialResults: true,
      }),
    ).rejects.toThrow("bad credentials");
  });

  it("returns a failed JSON field as a failed outcome, and applying the rest keeps its source text", async () => {
    const source = JSON.stringify({ title: "Your basket", note: "Read <b>this</b> first", sku: "B-1" });
    const parsed = jsonAdapter.parse(source);
    const segments = jsonAdapter
      .extractSegments(parsed, source, { sourcePath: "basket.json", translatableKeys: { "basket.json": ["title", "note"] } })
      .map((segment): Segment => ({ ...segment, markup: "html" }));
    const replies = () => Array.from({ length: 2 }, () => answerBreaking((id) => id === "note"));
    await expect(translateSegments({ ...base, translator: scriptedTranslator(replies()), segments, maxRetries: 1 })).rejects.toBeInstanceOf(
      InlineMarkupError,
    );

    const result = await translateSegments({
      ...base,
      translator: scriptedTranslator(replies()),
      segments,
      maxRetries: 1,
      partialResults: true,
    });
    expect(result.outcomes?.get("note")).toMatchObject({ status: "failed", attempts: 2 });
    expect(result.outcomes?.get("title")).toMatchObject({ status: "translated", translation: "PT:Your basket" });
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, source, result.translations))).toEqual({
      title: "PT:Your basket",
      note: "Read <b>this</b> first",
      sku: "B-1",
    });
  });
});

describe("each check maps into the outcome", () => {
  it("fails a strict glossary miss and a blocking finding, and keeps warnings and advisory findings", async () => {
    const glossary: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: { edge: "bordure", node: { translation: "nœud", warnOnly: true } },
    };
    const segments: Segment[] = [
      { id: "strict", text: "the edge" },
      { id: "warn", text: "a node" },
      { id: "advised", text: "Save" },
      { id: "blocked", text: "Buy now" },
    ];
    const reply = markerReply([
      ["strict", "le bord"],
      ["warn", "un sommet"],
      ["advised", "Enregistrer"],
      ["blocked", "Acheter maintenant tout de suite"],
    ]);
    const advisory: TranslationFinding = { id: "advised", severity: "advisory", message: "consider a shorter word" };
    const blocking: TranslationFinding = { id: "blocked", severity: "blocking", message: "longer than 12 characters" };
    const result = await translateSegments({
      ...base,
      targetLocale: "fr",
      glossary,
      translator: scriptedTranslator([reply], { modelId: MODEL }),
      segments,
      validator: () => [advisory, blocking],
      partialResults: true,
    });

    expect(result.outcomes?.get("strict")).toEqual({
      status: "failed",
      reasons: ['"edge" must be translated as "bordure"'],
      modelId: MODEL,
      attempts: 1,
    });
    expect(result.outcomes?.get("warn")).toMatchObject({ status: "translated", warnings: [expect.stringContaining('"node"')] });
    expect(result.outcomes?.get("advised")).toMatchObject({ status: "translated", findings: [advisory] });
    expect(result.outcomes?.get("blocked")).toEqual({
      status: "failed",
      reasons: ["longer than 12 characters"],
      modelId: MODEL,
      attempts: 1,
      findings: [blocking],
    });
    expect([...result.translations.keys()]).toEqual(["warn", "advised"]);
  });
});

describe("cancellation with partial results", () => {
  /** Cancels the run during its first call, as a user closing the page would. */
  const cancellingTranslator = (controller: AbortController): Translator & { calls: number } => {
    const translator = {
      modelId: MODEL,
      calls: 0,
      async translate(_system: string, _user: string, signal?: AbortSignal) {
        translator.calls += 1;
        controller.abort();
        signal?.throwIfAborted();
        return "";
      },
    };
    return translator;
  };

  it("stops at once on the segment path", async () => {
    const controller = new AbortController();
    const translator = cancellingTranslator(controller);
    const groups = ["a", "b"].map((id): Segment[] => [{ id, text: id }]);
    const run = translateSegments({
      ...base,
      translator,
      segments: groups.flat(),
      groups,
      inputTokenBudget: 1,
      maxRetries: 2,
      partialResults: true,
      signal: controller.signal,
    });

    await expect(run).rejects.toHaveProperty("name", "AbortError");
    expect(translator.calls).toBe(1);
  });

  it("stops at once on the catalog path", async () => {
    const controller = new AbortController();
    const translator = cancellingTranslator(controller);
    const run = translateCatalogEntries({
      ...base,
      translator,
      entries: [
        { key: "a", source: "A" },
        { key: "b", source: "B" },
      ],
      maxSegmentsPerBatch: 1,
      maxRetries: 2,
      partialResults: true,
      signal: controller.signal,
    });

    await expect(run).rejects.toHaveProperty("name", "AbortError");
    expect(translator.calls).toBe(1);
  });
});

const providerFailure = () =>
  new Error("[polystella] Workers AI request failed: 500 Internal Server Error\nresponse body the editor must not see");

describe("a provider failure on a corrective resend in a catalog", () => {
  const entries = [
    { key: "save", source: "Save" },
    { key: "greeting", source: "Hello {{name}}" },
    { key: "farewell", source: "Bye {{name}}" },
  ];
  const firstReply = markerReply([
    ["catalog:0", "Guardar"],
    ["catalog:1", "Olá"],
    ["catalog:2", "Adeus"],
  ]);

  it("keeps the accepted message and fails the others with their last problems, then the error's first line", async () => {
    const translator = scriptedTranslator([firstReply, providerFailure()], { modelId: MODEL });
    const result = await translateCatalogEntries({ ...base, translator, entries, maxRetries: 1, partialResults: true });

    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["catalog:1", "catalog:2"]);
    expect(result.translations).toEqual(new Map([["save", "Guardar"]]));
    expect(result.tokenFailures).toEqual([]);
    expect(result.outcomes?.get("save")).toEqual({ status: "translated", translation: "Guardar", modelId: MODEL, attempts: 1 });
    for (const key of ["greeting", "farewell"]) {
      expect(result.outcomes?.get(key)).toEqual({
        status: "failed",
        reasons: ["missing {{name}}", "[polystella] Workers AI request failed: 500 Internal Server Error"],
        modelId: MODEL,
        attempts: 2,
      });
    }
  });

  it("throws the provider error without partialResults", async () => {
    const translator = scriptedTranslator([firstReply, providerFailure()]);
    await expect(translateCatalogEntries({ ...base, translator, entries, maxRetries: 1 })).rejects.toThrow("500");
  });
});

describe("failures partialResults never turns into outcomes", () => {
  const segments: Segment[] = [{ id: "a", text: "Alpha" }];
  const entries = [{ key: "a", source: "Alpha" }];
  const validators: Array<[string, () => readonly TranslationFinding[], string]> = [
    [
      "throws",
      () => {
        throw new Error("validator broke");
      },
      "validator broke",
    ],
    ["names a segment it was not given", () => [{ id: "zzz", severity: "blocking", message: "x" }], 'finding for "zzz"'],
    ["returns an unknown severity", () => [{ id: "a", severity: "fatal" as "blocking", message: "x" }], 'severity "fatal"'],
  ];

  it.each(validators)("rethrows a validator that %s, on the segment path, without a resend", async (_name, validator, message) => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    await expect(translateSegments({ ...base, translator, segments, validator, maxRetries: 1, partialResults: true })).rejects.toThrow(
      message,
    );
    expect(translator.calls).toHaveLength(1);
  });

  it.each(validators)("rethrows a validator that %s, on the catalog path, without a retry", async (_name, validator, message) => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    await expect(translateCatalogEntries({ ...base, translator, entries, validator, maxRetries: 1, partialResults: true })).rejects.toThrow(
      message,
    );
    expect(translator.calls).toHaveLength(1);
  });

  it("rethrows a validator that throws after a corrective resend, keeping nothing", async () => {
    const translator = scriptedTranslator([answerBreaking(() => true), prefixReply("PT:")]);
    const validator = () => {
      throw new Error("validator broke");
    };
    const markup: Segment[] = [{ id: "a", text: "See <b>Alpha</b>", markup: "html" }];
    await expect(
      translateSegments({ ...base, translator, segments: markup, validator, maxRetries: 2, partialResults: true }),
    ).rejects.toThrow("validator broke");
    expect(translator.calls).toHaveLength(2);
  });

  it("rethrows PromptTooLargeError before any call", async () => {
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const error = await caught(translateSegments({ ...base, translator, segments, maxPromptTokens: 1, partialResults: true }));

    expect(error).toBeInstanceOf(PromptTooLargeError);
    expect(translator.calls).toHaveLength(0);
  });

  it("rethrows PromptTooLargeError when only a corrective resend outgrows the ceiling", async () => {
    const markup: Segment[] = [{ id: "a", text: "See <b>Alpha</b>", markup: "html" }];
    const sizing = scriptedTranslator([prefixReply("PT:")]);
    await translateSegments({ ...base, translator: sizing, segments: markup });
    // The first request fits exactly; the resend adds the correction to the same prompt.
    const maxPromptTokens = estimatePromptTokens(sizing.calls[0]!);
    const translator = scriptedTranslator([answerBreaking(() => true), prefixReply("PT:")]);
    const error = await caught(
      translateSegments({ ...base, translator, segments: markup, maxRetries: 1, maxPromptTokens, partialResults: true }),
    );

    expect(error).toBeInstanceOf(PromptTooLargeError);
    expect(translator.calls).toHaveLength(1);
  });
});

describe("the model of each reply", () => {
  /** Reports `model-N` while its Nth call runs, as a provider that falls back to another model would. */
  const switchingTranslator = (replies: Parameters<typeof scriptedTranslator>[0]): Translator & { calls: RecordedCall[] } => {
    const inner = scriptedTranslator(replies, { info: USAGE });
    let call = 0;
    return {
      get modelId() {
        return `model-${call}`;
      },
      calls: inner.calls,
      translate(system, user, signal, onResponse) {
        call += 1;
        return inner.translate(system, user, signal, onResponse);
      },
    };
  };
  const segments: Segment[] = [
    { id: "a", text: "Alpha" },
    { id: "b", text: "See <b>Beta</b>", markup: "html" },
  ];

  it("names the model that carried each kept reply, and counts usage per model", async () => {
    const translator = switchingTranslator([answerBreaking((id) => id === "b"), prefixReply("PT:")]);
    const result = await translateSegments({ ...base, translator, segments, maxRetries: 1 });

    expect(result.outcomes?.get("a")).toMatchObject({ status: "translated", modelId: "model-1", attempts: 1 });
    expect(result.outcomes?.get("b")).toMatchObject({ status: "translated", modelId: "model-2", attempts: 2 });
    expect(result.usage).toEqual(
      new Map([
        ["model-1", usageOf(1)],
        ["model-2", usageOf(1)],
      ]),
    );
  });

  it("names the last model that carried a failed segment, even when its call errored", async () => {
    const translator = switchingTranslator([answerBreaking((id) => id === "b"), providerFailure()]);
    const result = await translateSegments({ ...base, translator, segments, maxRetries: 1, partialResults: true });

    expect(result.outcomes?.get("a")).toMatchObject({ status: "translated", modelId: "model-1" });
    expect(result.outcomes?.get("b")).toMatchObject({ status: "failed", modelId: "model-2", attempts: 2 });
  });

  it("names the model that carried each kept message in a catalog", async () => {
    const translator = switchingTranslator([
      markerReply([
        ["catalog:0", "Guardar"],
        ["catalog:1", "Olá"],
      ]),
      markerReply([["catalog:1", "Olá {{name}}"]]),
    ]);
    const entries = [
      { key: "save", source: "Save" },
      { key: "greeting", source: "Hello {{name}}" },
    ];
    const result = await translateCatalogEntries({ ...base, translator, entries, maxRetries: 1 });

    expect(result.outcomes?.get("save")).toMatchObject({ modelId: "model-1", attempts: 1 });
    expect(result.outcomes?.get("greeting")).toMatchObject({ status: "translated", modelId: "model-2", attempts: 2 });
  });
});

describe("repeated corrective resends of one segment", () => {
  const markup: Segment = { id: "c", text: "See <b>Gamma</b>", markup: "html" };
  const segments: Segment[] = [{ id: "a", text: "Alpha" }, markup];

  it("counts a segment resent twice as three attempts and sums usage over the three calls", async () => {
    const translator = scriptedTranslator([answerBreaking((id) => id === "c"), answerBreaking((id) => id === "c"), prefixReply("PT:")], {
      modelId: MODEL,
      info: USAGE,
    });
    const result = await translateSegments({ ...base, translator, segments, maxRetries: 2 });

    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([["a", "c"], ["c"], ["c"]]);
    expect(result.outcomes?.get("a")).toMatchObject({ status: "translated", attempts: 1 });
    expect(result.outcomes?.get("c")).toMatchObject({ status: "translated", translation: "PT:See <b>Gamma</b>", attempts: 3 });
    expect(result.usage).toEqual(new Map([[MODEL, usageOf(3)]]));
  });

  it("resends a segment a validator blocks after its markup was fixed, and keeps only the last check's findings", async () => {
    const translator = scriptedTranslator([answerBreaking((id) => id === "c"), prefixReply("PT:"), prefixReply("OK:")], { modelId: MODEL });
    const validator = ({
      translations,
    }: {
      translations: ReadonlyArray<{ segment: Segment; translation: string }>;
    }): TranslationFinding[] =>
      translations.flatMap(({ segment, translation }): TranslationFinding[] => {
        if (segment.id !== "c") return [];
        return translation.startsWith("PT:")
          ? [{ id: "c", severity: "blocking", message: "pass two is too formal" }]
          : [{ id: "c", severity: "advisory", message: "pass three note" }];
      });
    const result = await translateSegments({ ...base, translator, segments, validator, maxRetries: 2 });

    expect(translator.calls).toHaveLength(3);
    expect(translator.calls[2]?.systemPrompt).toContain("pass two is too formal");
    expect(translator.calls[2]?.systemPrompt).not.toMatch(/Problem: .*ps_/);
    expect(result.outcomes?.get("c")).toEqual({
      status: "translated",
      translation: "OK:See <b>Gamma</b>",
      modelId: MODEL,
      attempts: 3,
      findings: [{ id: "c", severity: "advisory", message: "pass three note" }],
    });
  });

  it("fails that segment with only its last problem when the budget ends on the block", async () => {
    const translator = scriptedTranslator([answerBreaking((id) => id === "c"), prefixReply("PT:")], { modelId: MODEL });
    const blocking: TranslationFinding = { id: "c", severity: "blocking", message: "pass two is too formal" };
    const result = await translateSegments({
      ...base,
      translator,
      segments,
      validator: ({ translations }) => translations.filter(({ segment }) => segment.id === "c").map(() => blocking),
      maxRetries: 1,
      partialResults: true,
    });

    expect(result.outcomes?.get("c")).toEqual({
      status: "failed",
      reasons: ["pass two is too formal"],
      modelId: MODEL,
      attempts: 2,
      findings: [blocking],
    });
    expect([...result.translations.keys()]).toEqual(["a"]);
  });
});

describe("translateUiStringsForLocale with partialResults", () => {
  it("leaves failed keys out of dict and filled, and reports outcomes only for the empty keys", async () => {
    const translator = scriptedTranslator(
      [
        markerReply([
          ["catalog:0", "Olá"],
          ["catalog:1", "Abrir"],
        ]),
        providerFailure(),
      ],
      { modelId: MODEL },
    );
    const result = await translateUiStringsForLocale({
      ...base,
      translator,
      sourceDict: { save: "Save", greeting: "Hello {{name}}", open: "Open", close: "Close" },
      localeDict: { save: "Guardar", greeting: "", close: "" },
      maxSegmentsPerBatch: 2,
      partialResults: true,
    });

    expect(result.dict).toEqual({ save: "Guardar", greeting: "", close: "", open: "Abrir" });
    expect(result.filled).toEqual(["open"]);
    expect(result.tokenFailures.map(({ key }) => key)).toEqual(["greeting"]);
    expect([...(result.outcomes?.keys() ?? [])]).toEqual(["greeting", "open", "close"]);
    expect(result.outcomes?.get("greeting")).toMatchObject({ status: "failed", reasons: ["missing {{name}}"], attempts: 1 });
    expect(result.outcomes?.get("open")).toMatchObject({ status: "translated", translation: "Abrir" });
    expect(result.outcomes?.get("close")).toEqual({
      status: "failed",
      reasons: ["[polystella] Workers AI request failed: 500 Internal Server Error"],
      modelId: MODEL,
      attempts: 1,
    });
  });

  it("has no outcomes when nothing is empty", async () => {
    const translator = scriptedTranslator([]);
    const result = await translateUiStringsForLocale({
      ...base,
      translator,
      sourceDict: { save: "Save" },
      localeDict: { save: "Guardar" },
      partialResults: true,
    });

    expect(result.outcomes).toEqual(new Map());
    expect(result.filled).toEqual([]);
    expect(translator.calls).toHaveLength(0);
  });
});

describe("a corrective resend split to fit the prompt ceiling", () => {
  // Each correction quotes a 4000-character answer, so the two resent segments fit only one per request.
  const segments = ["a", "c"].map((id): Segment => ({
    id,
    text: `Read [the ${id} guide](https://example.com/${id}).`,
    markup: "markdown",
  }));
  const longAnswers = ({ userPrompt }: RecordedCall): string =>
    markerReply(promptSegments(userPrompt).map(({ id }) => [id, "x".repeat(4000)]));
  const options = { ...base, segments, maxRetries: 2, maxPromptTokens: 1800 };
  const unavailable = () => new Error("[polystella] Workers AI request failed: 503 Service Unavailable");

  it("never spends more than the batch's budget when the split requests run at once and one is retried", async () => {
    const translator = scriptedTranslator([longAnswers, unavailable(), prefixReply("PT:"), prefixReply("PT:")], { modelId: MODEL });
    const result = await translateSegments({ ...options, translator, concurrency: 2, partialResults: true });

    expect(translator.calls).toHaveLength(3);
    expect(result.outcomes?.get("c")).toMatchObject({ status: "translated", attempts: 2 });
    const a = result.outcomes?.get("a");
    expect(a).toMatchObject({ status: "failed", attempts: 2 });
    expect(a?.status === "failed" ? a.reasons.at(-1) : undefined).toBe("[polystella] Workers AI request failed: 503 Service Unavailable");
  });

  it("lets only one of two failed split requests retry when the budget has one call left", async () => {
    const translator = scriptedTranslator([longAnswers, unavailable(), unavailable(), prefixReply("PT:"), prefixReply("PT:")], {
      modelId: MODEL,
    });
    const result = await translateSegments({ ...options, maxRetries: 3, translator, concurrency: 2, partialResults: true });

    // One first call, both halves, then one retry: four calls for maxRetries 3, never a fifth.
    expect(translator.calls).toHaveLength(4);
    const statuses = [...(result.outcomes?.values() ?? [])].map(({ status }) => status).sort();
    expect(statuses).toEqual(["failed", "translated"]);
  });

  it("skips a split request whose batch's budget is spent, and its segment keeps its earlier problem", async () => {
    const replies = () => [longAnswers, unavailable(), prefixReply("PT:")];
    const translator = scriptedTranslator(replies(), { modelId: MODEL });
    const result = await translateSegments({ ...options, translator, partialResults: true });

    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([["a", "c"], ["a"], ["a"]]);
    expect(result.outcomes?.get("a")).toMatchObject({ status: "translated", attempts: 3 });
    const c = result.outcomes?.get("c");
    expect(c).toMatchObject({ status: "failed", attempts: 1 });
    expect(c?.status === "failed" ? c.reasons.join(" ") : "").toMatch(/ps_1/);

    const error = await caught(translateSegments({ ...options, translator: scriptedTranslator(replies()) }));
    expect(error).toBeInstanceOf(InlineMarkupError);
    expect(error instanceof InlineMarkupError ? error.corrections.map(({ id }) => id) : []).toEqual(["c"]);
  });
});

describe("parsed replies to smaller catalog requests", () => {
  const splitThenFail = () =>
    scriptedTranslator([
      new OutputExhaustedError({ modelId: MODEL, maxTokens: 64 }),
      prefixReply("PT:"),
      new Error("[polystella] Workers AI request failed: 503 Service Unavailable"),
    ]);
  const four = ["One", "Two", "Three", "Four"].map((source, index) => ({ key: `k${index}`, source }));

  it.each([
    [
      "throws",
      () => {
        throw new TypeError("wordlist missing");
      },
      TypeError,
      "wordlist missing",
    ],
    ["returns a finding for an unknown key", () => [{ id: "nope", severity: "blocking" as const, message: "x" }], Error, "nope"],
  ])("rethrows a validator that %s while checking them, not a stop-retrying wrapper", async (_name, validator, kind, message) => {
    const run = translateCatalogEntries({
      ...base,
      translator: splitThenFail(),
      entries: four,
      maxRetries: 2,
      partialResults: true,
      validator,
    });
    const error = await caught(run);
    expect(error).toBeInstanceOf(kind);
    expect(error).not.toHaveProperty("name", "AbortError");
    expect(String(error)).toContain(message);
  });

  it("keeps the half that answered when the other half's provider call still fails", async () => {
    const four = ["One", "Two", "Three", "Four"].map((source, index) => ({ key: `k${index}`, source }));
    const exhausted = new OutputExhaustedError({ modelId: MODEL, maxTokens: 64 });
    const failure = new Error("[polystella] Workers AI request failed: 503 Service Unavailable\nbody");
    const translator = scriptedTranslator([exhausted, prefixReply("PT:"), failure], { modelId: MODEL });
    const result = await translateCatalogEntries({ ...base, translator, entries: four, maxRetries: 2, partialResults: true });

    expect(result.translations).toEqual(
      new Map([
        ["k0", "PT:One"],
        ["k1", "PT:Two"],
      ]),
    );
    expect(result.tokenFailures).toEqual([]);
    expect(result.outcomes?.get("k0")).toMatchObject({ status: "translated", attempts: 2 });
    expect(result.outcomes?.get("k3")).toEqual({
      status: "failed",
      reasons: ["[polystella] Workers AI request failed: 503 Service Unavailable"],
      modelId: MODEL,
      attempts: 2,
    });
  });
});
