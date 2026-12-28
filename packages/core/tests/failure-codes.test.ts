import { describe, expect, it } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale, type TranslateCatalogEntriesOptions } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  estimatePromptTokens,
  InlineMarkupError,
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  PromptTooLargeError,
  TRANSLATION_FAILURE_CODES,
  translateSegments,
  type Glossary,
  type Segment,
  type TranslateSegmentsOptions,
  type TranslationFailureCode,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { createAnthropicTranslator } from "../src/providers/anthropic.js";
import { createWorkersAIHttpTranslator } from "../src/providers/workers-ai.js";
import {
  fakeFetch,
  jsonResponse,
  markerReply,
  prefixReply,
  promptSegments,
  scriptedTranslator,
  type ScriptedReply,
} from "./fixtures/engine/fakes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT", partialResults: true };
const basket: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { Basket: "Cesto" } };
const blockAll: TranslationValidator = ({ translations }) =>
  translations.map(({ segment }) => ({ id: segment.id, severity: "blocking", message: "too formal" }));
const exhausted = () => new OutputExhaustedError({ modelId: "test/scripted", maxTokens: 64 });

const codesOf = (outcome: TranslationOutcome | undefined) => (outcome?.status === "failed" ? outcome.codes : outcome?.status);
const allCodes = (outcomes: ReadonlyMap<string, TranslationOutcome> | undefined) =>
  Object.fromEntries([...(outcomes ?? [])].map(([id, outcome]) => [id, codesOf(outcome)]));
const sentIds = (translator: { calls: Array<{ userPrompt: string }> }) =>
  translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id));

interface Case {
  name: string;
  codes: TranslationFailureCode[];
  source?: string;
  /** The reply's text for the one segment or message sent, or the whole scripted reply. */
  answer?: string;
  reply?: ScriptedReply;
  translator?: () => Translator;
}

/** A reply with a well-formed envelope and no text in it, as reasoning models send. */
const emptyWorkersAI = () =>
  createWorkersAIHttpTranslator({
    accountId: "acct",
    apiToken: "token",
    modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    maxTokens: 512,
    fetchImpl: fakeFetch(() => jsonResponse({ result: { choices: [{ finish_reason: "stop", message: { content: null } }] } })),
  });
const emptyAnthropic = () =>
  createAnthropicTranslator({
    apiKey: "key",
    modelId: "claude-sonnet-4-5",
    maxTokens: 512,
    fetchImpl: fakeFetch(() => jsonResponse({ stop_reason: "end_turn", content: [] })),
  });

const requestCases = (id: string): Case[] => [
  { name: "a reply with no text for it", codes: ["INCOMPLETE_REPLY"], reply: `@@${id}@@\n` },
  { name: "a reply without its marker", codes: ["INCOMPLETE_REPLY"], reply: "@@other@@\nOlá" },
  { name: "a reply without any marker", codes: ["INCOMPLETE_REPLY"], reply: "" },
  { name: "a Workers AI reply with no content", codes: ["INCOMPLETE_REPLY"], translator: emptyWorkersAI },
  { name: "an Anthropic reply with no text block", codes: ["INCOMPLETE_REPLY"], translator: emptyAnthropic },
  { name: "running out of output tokens", codes: ["OUTPUT_TOO_LONG"], reply: exhausted() },
  { name: "a provider failure", codes: ["PROVIDER_ERROR"], reply: new Error("503 Service Unavailable") },
  // Reads like another failure, but only where an error comes from decides its code.
  {
    name: "a provider failure worded like another",
    codes: ["PROVIDER_ERROR"],
    reply: new Error("ran out of output tokens: missing {{name}}"),
  },
];

const segmentCases: Array<Case & Partial<Omit<TranslateSegmentsOptions, "translator">>> = [
  { name: "lost markup", codes: ["MARKUP_MISMATCH"], source: "Read <b>this</b>", answer: "Leia isto" },
  { name: "a missed preferred translation", codes: ["GLOSSARY_MISMATCH"], source: "Basket", answer: "Carrinho", glossary: basket },
  {
    name: "a sentence that came back unchanged",
    codes: ["UNTRANSLATED"],
    source: "The bakery opens before sunrise.",
    answer: "The bakery opens before sunrise.",
  },
  { name: "a host's blocking finding", codes: ["BLOCKED_BY_VALIDATOR"], answer: "Guardar", validator: blockAll },
  { name: "a prompt over the ceiling", codes: ["SEGMENT_TOO_LARGE"], maxPromptTokens: 1 },
  { name: "a deadline that has passed", codes: ["DEADLINE_EXCEEDED"], deadline: 0 },
  {
    name: "a missed preferred translation and lost markup at once",
    codes: ["GLOSSARY_MISMATCH", "MARKUP_MISMATCH"],
    source: "<b>Basket</b>",
    answer: "Carrinho",
    glossary: basket,
  },
  ...requestCases("a"),
];

const catalogCases: Array<Case & Partial<Omit<TranslateCatalogEntriesOptions, "translator">>> = [
  { name: "a lost placeholder", codes: ["PLACEHOLDER_MISMATCH"], source: "Hi {{name}}", answer: "Olá" },
  { name: "a repeated placeholder", codes: ["PLACEHOLDER_MISMATCH"], source: "Hi {{name}}", answer: "Olá {{name}} {{name}}" },
  { name: "a lost numbered tag", codes: ["PLACEHOLDER_MISMATCH"], source: "Read <0>this</0>", answer: "Leia isto" },
  { name: "a placeholder an apostrophe hides", codes: ["PLACEHOLDER_MISMATCH"], source: "Hi {{name}}", answer: "D'{{name}}" },
  {
    name: "a lost placeholder in a source that isn't a message",
    codes: ["PLACEHOLDER_MISMATCH"],
    source: "{{count, plural, {{name}}",
    answer: "Olá",
  },
  { name: "a stray brace", codes: ["INVALID_MESSAGE"], source: "Hi {{name}}", answer: "Olá {{name}}}}" },
  {
    name: "invalid message syntax",
    codes: ["INVALID_MESSAGE"],
    source: "{{count, plural, one {# book} other {# books}}}",
    answer: "{{count, plural, one {# livro}",
  },
  {
    name: "a missing plural branch",
    codes: ["INVALID_MESSAGE"],
    source: "{{count, plural, one {# book} other {# books}}}",
    answer: "{{count, plural, other {# livros}}}",
  },
  { name: "a lost ICU placeholder", codes: ["PLACEHOLDER_MISMATCH"], source: "Hi {name}", answer: "Olá", messageSyntax: "icu" },
  {
    name: "invalid ICU syntax",
    codes: ["INVALID_MESSAGE"],
    source: "{count, plural, one {# book} other {# books}}",
    answer: "{count, plural, one {# livro}",
    messageSyntax: "icu",
  },
  {
    name: "a missing ICU plural branch",
    codes: ["INVALID_MESSAGE"],
    source: "{count, plural, one {# book} other {# books}}",
    answer: "{count, plural, other {# livros}}",
    messageSyntax: "icu",
  },
  { name: "an invalid ICU source", codes: ["INVALID_SOURCE_MESSAGE"], source: "Hi {name", messageSyntax: "icu" },
  { name: "a missed preferred translation", codes: ["GLOSSARY_MISMATCH"], source: "Basket", answer: "Carrinho", glossary: basket },
  {
    name: "a sentence that came back unchanged",
    codes: ["UNTRANSLATED"],
    source: "The bakery opens before sunrise.",
    answer: "The bakery opens before sunrise.",
  },
  { name: "a host's blocking finding", codes: ["BLOCKED_BY_VALIDATOR"], answer: "Guardar", validator: blockAll },
  { name: "a prompt over the ceiling", codes: ["SEGMENT_TOO_LARGE"], source: "word ".repeat(8000) },
  {
    name: "a lost placeholder, a missing plural branch and a missed preferred translation at once",
    codes: ["PLACEHOLDER_MISMATCH", "INVALID_MESSAGE", "GLOSSARY_MISMATCH"],
    source: "Basket of {{name}}: {{count, plural, one {# book} other {# books}}}",
    answer: "Carrinho: {{count, plural, other {# livros}}}",
    glossary: basket,
  },
  ...requestCases("catalog:0"),
];

const scripted = (id: string, { answer, reply, translator }: Case): Translator =>
  translator?.() ?? scriptedTranslator(reply !== undefined ? [reply] : answer === undefined ? [] : [markerReply([[id, answer]])]);

describe("the code of each failure", () => {
  it.each(segmentCases)("on a segment, $name gives $codes", async (testCase) => {
    const { name: _name, codes, source = "Save", answer: _answer, reply: _reply, translator: _translator, ...options } = testCase;
    const segments: Segment[] = [{ id: "a", text: source, markup: "html" }];
    const { outcomes, translations } = await translateSegments({ ...base, ...options, segments, translator: scripted("a", testCase) });

    expect(codesOf(outcomes?.get("a"))).toEqual(codes);
    expect(translations.size).toBe(0);
  });

  it.each(catalogCases)("in a catalog, $name gives $codes", async (testCase) => {
    const { name: _name, codes, source = "Save", answer: _answer, reply: _reply, translator: _translator, ...options } = testCase;
    const { outcomes, translations } = await translateCatalogEntries({
      ...base,
      ...options,
      entries: [{ key: "k", source }],
      translator: scripted("catalog:0", testCase),
    });

    expect(codesOf(outcomes?.get("k"))).toEqual(codes);
    expect(translations.size).toBe(0);
  });

  it("recognises output exhaustion and an incomplete reply thrown by another copy of Core", async () => {
    for (const [tag, code] of [
      ["OutputExhaustedError", "OUTPUT_TOO_LONG"],
      ["IncompleteReplyError", "INCOMPLETE_REPLY"],
    ]) {
      const foreign = () => scriptedTranslator([Object.assign(new Error("from another copy"), { _tag: tag })]);
      const document = await translateSegments({ ...base, segments: [{ id: "a", text: "Save" }], translator: foreign() });
      expect(codesOf(document.outcomes?.get("a"))).toEqual([code]);
      const catalog = await translateCatalogEntries({ ...base, entries: [{ key: "k", source: "Save" }], translator: foreign() });
      expect(codesOf(catalog.outcomes?.get("k"))).toEqual([code]);
    }
  });

  it("covers every code", () => {
    expect(new Set([...segmentCases, ...catalogCases].flatMap(({ codes }) => codes))).toEqual(new Set(TRANSLATION_FAILURE_CODES));
  });

  it("lists a code once however many problems share it", async () => {
    const segments: Segment[] = [{ id: "a", text: "<b>Read</b> <i>this</i>", markup: "html" }];
    const { outcomes } = await translateSegments({ ...base, segments, translator: scriptedTranslator(["@@a@@\nLeia isto"]) });

    const outcome = outcomes?.get("a");
    expect(codesOf(outcome)).toEqual(["MARKUP_MISMATCH"]);
    expect(outcome?.status === "failed" ? outcome.reasons.length : 0).toBeGreaterThan(1);
  });
});

describe("codes across resends", () => {
  const unavailable = () => new Error("503 Service Unavailable");

  it("adds the resend's failure to the problems it could not fix", async () => {
    const segments: Segment[] = [{ id: "a", text: "Read <b>this</b>", markup: "html" }];
    const document = await translateSegments({
      ...base,
      segments,
      maxRetries: 1,
      translator: scriptedTranslator(["@@a@@\nLeia isto", unavailable()]),
    });
    expect(codesOf(document.outcomes?.get("a"))).toEqual(["MARKUP_MISMATCH", "PROVIDER_ERROR"]);

    const catalog = await translateCatalogEntries({
      ...base,
      entries: [{ key: "k", source: "Hi {{name}}" }],
      maxRetries: 1,
      translator: scriptedTranslator(["@@catalog:0@@\nOlá", unavailable()]),
    });
    expect(codesOf(catalog.outcomes?.get("k"))).toEqual(["PLACEHOLDER_MISMATCH", "PROVIDER_ERROR"]);
  });

  it("keeps only what the last answer got wrong", async () => {
    const { outcomes } = await translateCatalogEntries({
      ...base,
      glossary: basket,
      entries: [{ key: "k", source: "Basket of {{name}}" }],
      maxRetries: 1,
      translator: scriptedTranslator(["@@catalog:0@@\nCesto", "@@catalog:0@@\nCarrinho de {{name}}"]),
    });
    expect(codesOf(outcomes?.get("k"))).toEqual(["GLOSSARY_MISMATCH"]);
  });

  it("leaves no code behind when a fallback model rescues what the first model failed", async () => {
    const segments: Segment[] = [{ id: "a", text: "Read <b>this</b>", markup: "html" }];
    const document = await translateSegments({
      ...base,
      segments,
      maxRetries: 2,
      translator: scriptedTranslator(["@@a@@\nLeia isto", unavailable()], { modelId: "first" }),
      fallbackTranslators: [scriptedTranslator([prefixReply("PT:")], { modelId: "second" })],
    });
    expect(document.outcomes?.get("a")).toEqual({
      status: "translated",
      translation: "PT:Read <b>this</b>",
      modelId: "second",
      attempts: 3,
    });

    const catalog = await translateCatalogEntries({
      ...base,
      entries: [{ key: "k", source: "Hi {{name}}" }],
      maxRetries: 2,
      translator: scriptedTranslator(["@@catalog:0@@\nOlá", unavailable()], { modelId: "first" }),
      fallbackTranslators: [scriptedTranslator([prefixReply("PT:")], { modelId: "second" })],
    });
    expect(catalog.outcomes?.get("k")).toEqual({
      status: "translated",
      translation: "PT:Hi {{name}}",
      modelId: "second",
      attempts: 3,
    });
  });
});

describe("a segment too large for any prompt", () => {
  const big = "word ".repeat(2000);
  const segments: Segment[] = [
    { id: "before", text: "Save" },
    { id: "big", text: big },
    { id: "after", text: "The Basket" },
  ];
  const glossary: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { Basket: { translation: "Cesto", warnOnly: true } } };
  const options = { ...base, glossary, maxPromptTokens: 1500, inputTokenBudget: 100_000 };

  it("fails alone, unsent, while the rest of its group is translated with the group's glossary", async () => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({ ...options, segments, groups: [segments], translator });

    expect(sentIds(translator)).toEqual([["before"], ["after"]]);
    for (const { systemPrompt } of translator.calls) expect(systemPrompt).toContain("Basket -> Cesto");
    expect(allCodes(result.outcomes)).toEqual({ before: "translated", big: ["SEGMENT_TOO_LARGE"], after: "translated" });
    expect(result.outcomes?.get("big")).toEqual({
      status: "failed",
      codes: ["SEGMENT_TOO_LARGE"],
      reasons: [expect.stringMatching(/^\[polystella\] prompt for segment "big" is about \d+ tokens, over maxPromptTokens \(1500\)/)],
      attempts: 0,
    });
    expect([...result.translations.keys()]).toEqual(["before", "after"]);
    expect(result.batchCount).toBe(2);
  });

  it("makes no call when it is the only segment", async () => {
    const translator = scriptedTranslator([]);
    const result = await translateSegments({ ...options, segments: segments.slice(1, 2), translator });

    expect(translator.calls).toHaveLength(0);
    expect(result).toMatchObject({ translations: new Map(), batchCount: 0 });
    expect(allCodes(result.outcomes)).toEqual({ big: ["SEGMENT_TOO_LARGE"] });
  });

  it.each([
    ["alone", segments.slice(1, 2)],
    ["inside a group", segments],
  ])("without partialResults, %s, throws PromptTooLargeError before any call", async (_name, group) => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const run = translateSegments({ ...options, segments: group, groups: [group], translator, partialResults: false });

    await expect(run).rejects.toBeInstanceOf(PromptTooLargeError);
    await expect(run).rejects.toHaveProperty("segmentId", "big");
    expect(translator.calls).toHaveLength(0);
  });

  it("keeps its earlier problem, and the other segments, when only its corrective resend is too large", async () => {
    const markup: Segment[] = [
      { id: "ok", text: "Save" },
      { id: "a", text: "Read <b>this</b>", markup: "html" },
    ];
    const reply = markerReply([
      ["ok", "Guardar"],
      ["a", "Leia isto"],
    ]);
    const sizing = scriptedTranslator([prefixReply("PT:")]);
    await translateSegments({ ...base, translator: sizing, segments: markup });
    // The first request fits exactly; the resend adds the correction to a prompt about as long.
    const maxPromptTokens = estimatePromptTokens(sizing.calls[0]!);
    const run = (partialResults: boolean) => {
      const translator = scriptedTranslator([reply]);
      return {
        translator,
        result: translateSegments({ ...base, translator, segments: markup, maxRetries: 1, maxPromptTokens, partialResults }),
      };
    };

    const partial = run(true);
    expect(allCodes((await partial.result).outcomes)).toEqual({ ok: "translated", a: ["MARKUP_MISMATCH", "SEGMENT_TOO_LARGE"] });
    expect((await partial.result).outcomes?.get("a")).toMatchObject({ attempts: 1 });
    expect(partial.translator.calls).toHaveLength(1);

    const error = await run(false).result.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PromptTooLargeError);
    expect(error).not.toBeInstanceOf(InlineMarkupError);
  });
});

describe("a catalog message too large for any prompt", () => {
  const entries = [
    { key: "before", source: "Save" },
    { key: "big", source: "word ".repeat(8000) },
    { key: "after", source: "Open" },
  ];
  // One batch holds all three, so only the prompt ceiling can separate them.
  const options = { ...base, entries, inputTokenBudget: 100_000 };

  it("fails alone, unsent, while the rest of its batch is translated", async () => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateCatalogEntries({ ...options, translator });

    expect(sentIds(translator)).toEqual([["catalog:0"], ["catalog:2"]]);
    expect(allCodes(result.outcomes)).toEqual({ before: "translated", big: ["SEGMENT_TOO_LARGE"], after: "translated" });
    expect(result.outcomes?.get("big")).toEqual({
      status: "failed",
      codes: ["SEGMENT_TOO_LARGE"],
      reasons: [
        expect.stringMatching(
          /^\[polystella\] prompt for segment "big" is about \d+ tokens, over maxPromptTokens \(8000\).*raise maxPromptTokens\.$/,
        ),
      ],
      attempts: 0,
    });
    expect(result.tokenFailures).toEqual([]);
  });

  it("fits a ceiling the caller raises, and fails under one the caller lowers", async () => {
    const raised = scriptedTranslator([prefixReply("PT:")]);
    const fits = await translateCatalogEntries({ ...options, translator: raised, maxPromptTokens: 20_000 });
    expect(allCodes(fits.outcomes)).toEqual({ before: "translated", big: "translated", after: "translated" });
    expect(raised.calls).toHaveLength(1);

    const small = [{ key: "k", source: "Save" }];
    const lowered = await translateCatalogEntries({ ...options, entries: small, translator: scriptedTranslator([]), maxPromptTokens: 1 });
    expect(allCodes(lowered.outcomes)).toEqual({ k: ["SEGMENT_TOO_LARGE"] });
  });

  it("without partialResults, a ceiling the caller sets splits batches, and throws naming the key before any call", async () => {
    const fitting = entries.filter(({ key }) => key !== "big");
    const sizing = scriptedTranslator([prefixReply("PT:")]);
    await translateCatalogEntries({ ...options, entries: fitting, translator: sizing });
    const maxPromptTokens = estimatePromptTokens(sizing.calls[0]!) - 1;

    const splitting = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const split = { ...options, entries: fitting, translator: splitting, maxPromptTokens, partialResults: false };
    expect([...(await translateCatalogEntries(split)).translations.keys()]).toEqual(["before", "after"]);
    expect(sentIds(splitting)).toEqual([["catalog:0"], ["catalog:1"]]);

    const throwing = scriptedTranslator([]);
    const run = translateCatalogEntries({ ...options, translator: throwing, maxPromptTokens, partialResults: false });
    await expect(run).rejects.toBeInstanceOf(PromptTooLargeError);
    await expect(run).rejects.toHaveProperty("segmentId", "big");
    expect(throwing.calls).toHaveLength(0);
  });

  it("is sent with its batch when neither option is set, as before", async () => {
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const result = await translateCatalogEntries({ ...options, translator, partialResults: false });

    expect(sentIds(translator)).toEqual([["catalog:0", "catalog:1", "catalog:2"]]);
    expect(allCodes(result.outcomes)).toEqual({ before: "translated", big: "translated", after: "translated" });
  });

  it("splits a batch over the ceiling whose messages each fit", async () => {
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const halves = ["a", "b"].map((key) => ({ key, source: "word ".repeat(4000) }));
    const result = await translateCatalogEntries({ ...options, entries: halves, translator });

    expect(sentIds(translator)).toEqual([["catalog:0"], ["catalog:1"]]);
    expect(allCodes(result.outcomes)).toEqual({ a: "translated", b: "translated" });
    expect(result.batchCount).toBe(2);
  });
});

describe("every segment ends translated or failed with a code", () => {
  // What one call can do: answer, break the checks, leave a segment out, run out of tokens or fail.
  const moves: Record<string, ScriptedReply> = {
    answer: prefixReply("PT:"),
    breaks: ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id }) => [id, "simples"])),
    breaksFirst: ({ userPrompt }) =>
      markerReply(promptSegments(userPrompt).map(({ id, text }, index) => [id, index === 0 ? "simples" : `PT:${text}`])),
    omits: ({ userPrompt }) =>
      markerReply(
        promptSegments(userPrompt)
          .slice(1)
          .map(({ id, text }) => [id, `PT:${text}`]),
      ),
    exhausts: exhausted(),
    fails: new Error("503 Service Unavailable"),
  };
  const names = Object.keys(moves);
  const scripts = names.flatMap((a) => names.flatMap((b) => names.flatMap((c) => names.map((d) => [a, b, c, d]))));
  const texts = ["Save", "Read <0>this</0>", "Open <0>that</0>", "Close"];
  const blockClose: TranslationValidator = ({ translations }) =>
    translations.flatMap(({ segment }) =>
      segment.text === "Close" ? [{ id: segment.id, severity: "blocking" as const, message: "too formal" }] : [],
    );

  /** The code each reason these scripts can produce belongs to, so a stale or missing code shows. */
  const codeOfReason = (reason: string, checkCode: TranslationFailureCode): TranslationFailureCode => {
    if (/503|has no reply/.test(reason)) return "PROVIDER_ERROR";
    if (/ran out of output tokens/.test(reason)) return "OUTPUT_TOO_LONG";
    if (/omitted segment|no segment markers/.test(reason)) return "INCOMPLETE_REPLY";
    if (/over maxPromptTokens/.test(reason)) return "SEGMENT_TOO_LARGE";
    return reason === "too formal" ? "BLOCKED_BY_VALIDATOR" : checkCode;
  };

  const seen = new Set<TranslationFailureCode>();
  const expectAccounted = (
    script: string[],
    ids: string[],
    checkCode: TranslationFailureCode,
    { outcomes, translations }: { outcomes?: Map<string, TranslationOutcome> | undefined; translations: Map<string, string> },
  ) => {
    expect([...(outcomes?.keys() ?? [])], script.join()).toEqual(ids);
    for (const [id, outcome] of outcomes ?? []) {
      // Reasons are never empty either: the catalog's stand-in code comes without one, so this shows it is never used.
      if (outcome.status === "failed") {
        expect(outcome.reasons, `${script.join()} ${id}`).not.toEqual([]);
        const expected = new Set(outcome.reasons.map((reason) => codeOfReason(reason, checkCode)));
        expect(outcome.codes, `${script.join()} ${id}`).toEqual([...expected]);
        for (const code of outcome.codes) seen.add(code);
      }
      expect(translations.has(id), `${script.join()} ${id}`).toBe(outcome.status === "translated");
    }
  };

  const segments = texts.map((text, index): Segment => ({ id: `s${index}`, text: text.replace(/0>/g, "b>"), markup: "html" }));
  const entries = texts.map((source, index) => ({ key: `k${index}`, source }));

  // Thousands of translations: a slow CI runner can need more than the default 5 seconds.
  const everyOrder = "across every order of four replies, with retries and a fallback model, on both paths, with %s";
  it.each([
    ["one batch", 1, false],
    ["a ceiling that splits the batch and can stop a resend, two requests at once", 2, true],
  ])(everyOrder, { timeout: 30_000 }, async (_name, concurrency, tight) => {
    const sizing = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    await translateSegments({ ...base, segments, translator: sizing });
    await translateCatalogEntries({ ...base, entries, translator: sizing });
    const [segmentCeiling, catalogCeiling] = sizing.calls.map((call) => (tight ? { maxPromptTokens: estimatePromptTokens(call) - 1 } : {}));
    seen.clear();
    for (const script of scripts) {
      const run = () => {
        const translator = scriptedTranslator(script.map((name) => moves[name]!));
        return { ...base, translator, fallbackTranslators: [translator], maxRetries: 3, validator: blockClose };
      };
      const document = await translateSegments({ ...run(), ...segmentCeiling, segments, concurrency });
      expectAccounted(script, ["s0", "s1", "s2", "s3"], "MARKUP_MISMATCH", document);
      const catalog = await translateCatalogEntries({ ...run(), ...catalogCeiling, entries });
      expectAccounted(script, ["k0", "k1", "k2", "k3"], "PLACEHOLDER_MISMATCH", catalog);
    }
    const reached = [
      "MARKUP_MISMATCH",
      "PLACEHOLDER_MISMATCH",
      "BLOCKED_BY_VALIDATOR",
      "INCOMPLETE_REPLY",
      "OUTPUT_TOO_LONG",
      "PROVIDER_ERROR",
    ];
    expect([...seen].sort()).toEqual([...reached, ...(tight ? ["SEGMENT_TOO_LARGE"] : [])].sort());
  });
});

describe("codes where the prompt ceiling meets other work", () => {
  const big = "word ".repeat(2000);
  const options = { ...base, maxPromptTokens: 1500, inputTokenBudget: 100_000 };

  it("fails every oversized segment unsent, whatever its position, group or concurrency", async () => {
    const names = ["big1", "ok1", "ok2", "big2", "big3", "ok3", "big4"];
    const segments = names.map((id): Segment => ({ id, text: id.startsWith("big") ? big : `Save ${id}` }));
    const groups = [segments.slice(0, 2), segments.slice(2, 6), segments.slice(6)];
    for (const concurrency of [1, 3]) {
      const translator = scriptedTranslator(Array.from({ length: 8 }, () => prefixReply("PT:")));
      const result = await translateSegments({ ...options, segments, groups, concurrency, translator });

      expect(sentIds(translator).flat().sort(), `concurrency ${concurrency}`).toEqual(["ok1", "ok2", "ok3"]);
      expect(allCodes(result.outcomes)).toEqual(
        Object.fromEntries(names.map((id) => [id, id.startsWith("big") ? ["SEGMENT_TOO_LARGE"] : "translated"])),
      );
      expect([...result.translations.keys()].sort()).toEqual(["ok1", "ok2", "ok3"]);
      expect(result.batchCount).toBe(translator.calls.length);
    }
  });

  it("counts the segment's own hint, and only that segment's glossary entries, against the ceiling", async () => {
    const hinted: Segment[] = [
      { id: "ok", text: "Save" },
      { id: "hint", text: "Open", context: "note ".repeat(2000) },
    ];
    const heavy: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: { Basket: { translation: "cesto ".repeat(2000), warnOnly: true } },
    };
    const withTerm: Segment[] = [
      { id: "ok", text: "Save" },
      { id: "term", text: "The Basket" },
    ];
    for (const [segmentsToSend, tooLarge, extra] of [
      [hinted, "hint", {}],
      [withTerm, "term", { glossary: heavy }],
    ] as const) {
      const translator = scriptedTranslator([prefixReply("PT:")]);
      const result = await translateSegments({ ...options, ...extra, segments: [...segmentsToSend], translator });

      expect(sentIds(translator)).toEqual([["ok"]]);
      expect(allCodes(result.outcomes)).toEqual({ ok: "translated", [tooLarge]: ["SEGMENT_TOO_LARGE"] });

      const strict = translateSegments({
        ...options,
        ...extra,
        segments: [...segmentsToSend],
        translator: scriptedTranslator([]),
        partialResults: false,
      });
      await expect(strict).rejects.toHaveProperty("segmentId", tooLarge);
    }
  });

  it("fails only the resent segment that no longer fits, and resends the other", async () => {
    const markup: Segment[] = ["a", "b"].map((id) => ({ id, text: `Read <b>${id}</b>`, markup: "html" }));
    // `a` comes back so long that quoting it in a correction passes the ceiling; `b`'s correction is short.
    const first = markerReply([
      ["a", "x".repeat(4000)],
      ["b", "Leia b"],
    ]);
    const translator = scriptedTranslator([first, prefixReply("PT:")]);
    const result = await translateSegments({ ...base, segments: markup, translator, maxRetries: 1, maxPromptTokens: 800 });

    expect(allCodes(result.outcomes)).toEqual({ a: ["MARKUP_MISMATCH", "SEGMENT_TOO_LARGE"], b: "translated" });
    expect(sentIds(translator)).toEqual([["a", "b"], ["b"]]);
    expect(result.outcomes?.get("a")).toMatchObject({ attempts: 1 });
    expect(result.outcomes?.get("b")).toMatchObject({ attempts: 2 });
  });

  it("throws, as for any other segment, when a permanent error, a cancellation or a validator error comes with one", async () => {
    const segments: Segment[] = [
      { id: "big", text: big },
      { id: "ok", text: "Save" },
    ];
    const abort = new AbortController();
    const cancelling: Translator = {
      modelId: "test/cancel",
      translate: async (_system, _user, signal) => {
        abort.abort(new Error("stop"));
        signal?.throwIfAborted();
        return "";
      },
    };
    const throwing: TranslationValidator = () => {
      throw new TypeError("validator broke");
    };
    const runs = [
      [PermanentProviderError, () => ({ translator: scriptedTranslator([new PermanentProviderError("401 Unauthorized")]) })],
      [Error, () => ({ translator: cancelling, signal: abort.signal })],
      [TypeError, () => ({ translator: scriptedTranslator([prefixReply("PT:")]), validator: throwing })],
    ] as const;
    for (const [kind, extra] of runs) {
      for (const concurrency of [1, 2]) {
        await expect(translateSegments({ ...options, ...extra(), segments, concurrency })).rejects.toBeInstanceOf(kind);
      }
    }
  });
});

describe("codes when a batch is split or changes model", () => {
  const four = ["One", "Two", "Three", "Four"];
  const oneAndTwo = markerReply([
    ["s0", "Um"],
    ["s1", "Dois"],
  ]);

  it("keeps each half's own result when one half answers badly and the other runs out of tokens alone", async () => {
    const segments = four.map((text, index): Segment => ({ id: `s${index}`, text: `<b>${text}</b>`, markup: "html" }));
    const document = await translateSegments({
      ...base,
      segments,
      translator: scriptedTranslator([exhausted(), oneAndTwo, exhausted()]),
      maxRetries: 2,
    });
    expect(allCodes(document.outcomes)).toEqual({
      s0: ["MARKUP_MISMATCH"],
      s1: ["MARKUP_MISMATCH"],
      s2: ["OUTPUT_TOO_LONG"],
      s3: ["OUTPUT_TOO_LONG"],
    });

    const entries = four.map((text, index) => ({ key: `k${index}`, source: index === 1 ? `${text} {{n}}` : text }));
    const replies = [exhausted(), oneAndTwo.replace(/@@s(\d)@@/g, "@@catalog:$1@@"), exhausted()];
    const catalog = await translateCatalogEntries({ ...base, entries, translator: scriptedTranslator(replies), maxRetries: 2 });
    expect(allCodes(catalog.outcomes)).toEqual({
      k0: "translated",
      k1: ["PLACEHOLDER_MISMATCH"],
      k2: ["OUTPUT_TOO_LONG"],
      k3: ["OUTPUT_TOO_LONG"],
    });
  });

  it("gives the code of the last answer when a fallback model fails differently from the first", async () => {
    const chain = () => ({
      maxRetries: 2,
      translator: scriptedTranslator([new ModelUnavailableError("first")], { modelId: "first" }),
      fallbackTranslators: [scriptedTranslator([new Error("503 Service Unavailable"), "@@other@@\nx"], { modelId: "second" })],
    });
    const document = await translateSegments({ ...base, ...chain(), segments: [{ id: "a", text: "Save" }] });
    expect(document.outcomes?.get("a")).toMatchObject({ status: "failed", codes: ["INCOMPLETE_REPLY"], modelId: "second", attempts: 3 });

    const catalog = await translateCatalogEntries({ ...base, ...chain(), entries: [{ key: "k", source: "Save" }] });
    expect(catalog.outcomes?.get("k")).toMatchObject({ status: "failed", codes: ["INCOMPLETE_REPLY"], modelId: "second", attempts: 3 });
  });
});

describe("codes in a catalog with a prompt ceiling", () => {
  const entries = [
    { key: "before", source: "Save" },
    { key: "big", source: "word ".repeat(8000) },
    { key: "after", source: "Open" },
  ];

  it("fails an oversized key of a locale file, leaves it out of dict and filled, and keeps its code out of tokenFailures", async () => {
    // The ceiling splits the three keys into one request for "before" and one for "after".
    const translator = scriptedTranslator([prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateUiStringsForLocale({
      ...base,
      translator,
      sourceDict: Object.fromEntries(entries.map(({ key, source }) => [key, source])),
      localeDict: { before: "", big: "", after: "", done: "Feito" },
      inputTokenBudget: 100_000,
    });

    expect(result.filled).toEqual(["after", "before"]);
    expect(result.dict.big).toBe("");
    expect(result.tokenFailures).toEqual([]);
    expect(allCodes(result.outcomes)).toEqual({ before: "translated", big: ["SEGMENT_TOO_LARGE"], after: "translated" });

    const lowered = await translateUiStringsForLocale({
      ...base,
      translator: scriptedTranslator([]),
      sourceDict: { save: "Save" },
      localeDict: { save: "" },
      maxPromptTokens: 1,
    });
    expect(allCodes(lowered.outcomes)).toEqual({ save: ["SEGMENT_TOO_LARGE"] });
  });

  it("counts a message's hint, and sends the short message around it and an invalid ICU source", async () => {
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const result = await translateCatalogEntries({
      ...base,
      messageSyntax: "icu",
      entries: [
        { key: "bad", source: "Hi {name" },
        { key: "hinted", source: "Save" },
        { key: "ok", source: "Hi {name}" },
      ],
      messageContext: { hinted: "note ".repeat(8000) },
      inputTokenBudget: 100_000,
      translator,
    });

    expect(sentIds(translator)).toEqual([["catalog:1"]]);
    expect(allCodes(result.outcomes)).toEqual({ bad: ["INVALID_SOURCE_MESSAGE"], hinted: ["SEGMENT_TOO_LARGE"], ok: "translated" });
    expect(result.tokenFailures.map(({ key }) => key)).toEqual(["bad"]);
  });

  it("does not measure a corrective retry, so one past the ceiling is sent", async () => {
    const source = [{ key: "k", source: "Hi {{name}}" }];
    const sizing = scriptedTranslator([prefixReply("PT:")]);
    await translateCatalogEntries({ ...base, entries: source, translator: sizing });
    const ceiling = estimatePromptTokens(sizing.calls[0]!);
    const translator = scriptedTranslator([`@@catalog:0@@\n${"x".repeat(4000)}`, markerReply([["catalog:0", "Olá {{name}}"]])]);
    const result = await translateCatalogEntries({ ...base, entries: source, translator, maxRetries: 1, maxPromptTokens: ceiling });

    expect(estimatePromptTokens(translator.calls[1]!)).toBeGreaterThan(ceiling);
    expect(result.outcomes?.get("k")).toMatchObject({ status: "translated", attempts: 2 });
  });

  it("throws a permanent error or a cancellation, even with an oversized message in the call", async () => {
    const abort = new AbortController();
    const cancelling: Translator = {
      modelId: "test/cancel",
      translate: async (_system, _user, signal) => {
        abort.abort(new Error("stop"));
        signal?.throwIfAborted();
        return "";
      },
    };
    const permanent = translateCatalogEntries({
      ...base,
      entries,
      inputTokenBudget: 100_000,
      translator: scriptedTranslator([new PermanentProviderError("401 Unauthorized")]),
    });
    await expect(permanent).rejects.toBeInstanceOf(PermanentProviderError);
    const cancelled = translateCatalogEntries({
      ...base,
      entries,
      inputTokenBudget: 100_000,
      translator: cancelling,
      signal: abort.signal,
    });
    await expect(cancelled).rejects.toThrow();
  });

  it("keeps codes out of the token failures", async () => {
    const result = await translateCatalogEntries({
      ...base,
      entries: [{ key: "k", source: "Hi {{name}}" }],
      translator: scriptedTranslator(["@@catalog:0@@\nOlá"]),
    });
    expect(result.tokenFailures).toHaveLength(1);
    expect(result.tokenFailures[0]).not.toHaveProperty("codes");
  });
});
