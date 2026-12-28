import { describe, expect, it } from "vitest";

import { translateCatalogEntries } from "../src/catalog/translate.js";
import { EMPTY_GLOSSARY, translateSegments, type Glossary, type Segment, type TranslationOutcome, type Translator } from "../src/index.js";
import { isUntranslated, UNTRANSLATED_PROBLEM } from "../src/untranslated-check.js";

const SENTENCE = "The museum opens every morning at nine.";

/** Whether `source` counts as untranslated when it comes back as `reply`, by default unchanged. */
function flagged(
  source: string,
  { reply = source, from = "en", to = "fr", ...glossary }: Partial<Glossary> & { reply?: string; from?: string; to?: string } = {},
): boolean {
  return isUntranslated(source, reply, { ...EMPTY_GLOSSARY, ...glossary }, { sourceLocale: from, targetLocale: to });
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

  it("leaves out a preferred translation equal to the source, but not another one", () => {
    const text = "Play open the gate tonight.";
    expect(flagged(text, { preferredTranslations: { "open the gate": "open the gate" } })).toBe(false);
    expect(flagged(text, { preferredTranslations: { "open the gate": { translation: ["ouvre la porte", "Open the gate"] } } })).toBe(false);
    expect(flagged(text, { preferredTranslations: { "open the gate": "ouvre la porte" } })).toBe(true);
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
}

const common = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "fr", maxRetries: 2 };

function inOrder(outcomes: ReadonlyMap<string, TranslationOutcome> = new Map()) {
  const all = [...outcomes.values()];
  return {
    answers: all.map((outcome) => (outcome.status === "translated" ? outcome.translation : outcome.codes)),
    attempts: all.map(({ attempts }) => attempts),
  };
}

async function runSegments(texts: string[], options: RunOptions) {
  const segments = texts.map((text, index): Segment => ({ id: `t${index}`, text, markup: "markdown" }));
  return inOrder((await translateSegments({ ...common, segments, ...options })).outcomes);
}

async function runCatalog(texts: string[], options: RunOptions) {
  const entries = texts.map((source, index) => ({ key: `t${index}`, source }));
  return inOrder((await translateCatalogEntries({ ...common, entries, ...options })).outcomes);
}

const FRENCH = "Le musée ouvre chaque matin à neuf heures.";
const translate = (text: string) => (text === SENTENCE ? FRENCH : "Fermé");

describe.each([
  ["segments", runSegments],
  ["catalog", runCatalog],
])("resending an untranslated reply: %s", (_name, run) => {
  it("sends only that text again, with what was wrong", async () => {
    const { translator, systems, sent } = model((text, call) => (call === 1 && text === SENTENCE ? text : translate(text)));
    expect(await run([SENTENCE, "Closed"], { translator })).toEqual({ answers: [FRENCH, "Fermé"], attempts: [2, 1] });
    expect(sent).toEqual([[SENTENCE, "Closed"], [SENTENCE]]);
    expect(systems[0]).not.toContain(UNTRANSLATED_PROBLEM);
    expect(systems[1]).toContain(`Previous answer: ${SENTENCE}\n  Problem: ${UNTRANSLATED_PROBLEM}`);
  });

  it.each([0, 1, 2])("never makes more calls than a budget of %i retries allows", async (maxRetries) => {
    const { translator, sent } = model((text) => text);
    await run([SENTENCE], { translator, maxRetries }).catch(() => undefined);
    expect(sent).toHaveLength(maxRetries + 1);
  });

  it("gives the next model in the fallback chain its turn", async () => {
    const first = model((text) => text, "first");
    const second = model(translate, "second");
    const result = await run([SENTENCE], { translator: first.translator, fallbackTranslators: [second.translator] });
    expect(result).toEqual({ answers: [FRENCH], attempts: [3] });
    expect([first.sent.length, second.sent.length]).toEqual([2, 1]);
  });

  it("accepts a text that can rightly stay the same at once", async () => {
    const { translator, sent } = model((text) => text);
    expect(await run(["one, many, other", "Workers AI"], { translator })).toEqual({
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
  expect(systems[1]).toContain(UNTRANSLATED_PROBLEM);
});
