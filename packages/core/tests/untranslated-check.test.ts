import { describe, expect, it, vi } from "vitest";

import { translateCatalogEntries } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  InlineMarkupError,
  OutputExhaustedError,
  translateSegments,
  type Glossary,
  type Segment,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { createUntranslatedCheck, UNTRANSLATED_CORRECTION, UNTRANSLATED_REASON } from "../src/untranslated-check.js";

const SENTENCE = "The museum opens every morning at nine.";

/** Whether `source` counts as untranslated when it comes back as `reply`, by default unchanged. */
function flagged(
  source: string,
  { reply = source, from = "en", to = "fr", ...glossary }: Partial<Glossary> & { reply?: string; from?: string; to?: string } = {},
): boolean {
  return createUntranslatedCheck({ ...EMPTY_GLOSSARY, ...glossary }, { sourceLocale: from, targetLocale: to })(source, reply);
}

describe("a reply that is still the source text", () => {
  it.each([
    ["unchanged", SENTENCE],
    ["with other case, spaces and punctuation", "the museum  opens every morning,\nat nine!"],
    ["with accents written as separate characters", "The café serves warm bread.", "The cafe\u0301 serves warm bread."],
  ])("counts %s", (_name, reply, source = SENTENCE) => {
    expect(flagged(source, { reply })).toBe(true);
  });

  it.each([
    ["a translation", "Le musée ouvre chaque matin à neuf heures."],
    ["a reply with one word changed", "The musée opens every morning at nine."],
  ])("does not count %s", (_name, reply) => {
    expect(flagged(SENTENCE, { reply })).toBe(false);
  });

  it.each([
    "OK",
    "Add to cart",
    "Getting Started With Workers",
    "one, many, other",
    "one, few, many, other",
    "zero, one, two, few, many, other",
    "array of string",
    "array of object",
    "array of string \\| object",
    "array of enum: `build` \\| `dev`",
    "record (string → object)",
    "record (string → string)",
    "record (string → array of string)",
    "record (string → record (string → array of string))",
    "discriminated union (by `kind`)",
    "“Máquina fotográfica com corpo de madeira”",
    "Workers AI, Durable Objects and Queues.",
    "Write to reader@museum.example.",
    "Go to museum.example/visit/opening-hours.",
    "Run `museum open every single morning`.",
    "{greeting} {first} {last} {title}.",
    "%{greeting} %{first} %{last}.",
    "{{greeting}} {{first}} {{last}}.",
    "[Museum](https://museum.example/every/single/morning).",
    '<ph id="every single morning"/>.',
    "--every --single --morning flags.",
  ])("does not count %j, which can rightly stay the same", (text) => {
    expect(flagged(text)).toBe(false);
  });

  it("counts a sentence around code, placeholders and links", () => {
    expect(flagged("Run `museum open` before {{name}} reads [the guide](https://museum.example).")).toBe(true);
  });

  it.each([
    ["Japanese", "ja", "博物館は毎朝九時に開きます。"],
    ["Chinese", "zh-Hans", "博物馆每天早上九点开门。"],
    ["Hindi", "hi", "संग्रहालय हर सुबह खुलता है।"],
    ["Arabic", "ar", "هل يفتح المتحف كل صباح؟"],
    ["Hebrew", "he", "המוזיאון נפתח בכל בוקר."],
    ["Korean", "ko", "박물관은 매일 아침 문을 엽니다."],
    ["Khmer", "km", "សារមន្ទីរបើករៀងរាល់ព្រឹក។"],
    ["Greek", "el", "Το μουσείο ανοίγει κάθε πρωί."],
    ["a quoted ending", "en", "The guide says “the museum opens every morning.”"],
    ["bold type", "en", "**The museum opens every morning.**"],
    ["front of an emoji", "en", "The museum opens every morning. 🎉"],
  ])("counts a sentence in %s", (_name, from, text) => {
    expect(flagged(text, { from })).toBe(true);
  });

  it.each([
    ["a short Japanese text", "ja", "開館中。"],
    ["Thai, which writes no end marks", "th", "พิพิธภัณฑ์เปิดทุกเช้า"],
  ])("does not count %s", (_name, from, text) => {
    expect(flagged(text, { from })).toBe(false);
  });

  it.each([
    ["en", "en-GB"],
    ["zh-Hans", "zh-Hant"],
    ["da", "nb"],
    ["no", "nn"],
    ["cs", "sk"],
    ["hr", "sr-Latn"],
    ["bs", "hr"],
    ["cnr", "hr"],
    ["id", "ms"],
    ["en_US", "fr"],
    ["en", ""],
  ])("does not compare %s with %s", (from, to) => {
    expect(flagged(SENTENCE, { from, to })).toBe(false);
    expect(flagged(SENTENCE, { from: to, to: from })).toBe(false);
  });

  it("still compares languages of different groups", () => {
    expect(flagged(SENTENCE, { from: "da", to: "sk" })).toBe(true);
  });

  it("leaves out terms that must not be translated", () => {
    const text = "Play open the gate tonight.";
    expect(flagged(text)).toBe(true);
    expect(flagged(text, { doNotTranslate: ["open the gate"] })).toBe(false);
    expect(flagged(text, { doNotTranslate: ["gate", "open the gate"] })).toBe(false);
    expect(flagged(text, { doNotTranslate: [{ term: "Open The Gate", ignoreCase: true }] })).toBe(false);
  });

  it.each([
    ["masked bold words before a comma", "Open {{ps_1}}Settings{{ps_2}}, then choose a theme.", "Open Settings, then choose a theme"],
    ["a tag before an apostrophe", '<ph id="1">PolyStella</ph>\'s cache keeps every page.', "PolyStella's cache keeps every page"],
    ["raw bold words and a link", "**Open** [the gate](https://museum.example) every morning.", "Open the gate every morning"],
    ["a curly apostrophe", "The museum’s gate opens every morning.", "The museum's gate opens every morning"],
    ["code in the middle", "Run `museum open` before every single visit.", "Run `museum open` before every single visit."],
    ["Japanese", "博物館は毎朝九時に開きます。", "博物館は毎朝九時に開きます", "ja"],
    ["a term inside a Japanese sentence", "博物館は毎朝開館します。", "毎朝開館", "ja"],
  ])("accepts a listed sentence with %s", (_name, text, term, from = "en") => {
    expect(flagged(text, { from })).toBe(true);
    expect(flagged(text, { from, doNotTranslate: [term] })).toBe(false);
  });

  it("leaves out a listed term only where it is a word of its own", () => {
    const doNotTranslate = ["go", "known"];
    expect(flagged("Gophers going outside find good food.", { doNotTranslate })).toBe(true);
    expect(flagged("Our well-known guides go outside daily.", { doNotTranslate })).toBe(true);
    expect(flagged("A well-known guide goes go outside.", { doNotTranslate: [...doNotTranslate, "goes"] })).toBe(false);
  });

  it("leaves out a preferred translation equal to the source, but not another one", () => {
    const text = "Play open the gate tonight.";
    expect(flagged(text, { preferredTranslations: { "open the gate": "open the gate" } })).toBe(false);
    expect(flagged(text, { preferredTranslations: { "open the gate": { translation: ["ouvre la porte", "Open the gate"] } } })).toBe(false);
    expect(flagged(text, { preferredTranslations: { "open the gate": "ouvre la porte" } })).toBe(true);
  });

  it("reads a long text against a glossary of thousands of entries in little time", () => {
    const glossary: Partial<Glossary> = {
      doNotTranslate: Array.from({ length: 3000 }, (_unused, index) => `term${index} word${index}`),
      preferredTranslations: Object.fromEntries(Array.from({ length: 3000 }, (_unused, index) => [`name${index}`, `name${index}`])),
    };
    const text = "The museum opens every morning at nine and shows term7 word7 beside name9 today. ".repeat(300);
    const started = performance.now();
    expect(flagged(text, glossary)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("reads a very long text in little time", () => {
    const started = performance.now();
    flagged(`${"a".repeat(200_000)}_ ${"'a".repeat(100_000)}_ ${"“".repeat(100_000)}.`);
    flagged(`The museum opens every morning${".”".repeat(50_000)}x`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

/** A model that answers each segment with `answer(text, call)` and records its prompts. */
function model(answer: (text: string, call: number) => string, modelId = "fake") {
  const systems: string[] = [];
  const sent: string[][] = [];
  const translator: Translator = {
    modelId,
    translate: (system, user) => {
      systems.push(system);
      const segments = [...user.matchAll(/^@@([^@\n]+)@@\n([\s\S]*?)(?=\n\n@@|$(?![\s\S]))/gm)];
      sent.push(segments.map(([, , text = ""]) => text));
      return Promise.resolve(segments.map(([, id = "", text = ""]) => `@@${id}@@\n${answer(text, systems.length)}`).join("\n\n"));
    },
  };
  return { translator, systems, sent };
}

interface RunOptions {
  translator: Translator;
  fallbackTranslators?: Translator[];
  maxRetries?: number;
  targetLocale?: string;
  glossary?: Glossary;
  maxPromptTokens?: number;
  concurrency?: number;
  /** Segments only: one group for all texts. */
  grouped?: boolean;
  deadline?: number;
  signal?: AbortSignal;
  validator?: TranslationValidator;
}

const common = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "fr", maxRetries: 2, partialResults: true };

function inOrder(outcomes: ReadonlyMap<string, TranslationOutcome> = new Map()) {
  const all = [...outcomes.values()];
  return {
    answers: all.map((outcome) => (outcome.status === "translated" ? outcome.translation : outcome.codes)),
    attempts: all.map(({ attempts }) => attempts),
    reasons: all.flatMap((outcome) => (outcome.status === "failed" ? [outcome.reasons] : [])),
  };
}

async function runSegments(texts: string[], options: RunOptions) {
  const segments = texts.map((text, index): Segment => ({ id: `t${index}`, text, markup: "markdown" }));
  const { grouped, ...rest } = options;
  return inOrder((await translateSegments({ ...common, segments, ...(grouped === true ? { groups: [segments] } : {}), ...rest })).outcomes);
}

async function runCatalog(texts: string[], options: RunOptions) {
  const entries = texts.map((source, index) => ({ key: `t${index}`, source }));
  const { grouped: _grouped, concurrency: _concurrency, ...rest } = options;
  return inOrder((await translateCatalogEntries({ ...common, entries, ...rest })).outcomes);
}

const FRENCH = "Le musée ouvre chaque matin à neuf heures.";
const translate = (text: string) => (text === SENTENCE ? FRENCH : "Fermé");

describe.each([
  ["segments", runSegments],
  ["catalog", runCatalog],
])("resending an untranslated reply: %s", (_name, run) => {
  it("sends only that text again, with what was wrong", async () => {
    const { translator, systems, sent } = model((text, call) => (call === 1 && text === SENTENCE ? text : translate(text)));
    expect(await run([SENTENCE, "Closed"], { translator })).toMatchObject({ answers: [FRENCH, "Fermé"], attempts: [2, 1] });
    expect(sent).toEqual([[SENTENCE, "Closed"], [SENTENCE]]);
    expect(systems[0]).not.toContain(UNTRANSLATED_CORRECTION);
    expect(systems[1]).not.toContain("do-not-translate list");
    expect(systems[1]).toContain(`Previous answer: ${SENTENCE}\n  Problem: ${UNTRANSLATED_CORRECTION}`);
  });

  it.each([0, 1, 2])("fails only that text when it is still unchanged after %i resends", async (maxRetries) => {
    const { translator, sent } = model((text) => (text === SENTENCE ? text : translate(text)));
    expect(await run([SENTENCE, "Closed"], { translator, maxRetries })).toEqual({
      answers: [["UNTRANSLATED"], "Fermé"],
      attempts: [maxRetries + 1, 1],
      reasons: [[UNTRANSLATED_REASON]],
    });
    expect(sent).toHaveLength(maxRetries + 1);
  });

  it("keeps the reason when the resend itself fails", async () => {
    const { translator } = model((text, call) => {
      if (call > 1) throw new Error("the provider is down");
      return text;
    });
    const { answers, reasons } = await run([SENTENCE], { translator });
    expect(answers).toEqual([["UNTRANSLATED", "PROVIDER_ERROR"]]);
    expect(reasons).toEqual([[UNTRANSLATED_REASON, "the provider is down"]]);
  });

  it("gives the next model in the fallback chain its turn", async () => {
    const first = model((text) => text, "first");
    const second = model(translate, "second");
    const result = await run([SENTENCE], { translator: first.translator, fallbackTranslators: [second.translator] });
    expect(result).toMatchObject({ answers: [FRENCH], attempts: [3] });
    expect([first.sent.length, second.sent.length]).toEqual([2, 1]);
  });

  it("fails after the last model of the fallback chain, which returned it unchanged too", async () => {
    const first = model((text) => text, "first");
    const second = model((text) => text, "second");
    const result = await run([SENTENCE], { translator: first.translator, fallbackTranslators: [second.translator] });
    expect(result).toMatchObject({ answers: [["UNTRANSLATED"]], attempts: [3] });
    expect([first.sent.length, second.sent.length]).toEqual([2, 1]);
  });

  it.each([
    ["the whole sentence", [SENTENCE]],
    ["the sentence without its closing mark", [SENTENCE.slice(0, -1)]],
    ["most of its words", ["museum opens every morning"]],
  ])("accepts a sentence once the do-not-translate list has %s", async (_what, doNotTranslate) => {
    const { translator, sent } = model((text) => text);
    const result = await run([SENTENCE], { translator, glossary: { ...EMPTY_GLOSSARY, doNotTranslate } });
    expect(result).toEqual({ answers: [SENTENCE], attempts: [1], reasons: [] });
    expect(sent).toHaveLength(1);
  });

  it("accepts a text that can rightly stay the same at once", async () => {
    const { translator, sent } = model((text) => text);
    expect(await run(["one, many, other", "Workers AI"], { translator })).toMatchObject({
      answers: ["one, many, other", "Workers AI"],
      attempts: [1, 1],
    });
    expect(sent).toHaveLength(1);
  });

  it("accepts the same sentence for a target in the same language", async () => {
    const { translator, sent } = model((text) => text);
    expect((await run([SENTENCE], { translator, targetLocale: "en-GB" })).answers).toEqual([SENTENCE]);
    expect(sent).toHaveLength(1);
  });
});

it("resends a segment whose sentence holds a link and code", async () => {
  const source = "Read [the opening hours](https://museum.example) before you run `museum open`.";
  const { translator, sent } = model((text, call) => (call === 1 ? text : "Lisez {{ps_1}}les horaires{{ps_2}} avant de lancer {{ps_3}}."));
  expect((await runSegments([source], { translator })).answers).toEqual([
    "Lisez [les horaires](https://museum.example) avant de lancer `museum open`.",
  ]);
  expect(sent).toHaveLength(2);
});

it("resends a catalog message with a placeholder and plural branches", async () => {
  const source = "{{count, plural, one {You have # unread letter.} other {You have # unread letters.}}}";
  const french = "{{count, plural, one {Vous avez # lettre non lue.} many {Vous avez # lettres.} other {Vous avez # lettres.}}}";
  const { translator, systems } = model((_text, call) => (call === 1 ? source : french));
  expect((await runCatalog([source], { translator })).answers).toEqual([french]);
  expect(systems[1]).toContain(UNTRANSLATED_CORRECTION);
});

it("gives every text a reason when the calls left don't reach all resends", async () => {
  const texts = [`${"The museum opens every morning at nine and closes late. ".repeat(12)}`, "The café opens later on every rainy day."];
  const { translator, sent } = model((text) => text);
  const { answers, reasons } = await runSegments([...texts, ...texts], { translator, maxRetries: 1, maxPromptTokens: 750 });
  expect(sent.flat().length).toBeLessThan(8);
  expect(answers).toEqual(Array.from({ length: 4 }, () => ["UNTRANSLATED"]));
  expect(reasons).toEqual(Array.from({ length: 4 }, () => [UNTRANSLATED_REASON]));
});

it("accepts a listed sentence whose words stand around a link and code", async () => {
  const source = "Read [the opening hours](https://museum.example) before you run `museum open`.";
  const { translator, sent } = model((text) => text);
  const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: ["Read the opening hours before you run"] };
  expect((await runSegments([source], { translator, glossary })).answers).toEqual([source]);
  expect(sent).toHaveLength(1);
});

describe("without partial results", () => {
  const segments: Segment[] = [
    { id: "body:0", text: "Closed" },
    { id: "body:1", text: `Our **museum** opens every morning at nine, ${"and it closes late ".repeat(6)}.`, markup: "markdown" },
  ];

  it("throws an error that names the text, quotes its first words and says what to do", async () => {
    // Its own capitals: the words to list are the source's, not the reply's.
    const { translator } = model((text) => (text === "Closed" ? "Fermé" : text.toLowerCase()));
    const error: unknown = await translateSegments({ ...common, partialResults: false, segments, translator }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(InlineMarkupError);
    expect(error).toMatchObject({
      name: "UntranslatedError",
      message: `[polystella] model returned the source text in 1 segment(s), first "body:1" ("Our museum opens every morning at nine, and it closes late and it closes late an…"): ${UNTRANSLATED_REASON}`,
      corrections: [{ id: "body:1", problems: [UNTRANSLATED_REASON] }],
    });
  });

  it("lists an untranslated text beside one that lost its markup", async () => {
    const bold: Segment = { id: "bold", text: "**Closed**", markup: "markdown" };
    const { translator } = model((text) => (text.includes("Closed") ? "Fermé" : text));
    await expect(translateSegments({ ...common, partialResults: false, segments: [...segments, bold], translator })).rejects.toMatchObject({
      name: "InlineMarkupError",
      corrections: [{ id: "bold" }, { id: "body:1" }],
    });
  });
});

describe("a text with several problems", () => {
  const museum: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { museum: "musée" } };

  it("lists a missed preferred translation before the untranslated text, each with its reason", async () => {
    const { translator, sent } = model((text) => text);
    const { answers, reasons } = await runSegments([SENTENCE], { translator, glossary: museum });
    expect(answers).toEqual([["GLOSSARY_MISMATCH", "UNTRANSLATED"]]);
    expect(reasons).toEqual([[expect.stringContaining("museum"), UNTRANSLATED_REASON]]);
    expect(sent).toHaveLength(3);
  });

  it("lists lost markup before the untranslated text and does not ask the validator", async () => {
    const { translator } = model((text) => text.replaceAll(/\{\{ps_\d+\}\}/g, ""));
    const validator = vi.fn(() => []);
    const source = "Our **museum** opens every morning at nine, so come early.";
    const { answers, reasons } = await runSegments([source], { translator, validator });
    expect(answers).toEqual([["MARKUP_MISMATCH", "UNTRANSLATED"]]);
    expect(reasons[0]?.[0]).toContain("{{ps_1}}");
    expect(reasons[0]?.at(-1)).toBe(UNTRANSLATED_REASON);
    expect(validator).not.toHaveBeenCalled();
  });

  it("lists a lost catalog placeholder and the untranslated text together", async () => {
    const source = "Hello {{name}}, the museum opens every morning at nine.";
    const { translator } = model((text) => text.replace("{{name}}", ""));
    const { answers, reasons } = await runCatalog([source], { translator, maxRetries: 0 });
    expect(answers).toEqual([["PLACEHOLDER_MISMATCH", "UNTRANSLATED"]]);
    expect(reasons[0]?.at(-1)).toBe(UNTRANSLATED_REASON);
  });

  it("keeps the code of an untranslated text beside a missed preferred translation in a catalog", async () => {
    const { translator } = model((text) => text);
    const { answers, reasons } = await runCatalog([SENTENCE], { translator, glossary: museum, maxRetries: 0 });
    expect(answers).toEqual([["GLOSSARY_MISMATCH", "UNTRANSLATED"]]);
    expect(reasons[0]?.at(-1)).toBe(UNTRANSLATED_REASON);
  });
});

describe("problems across resends", () => {
  const blockAll: TranslationValidator = ({ translations }) =>
    translations.map(({ segment }) => ({ id: segment.id, severity: "blocking", message: "too formal" }));

  it.each([
    ["segments", runSegments],
    ["catalog", runCatalog],
  ])("keeps only the last problem of a %s text: unchanged first, then blocked by the validator", async (_name, run) => {
    const { translator } = model((text, call) => (call === 1 ? text : FRENCH));
    const { answers, reasons } = await run([SENTENCE], { translator, validator: blockAll });
    expect(answers).toEqual([["BLOCKED_BY_VALIDATOR"]]);
    expect(reasons).toEqual([["too formal"]]);
  });

  it.each([
    ["segments", runSegments],
    ["catalog", runCatalog],
  ])("keeps only the last problem of a %s text: blocked first, then unchanged", async (_name, run) => {
    const { translator } = model((text, call) => (call === 1 ? FRENCH : text));
    const { answers, reasons } = await run([SENTENCE], { translator, validator: blockAll });
    expect(answers).toEqual([["UNTRANSLATED"]]);
    expect(reasons).toEqual([[UNTRANSLATED_REASON]]);
  });
});

describe("when the calls or the time run out", () => {
  it("fails with a code and a reason when the deadline passes between the reply and the resend", async () => {
    const { translator, sent } = model((text) => (text === SENTENCE ? text : translate(text)));
    // Runs on the text that passed, after the first reply and before any resend.
    const validator = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return [];
    };
    const { answers, reasons } = await runSegments([SENTENCE, "Closed"], { translator, validator, deadline: Date.now() + 30 });
    expect(answers).toEqual([["UNTRANSLATED", "DEADLINE_EXCEEDED"], "Fermé"]);
    expect(reasons[0]).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it("throws the caller's abort instead of leaving a text without an answer", async () => {
    const controller = new AbortController();
    const { translator } = model((text) => text);
    const stopping: Translator = {
      modelId: "stopping",
      translate: async (...request) => {
        const reply = await translator.translate(...request);
        controller.abort(new Error("stop"));
        return reply;
      },
    };
    await expect(runSegments([SENTENCE], { translator: stopping, signal: controller.signal })).rejects.toThrow("stop");
  });

  it("fails an untranslated text that a resend split by output exhaustion cannot send twice", async () => {
    const texts = [SENTENCE, "The café opens later on every rainy day.", "The shop closes early on every holiday."];
    let calls = 0;
    const exhausting: Translator = {
      modelId: "exhausting",
      translate: (system, user) => {
        calls += 1;
        if (calls > 1) return Promise.reject(new OutputExhaustedError({ modelId: "exhausting" }));
        return model((text) => text).translator.translate(system, user);
      },
    };
    const { answers, reasons } = await runSegments(texts, { translator: exhausting, maxRetries: 2 });
    expect(calls).toBeLessThanOrEqual(3);
    for (const code of answers) expect(code).toEqual(expect.arrayContaining(["UNTRANSLATED"]));
    for (const reason of reasons) expect(reason).toContain(UNTRANSLATED_REASON);
  });
});

/** A small seeded random number generator, so a failing run can be repeated. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

describe("random replies", () => {
  const texts = [
    SENTENCE,
    "The café opens later on every rainy day.",
    "Closed",
    "Our **museum** opens every morning at nine, so come early.",
  ];

  /** A model that, per call, returns the text unchanged, translated, partly missing, out of tokens or failing. */
  function unreliable(random: () => number, modelId: string, counter: { calls: number }): Translator {
    return {
      modelId,
      translate: (_system, user) => {
        counter.calls += 1;
        const segments = [...user.matchAll(/^@@([^@\n]+)@@\n([\s\S]*?)(?=\n\n@@|$(?![\s\S]))/gm)];
        const roll = random();
        if (roll < 0.08) return Promise.reject(new Error("the provider is down"));
        if (roll < 0.16) return Promise.reject(new OutputExhaustedError({ modelId }));
        const answers = segments.flatMap(([, id = "", text = ""]) => {
          const pick = random();
          if (pick < 0.05) return [];
          return [`@@${id}@@\n${pick < 0.5 ? text : `Le : ${text}`}`];
        });
        return Promise.resolve(answers.join("\n\n"));
      },
    };
  }

  it.each([
    ["segments", runSegments],
    ["catalog", runCatalog],
  ])("leave every %s text translated or failed with a code and a reason, within the calls allowed", async (_name, run) => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const random = seeded(seed);
      const maxRetries = Math.floor(random() * 4);
      const counter = { calls: 0 };
      const chain = Array.from({ length: 1 + Math.floor(random() * 4) }, (_unused, index) => unreliable(random, `m${index}`, counter));
      const [translator = chain[0] as Translator, ...fallbackTranslators] = chain;
      const splitByPrompt = random() < 0.3;
      const concurrency = 1 + Math.floor(random() * 3);
      const options = {
        translator,
        fallbackTranslators,
        maxRetries,
        concurrency,
        grouped: random() < 0.5,
        ...(random() < 0.3
          ? { glossary: { ...EMPTY_GLOSSARY, preferredTranslations: { museum: { translation: "musée", warnOnly: random() < 0.5 } } } }
          : {}),
        ...(random() < 0.3
          ? {
              validator: (({ translations }) =>
                translations.flatMap(({ segment }) =>
                  random() < 0.4 ? [{ id: segment.id, severity: "blocking" as const, message: "too formal" }] : [],
                )) satisfies TranslationValidator,
            }
          : {}),
        ...(splitByPrompt ? { maxPromptTokens: 400 } : {}),
      };
      const result = await run(texts, options);
      const context = `seed ${seed}`;

      expect(result.answers, context).toHaveLength(texts.length);
      result.answers.forEach((answer, index) => {
        const text = texts[index] as string;
        if (typeof answer === "string") expect(flagged(text, { reply: answer }), context).toBe(false);
        else expect(answer.length, context).toBeGreaterThan(0);
      });
      const failed = result.answers.filter((answer) => typeof answer !== "string").length;
      expect(result.reasons, context).toHaveLength(failed);
      for (const reason of result.reasons) expect(reason.length, context).toBeGreaterThan(0);
      expect(counter.calls, context).toBeLessThanOrEqual((maxRetries + 1) * (splitByPrompt ? texts.length : 1));
    }
  });
});
