import { describe, expect, it } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import { hashGlossary } from "../src/cli/glossary.js";
import { EMPTY_GLOSSARY, entryFlag, translateSegments, type Glossary, type Logger, type Translator } from "../src/index.js";

import { OUTPUT_CHECK_CASES, outputCheckOutcome } from "./glossary-output-cases.js";
import { keptWarnings } from "./fixtures/outcomes.js";

/** A model that gives each answer in turn, repeating the last, and records every user prompt. */
function replies(...answers: string[]): Translator & { prompts: string[]; systems: string[] } {
  const prompts: string[] = [];
  const systems: string[] = [];
  return {
    modelId: "fake",
    prompts,
    systems,
    async translate(system, user) {
      systems.push(system);
      prompts.push(user);
      return answers[Math.min(prompts.length - 1, answers.length - 1)] ?? "";
    },
  };
}

const logger = (): Logger & { warnings: string[] } => {
  const warnings: string[] = [];
  return { warnings, info: () => {}, error: () => {}, debug: () => {}, warn: (message) => warnings.push(message) };
};

const withEntries = (entries: Partial<Pick<Glossary, "doNotTranslate" | "preferredTranslations">>): Glossary => ({
  ...EMPTY_GLOSSARY,
  ...entries,
});
// Corrective resends draw on the batch budget, so allow one.
const base = { sourceLocale: "en", targetLocale: "fr", maxRetries: 1 };

describe("glossary output check by target script", () => {
  it.each(OUTPUT_CHECK_CASES)("$name: $expected", async (check) => {
    expect(await outputCheckOutcome(check, translateSegments, EMPTY_GLOSSARY)).toBe(check.expected);
  });
});

describe("translateSegments glossary output check", () => {
  const edge = withEntries({ preferredTranslations: { edge: "bordure" } });

  it("sends a rejected translation back once with what was wrong, and keeps the fixed one", async () => {
    const model = replies("@@a@@\nle bord", "@@a@@\nla bordure");
    const result = await translateSegments({ ...base, glossary: edge, translator: model, segments: [{ id: "a", text: "the edge" }] });
    expect(result.translations.get("a")).toBe("la bordure");
    expect(result.batchCount).toBe(2);
    expect(keptWarnings(result)).toEqual(new Map());
    expect(model.systems[1]).toContain("Previous answer: le bord");
    expect(model.systems[1]).toContain('Problem: "edge" must be translated as "bordure"');
    expect(model.prompts[1]).toContain("@@a@@");
  });

  it("fails when the resent translation still misses the entry", async () => {
    const model = replies("@@a@@\nle bord");
    const run = translateSegments({ ...base, glossary: edge, translator: model, segments: [{ id: "a", text: "the edge" }] });
    await expect(run).rejects.toThrow(
      'translation missed glossary entries in 1 segment(s), first "a": "edge" must be translated as "bordure"',
    );
    await expect(run).rejects.toMatchObject({ name: "GlossaryMismatchError" });
    expect(model.prompts).toHaveLength(2);
  });

  it("keeps a warnOnly miss, returns it and logs it once, without resending", async () => {
    const log = logger();
    const glossary = withEntries({ preferredTranslations: { edge: { translation: "bordure", warnOnly: true } } });
    const model = replies("@@a@@\nle bord\n\n@@b@@\nla bordure");
    const segments = [
      { id: "a", text: "the edge" },
      { id: "b", text: "an edge" },
    ];
    const result = await translateSegments({ ...base, glossary, translator: model, segments, logger: log, sourcePath: "docs/a.md" });
    expect(result.translations.get("a")).toBe("le bord");
    expect(keptWarnings(result)).toEqual(new Map([["a", ['"edge" must be translated as "bordure"']]]));
    expect(log.warnings).toEqual([
      '[polystella] docs/a.md → fr: segment "a" kept with glossary warnings: "edge" must be translated as "bordure"',
    ]);
    expect(model.prompts).toHaveLength(1);
  });

  it("accepts any approved rendering, and any capitalisation only with ignoreCase", async () => {
    const run = async (glossary: Glossary, output: string) =>
      translateSegments({ ...base, glossary, translator: replies(`@@a@@\n${output}`), segments: [{ id: "a", text: "Enabled edge" }] });
    const alternatives = withEntries({
      preferredTranslations: { Enabled: { translation: ["activé", "activée"] }, edge: { translation: "bordure", ignoreCase: true } },
    });
    await expect(run(alternatives, "Bordure activée")).resolves.toMatchObject({ batchCount: 1 });
    await expect(run(withEntries({ preferredTranslations: { edge: "bordure" } }), "Bordure activée")).rejects.toThrow(
      /missed glossary entries/,
    );
  });

  it("recognises inflected renderings from the target language's rules, built-in for English", async () => {
    const glossary = withEntries({ preferredTranslations: { politique: { translation: "policy", inflections: true, warnOnly: false } } });
    const result = await translateSegments({
      sourceLocale: "fr",
      targetLocale: "en-US",
      glossary,
      translator: replies("@@a@@\nTwo policies"),
      segments: [{ id: "a", text: "Deux politique" }],
    });
    expect(keptWarnings(result)).toEqual(new Map());
  });

  it("requires every distinct source spelling of a do-not-translate term, even when it inflects", async () => {
    const run = (glossary: Glossary, output: string) =>
      translateSegments({
        ...base,
        glossary,
        translator: replies(`@@a@@\n${output}`),
        segments: [{ id: "a", text: "One Worker, two Workers" }],
      });
    const plain = withEntries({ doNotTranslate: ["Worker", "Workers"] });
    await expect(run(plain, "Un Worker, deux Workers")).resolves.toMatchObject({ batchCount: 1 });
    await expect(run(plain, "Un Worker, deux travailleurs")).rejects.toThrow('"Workers" must stay exactly as written');
    const inflecting = withEntries({ doNotTranslate: [{ term: "Worker", inflections: true, warnOnly: false }] });
    await expect(run(inflecting, "Un Worker, deux Workers")).resolves.toMatchObject({ batchCount: 1 });
    expect(keptWarnings(await run(inflecting, "Un Worker, deux travailleurs"))).toEqual(
      new Map([["a", ['"Workers" must stay exactly as written']]]),
    );
  });

  it("sends back a do-not-translate term kept only in a target-language form, then keeps the exact spelling", async () => {
    const translator = replies("@@a@@\nZwei Workern", "@@a@@\nZwei Workers");
    const result = await translateSegments({
      ...base,
      targetLocale: "de",
      inflectionRules: { de: { suffixes: [["s", "n"]] } },
      glossary: withEntries({ doNotTranslate: [{ term: "Workers", inflections: true, warnOnly: false }] }),
      translator,
      segments: [{ id: "a", text: "Two Workers" }],
    });
    expect(result.translations.get("a")).toBe("Zwei Workers");
    expect(keptWarnings(result)).toEqual(new Map());
    expect(translator.systems[1]).toContain('Problem: "Workers" must stay exactly as written');
    expect(translator.systems[1]).not.toContain("inflected form");
  });

  it("only warns for a term matchInflections found inside a longer source word", async () => {
    const glossary = withEntries({ doNotTranslate: ["Access"] });
    const segments = [{ id: "a", text: "Accessibility matters" }];
    const loose = await translateSegments({
      ...base,
      glossary,
      matchInflections: true,
      translator: replies("@@a@@\nL'accessibilité compte"),
      segments,
    });
    expect(keptWarnings(loose)).toEqual(new Map([["a", ['"Access" must stay exactly as written']]]));
    const kept = await translateSegments({
      ...base,
      glossary,
      matchInflections: true,
      translator: replies("@@a@@\nAccessibility compte"),
      segments,
    });
    expect(keptWarnings(kept)).toEqual(new Map());
  });

  it("checks only terms in a segment's own text, not in the document context", async () => {
    const result = await translateSegments({
      ...base,
      glossary: edge,
      documentContext: "A page about the edge",
      translator: replies("@@a@@\nBonjour"),
      segments: [{ id: "a", text: "Hello" }],
    });
    expect(keptWarnings(result)).toEqual(new Map());
    expect(result.batchCount).toBe(1);
  });

  it("sends one correction with both the markup and the glossary problem", async () => {
    const model = replies("@@a@@\nle bord", "@@a@@\nla {{ps_1}}bordure{{ps_2}}");
    const result = await translateSegments({
      ...base,
      glossary: edge,
      translator: model,
      segments: [{ id: "a", text: "the **edge**", markup: "markdown" }],
    });
    expect(model.systems[1]?.match(/- Segment a/g)).toHaveLength(1);
    expect(model.systems[1]).toMatch(/Problem: "edge" must be translated as "bordure"; /);
    expect(result.translations.get("a")).toBe("la **bordure**");
  });
});

describe("catalog glossary output check", () => {
  const glossary = withEntries({ preferredTranslations: { edge: "bordure", cache: { translation: "cache", warnOnly: true } } });

  it("retries a rejected key with a correction, and leaves it unfilled when it stays wrong", async () => {
    const fixed = replies("@@catalog:0@@\nle bord", "@@catalog:0@@\nla bordure");
    const result = await translateCatalogEntries({
      ...base,
      glossary,
      translator: fixed,
      maxRetries: 1,
      entries: [{ key: "title", source: "the edge" }],
    });
    expect(result.translations.get("title")).toBe("la bordure");
    expect(fixed.systems[1]).toContain('"edge" must be translated as "bordure"');

    const wrong = await translateCatalogEntries({
      ...base,
      glossary,
      translator: replies("@@catalog:0@@\nle bord"),
      maxRetries: 1,
      entries: [{ key: "title", source: "the edge" }],
    });
    expect(wrong.translations.has("title")).toBe(false);
    expect(wrong.tokenFailures).toEqual([expect.objectContaining({ key: "title", problems: ['"edge" must be translated as "bordure"'] })]);
  });

  it("returns warnings by key for kept translations, through translateUiStringsForLocale too", async () => {
    const result = await translateUiStringsForLocale({
      ...base,
      glossary,
      translator: replies("@@catalog:0@@\nle stockage\n\n@@catalog:1@@\nla bordure"),
      sourceDict: { a: "the cache", b: "the edge" },
      localeDict: { a: "", b: "" },
    });
    expect(result.dict).toEqual({ a: "le stockage", b: "la bordure" });
    expect(keptWarnings(result)).toEqual(new Map([["a", ['"cache" must be translated as "cache"']]]));
  });
});

describe("warnOnly flag", () => {
  it("defaults to the entry's inflections value, and an explicit value wins", () => {
    expect(entryFlag("x", "warnOnly")).toBe(false);
    expect(entryFlag({ inflections: true }, "warnOnly")).toBe(true);
    expect(entryFlag({ inflections: true, warnOnly: false }, "warnOnly")).toBe(false);
    expect(entryFlag({ warnOnly: true }, "warnOnly")).toBe(true);
  });

  it("drops warnOnly from the hash when it equals its default", () => {
    const hash = (translation: Glossary["preferredTranslations"][string]) =>
      hashGlossary(withEntries({ preferredTranslations: { edge: translation } }));
    expect(hash({ translation: "bordure", warnOnly: false })).toBe(hash("bordure"));
    expect(hash({ translation: "bordure", inflections: true, warnOnly: true })).toBe(hash({ translation: "bordure", inflections: true }));
    expect(hash({ translation: "bordure", warnOnly: true })).not.toBe(hash("bordure"));
    expect(hash({ translation: "bordure", inflections: true, warnOnly: false })).not.toBe(
      hash({ translation: "bordure", inflections: true }),
    );
  });
});
