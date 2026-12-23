import { describe, expect, it } from "vitest";

import { translateCatalogEntries, type TranslateCatalogEntriesOptions } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  estimatePromptTokens,
  InlineMarkupError,
  OutputExhaustedError,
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
  { name: "a host's blocking finding", codes: ["BLOCKED_BY_VALIDATOR"], answer: "Guardar", validator: blockAll },
  { name: "a prompt over the ceiling", codes: ["SEGMENT_TOO_LARGE"], maxPromptTokens: 1 },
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
  { name: "an invalid ICU source", codes: ["INVALID_SOURCE_MESSAGE"], source: "Hi {name", messageSyntax: "icu" },
  { name: "a missed preferred translation", codes: ["GLOSSARY_MISMATCH"], source: "Basket", answer: "Carrinho", glossary: basket },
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

  const expectAccounted = (
    script: string[],
    ids: string[],
    { outcomes, translations }: { outcomes?: Map<string, TranslationOutcome> | undefined; translations: Map<string, string> },
  ) => {
    expect([...(outcomes?.keys() ?? [])], script.join()).toEqual(ids);
    for (const [id, outcome] of outcomes ?? []) {
      // Reasons are never empty either: the catalog's stand-in code comes without one, so this shows it is never used.
      const accounted = outcome.status === "failed" ? outcome.codes.length > 0 && outcome.reasons.length > 0 : true;
      expect(accounted, `${script.join()} ${id}`).toBe(true);
      expect(translations.has(id), `${script.join()} ${id}`).toBe(outcome.status === "translated");
    }
  };

  it("across every order of four replies, with retries, splits and a fallback model, on both paths", async () => {
    for (const script of scripts) {
      const run = () => {
        const translator = scriptedTranslator(script.map((name) => moves[name]!));
        return { ...base, translator, fallbackTranslators: [translator], maxRetries: 3, validator: blockClose };
      };
      const segments = texts.map((text, index): Segment => ({ id: `s${index}`, text: text.replace(/0>/g, "b>"), markup: "html" }));
      expectAccounted(script, ["s0", "s1", "s2", "s3"], await translateSegments({ ...run(), segments }));

      const entries = texts.map((source, index) => ({ key: `k${index}`, source }));
      expectAccounted(script, ["k0", "k1", "k2", "k3"], await translateCatalogEntries({ ...run(), entries }));
    }
  });
});
