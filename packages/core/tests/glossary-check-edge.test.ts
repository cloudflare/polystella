import { describe, expect, it } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import { checkGlossaryOutput, type GlossaryCheckOptions, type GlossaryProblems } from "../src/glossary-check.js";
import { EMPTY_GLOSSARY, translateSegments, type Glossary, type Translator } from "../src/index.js";
import { keptWarnings } from "./fixtures/outcomes.js";

// Edge cases for the output check that glossary-check.test.ts and glossary-output-cases.ts don't cover.

const withEntries = (entries: Partial<Pick<Glossary, "doNotTranslate" | "preferredTranslations">>): Glossary => ({
  ...EMPTY_GLOSSARY,
  ...entries,
});
// Corrective resends draw on the batch budget, so allow one.
const base = { sourceLocale: "en", targetLocale: "fr", maxRetries: 1 };

/** A model that gives each answer in turn, repeating the last, and records every system and user prompt. */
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

/** Runs the check on one segment "s". */
function check(
  glossary: Glossary,
  source: string,
  output: string,
  options: Partial<GlossaryCheckOptions> = {},
): GlossaryProblems | undefined {
  return checkGlossaryOutput(glossary, [{ id: "s", text: source }], new Map([["s", output]]), { ...base, ...options }).get("s");
}

const edge = withEntries({ preferredTranslations: { edge: "bordure" } });

describe("output boundaries in word scripts", () => {
  it.each(["la bordure.", "(bordure)", "la bordure's", "l'bordure", "bordure\u200b", "«bordure»", "bordure,bordure", "bordure"])(
    "accepts %j",
    (output) => {
      expect(check(edge, "the edge", output)).toBeUndefined();
    },
  );

  it.each(["les bordures", "bordure2", "2bordure", "abordure", "bordureé"])("rejects %j", (output) => {
    expect(check(edge, "the edge", output)?.reject).toHaveLength(1);
  });

  it("is not thrown off by `{{ps_N}}` placeholders right next to the term", async () => {
    expect(check(edge, "the {{ps_1}}edge{{ps_2}}", "la {{ps_1}}bordure{{ps_2}}")).toBeUndefined();
    const result = await translateSegments({
      ...base,
      glossary: edge,
      translator: replies("@@a@@\nla {{ps_1}}bordure{{ps_2}}"),
      segments: [{ id: "a", text: "the **edge**", markup: "markdown" }],
    });
    expect(result.translations.get("a")).toBe("la **bordure**");
    expect(result.batchCount).toBe(1);
  });

  it("matches a multi-word term across a line break or a double space, in the source and the output", () => {
    const glossary = withEntries({ preferredTranslations: { "edge case": "cas limite" } });
    expect(check(glossary, "an edge\ncase", "un cas\n limite")).toBeUndefined();
    expect(check(glossary, "an edge  case", "un  cas \t limite")).toBeUndefined();
    expect(check(glossary, "an edge\n\ncase", "un cas limitrophe")?.reject).toEqual(['"edge case" must be translated as "cas limite"']);
  });

  it("collapses whitespace when comparing a multi-word do-not-translate term", () => {
    const glossary = withEntries({ doNotTranslate: ["Durable Objects"] });
    expect(check(glossary, "Use Durable Objects", "Utilisez Durable\nObjects")).toBeUndefined();
    expect(check(glossary, "Use Durable\nObjects", "Utilisez les objets durables")?.reject).toEqual([
      '"Durable Objects" must stay exactly as written',
    ]);
  });

  it("treats a combining mark after the term as part of the word", () => {
    const glossary = withEntries({ preferredTranslations: { cafe: "cafe" } });
    expect(check(glossary, "the cafe", "le cafe\u0301")?.reject).toHaveLength(1);
  });

  it("does not accept a Hindi term followed by a vowel sign", () => {
    const glossary = withEntries({ preferredTranslations: { book: "पुस्तक" } });
    expect(check(glossary, "the book", "ये पुस्तकें हैं", { targetLocale: "hi" })?.reject).toHaveLength(1);
  });
});

describe("placeholders and whitespace in the texts compared", () => {
  it("ignores placeholder and tag names in the source and the output", () => {
    const id = withEntries({ preferredTranslations: { id: { translation: "identifiant", ignoreCase: true }, name: "nom" } });
    expect(check(id, 'See <ph id="1">the docs</ph>, {{name}}', 'Voir <ph id="1">la doc</ph>, {{name}}')).toBeUndefined();
    expect(check(edge, "the edge", "la {{bordure}}")?.reject).toEqual(['"edge" must be translated as "bordure"']);
  });

  it("matches a rendering written with a no-break space or a double space", () => {
    const glossary = withEntries({ preferredTranslations: { "data center": "centre\u00a0de  données" } });
    expect(check(glossary, "a data center", "un centre de données")).toBeUndefined();
    expect(check(glossary, "a data center", "un centre\u00a0de données")).toBeUndefined();
  });
});

describe("output boundaries in substring and Korean scripts", () => {
  const preferred = (translation: string) => withEntries({ preferredTranslations: { user: translation } });

  it.each([
    ["zh-CN", "用户", "新用户设置", "新账号设置"],
    ["zh-Hant-TW", "使用者", "新使用者設定", "新帳號設定"],
    ["km", "អ្នកប្រើ", "ការកំណត់អ្នកប្រើប្រាស់", "ការកំណត់គណនី"],
    ["my", "အသုံးပြုသူ", "အသုံးပြုသူများ", "အကောင့်များ"],
    ["lo", "ຜູ້ໃຊ້", "ການຕັ້ງຄ່າຜູ້ໃຊ້ງານ", "ການຕັ້ງຄ່າບັນຊີ"],
  ])("%s: a term inside a longer word passes, a missing one is rejected", (targetLocale, term, present, absent) => {
    expect(check(preferred(term), "the user", present, { targetLocale })).toBeUndefined();
    expect(check(preferred(term), "the user", absent, { targetLocale })?.reject).toHaveLength(1);
  });

  it("zh: a do-not-translate Latin term still needs its exact spelling", () => {
    const glossary = withEntries({ doNotTranslate: ["Workers"] });
    expect(check(glossary, "Deploy Workers", "部署Workers应用", { targetLocale: "zh-CN" })).toBeUndefined();
    expect(check(glossary, "Deploy Workers", "部署worker应用", { targetLocale: "zh-CN" })?.reject).toHaveLength(1);
  });

  it.each([
    ["at the very start", "설정을 엽니다"],
    ["after a space", "열기 설정을 엽니다"],
    ["after punctuation", "열기: (설정)"],
    ["with a particle", "설정이 바뀌었습니다"],
  ])("ko: the term %s passes", (_name, output) => {
    expect(check(preferred("설정"), "the user", output, { targetLocale: "ko" })).toBeUndefined();
  });

  it.each([
    ["embedded in a Hangul word", "재설정을 엽니다"],
    ["after a Latin letter", "abc설정을 엽니다"],
    ["after a digit", "2설정"],
  ])("ko: the term %s is rejected", (_name, output) => {
    expect(check(preferred("설정"), "the user", output, { targetLocale: "ko" })?.reject).toHaveLength(1);
  });

  it("ko: the term's end is free, so a longer word starting with it passes", () => {
    expect(check(preferred("설정"), "the user", "설정값", { targetLocale: "ko-KR" })).toBeUndefined();
  });
});

describe("renderings with inflections and target rules", () => {
  const rules = { es: { suffixes: [["", "s"]] as Array<[string, string]> } };
  const glossary = withEntries({
    preferredTranslations: { edge: { translation: ["borde", "filo"], inflections: true, warnOnly: false } },
  });
  const options = { targetLocale: "es-MX", inflectionRules: rules };

  it.each(["el borde", "los bordes", "el filo", "los filos"])("accepts %j", (output) => {
    expect(check(glossary, "the edge", output, options)).toBeUndefined();
  });

  it("rejects an output with neither rendering nor a covered form, naming both renderings", () => {
    expect(check(glossary, "the edge", "los cantos", options)).toEqual({
      reject: ['"edge" must be translated as one of "borde", "filo" (or an inflected form)'],
      warn: [],
    });
  });

  it("finds the plural source form through the source language's rules", () => {
    expect(check(glossary, "two edges", "dos cantos", options)?.reject).toHaveLength(1);
    expect(check(glossary, "two edges", "dos filos", options)).toBeUndefined();
  });

  it("warns instead of rejecting when the entry only inflects (the default for warnOnly)", () => {
    const lenient = withEntries({ preferredTranslations: { edge: { translation: ["borde", "filo"], inflections: true } } });
    expect(check(lenient, "the edge", "los cantos", options)).toEqual({
      reject: [],
      warn: ['"edge" must be translated as one of "borde", "filo" (or an inflected form)'],
    });
  });

  it("says nothing when the exact rendering is present, even if the target has no rules", () => {
    expect(check(glossary, "the edge", "el borde", { targetLocale: "pt" })).toBeUndefined();
  });

  it("does not let a form of one rendering excuse a different capitalisation unless ignoreCase", () => {
    expect(check(glossary, "the edge", "Los Bordes", options)?.reject).toHaveLength(1);
    const folded = withEntries({
      preferredTranslations: { edge: { translation: ["borde", "filo"], inflections: true, ignoreCase: true, warnOnly: false } },
    });
    expect(check(folded, "the edge", "Los Bordes", options)).toBeUndefined();
  });
});

describe("do-not-translate with ignoreCase and several spellings", () => {
  it("keeps the source's own spelling when lowercasing lengthens the text (dotted İ)", () => {
    const glossary = withEntries({ doNotTranslate: [{ term: "Cloudflare", ignoreCase: true }] });
    expect(check(glossary, "İstanbul uses CLOUDFLARE", "İstanbul CLOUDFLARE kullanıyor", { targetLocale: "tr" })).toBeUndefined();
    expect(check(glossary, "İstanbul uses CLOUDFLARE", "İstanbul cloudflare kullanıyor", { targetLocale: "tr" })?.reject).toEqual([
      '"CLOUDFLARE" must stay exactly as written',
    ]);
  });

  const glossary = withEntries({ doNotTranslate: [{ term: "Workers", ignoreCase: true }] });

  it("requires every distinct source spelling", () => {
    expect(check(glossary, "Workers and WORKERS", "Workers et WORKERS")).toBeUndefined();
    expect(check(glossary, "Workers and WORKERS", "Workers et workers")?.reject).toEqual(['"WORKERS" must stay exactly as written']);
    expect(check(glossary, "Workers and WORKERS", "Les workers et Workers")?.reject).toEqual(['"WORKERS" must stay exactly as written']);
  });

  it("reports each missing spelling separately", () => {
    expect(check(glossary, "Workers and WORKERS", "travailleurs")?.reject).toEqual([
      '"Workers" must stay exactly as written',
      '"WORKERS" must stay exactly as written',
    ]);
  });

  it("does not require a spelling the source never used", () => {
    expect(check(glossary, "WORKERS", "WORKERS")).toBeUndefined();
  });
});

describe("loose source matches", () => {
  it("warn even when the entry's warnOnly is explicitly false, and reject once the match is exact", () => {
    const glossary = withEntries({ preferredTranslations: { edge: { translation: "bordure", warnOnly: false } } });
    const loose = check(glossary, "edgeless design", "Design sans fond", { matchInflections: true });
    expect(loose).toEqual({ reject: [], warn: ['"edge" must be translated as "bordure"'] });
    expect(check(glossary, "the edge", "Design sans fond", { matchInflections: true })?.reject).toHaveLength(1);
  });

  it("only needs the start boundary for the translation after a loose match", () => {
    const glossary = withEntries({ preferredTranslations: { edge: "bordure" } });
    expect(check(glossary, "edgeless design", "Design sans bordures", { matchInflections: true })).toBeUndefined();
    expect(check(glossary, "edgeless design", "Design sans bordures")).toBeUndefined();
  });
});

describe("inflecting entries and the target's rules", () => {
  it("does not warn when the exact term is present and the target has no rules", () => {
    const glossary = withEntries({ preferredTranslations: { edge: { translation: "bordure", inflections: true } } });
    expect(check(glossary, "the edge", "la bordure")).toBeUndefined();
  });

  it("warns by default when the target has rules but the form isn't covered", () => {
    const glossary = withEntries({ preferredTranslations: { politique: { translation: "policy", inflections: true } } });
    expect(check(glossary, "la politique", "the rule", { sourceLocale: "fr", targetLocale: "en" })).toEqual({
      reject: [],
      warn: ['"politique" must be translated as "policy" (or an inflected form)'],
    });
  });

  it("keeps a do-not-translate term warn-only by default when it inflects, and rejects it when explicitly false", () => {
    const run = (warnOnly: boolean | undefined) =>
      check(
        withEntries({ doNotTranslate: [{ term: "Worker", inflections: true, ...(warnOnly === undefined ? {} : { warnOnly }) }] }),
        "A Worker",
        "Un travailleur",
        { targetLocale: "en" },
      );
    expect(run(undefined)?.reject).toEqual([]);
    expect(run(undefined)?.warn).toHaveLength(1);
    expect(run(false)?.reject).toHaveLength(1);
  });
});

describe("segments the model left out", () => {
  const glossary = withEntries({ preferredTranslations: { edge: "bordure" }, doNotTranslate: ["Workers"] });

  it("ignores segments without an answer and answers without a segment", () => {
    const problems = checkGlossaryOutput(
      glossary,
      [
        { id: "a", text: "the edge" },
        { id: "b", text: "Workers" },
      ],
      new Map([
        ["b", "travailleurs"],
        ["extra", "le bord"],
      ]),
      base,
    );
    expect([...problems.keys()]).toEqual(["b"]);
  });

  it("returns nothing for no answers, no segments or an empty glossary", () => {
    const segments = [{ id: "a", text: "the edge" }];
    expect(checkGlossaryOutput(glossary, segments, new Map(), base).size).toBe(0);
    expect(checkGlossaryOutput(glossary, [], new Map([["a", "x"]]), base).size).toBe(0);
    expect(checkGlossaryOutput(EMPTY_GLOSSARY, segments, new Map([["a", "x"]]), base).size).toBe(0);
  });

  it("selects entries per segment: a term used by one segment is not demanded of another", () => {
    const problems = checkGlossaryOutput(
      glossary,
      [
        { id: "a", text: "the edge" },
        { id: "b", text: "nothing here" },
      ],
      new Map([
        ["a", "la bordure"],
        ["b", "rien"],
      ]),
      base,
    );
    expect(problems.size).toBe(0);
  });

  it("copes with an unparsable or missing locale", () => {
    expect(check(edge, "the edge", "le bord", { targetLocale: "not a locale", sourceLocale: "" })?.reject).toHaveLength(1);
  });
});

describe("translateSegments resend with markup and glossary problems in different segments", () => {
  it("resends both, restores the markup-only one and keeps the fixed glossary one", async () => {
    const model = replies(
      "@@a@@\nla bordure {{ps_1}}gras\n\n@@b@@\nle bord",
      "@@a@@\nla {{ps_1}}gras{{ps_2}} bordure\n\n@@b@@\nla bordure",
    );
    const result = await translateSegments({
      ...base,
      glossary: edge,
      translator: model,
      segments: [
        { id: "a", text: "the edge **bold**", markup: "markdown" },
        { id: "b", text: "the edge" },
      ],
    });
    expect(result.translations).toEqual(
      new Map([
        ["a", "la **gras** bordure"],
        ["b", "la bordure"],
      ]),
    );
    expect(model.systems[1]).toMatch(/- Segment a/);
    expect(model.systems[1]).toMatch(/- Segment b/);
  });
});

describe("translateSegments result shape", () => {
  it("has no warnings and keeps batchCount for an empty glossary or no matching entry", async () => {
    for (const glossary of [EMPTY_GLOSSARY, edge]) {
      const model = replies("@@a@@\nBonjour");
      const result = await translateSegments({ ...base, glossary, translator: model, segments: [{ id: "a", text: "Hello" }] });
      expect(keptWarnings(result)).toEqual(new Map());
      expect(result.batchCount).toBe(1);
      expect(model.prompts).toHaveLength(1);
    }
  });

  it("does not check a do-not-translate term that only the document context mentions", async () => {
    const result = await translateSegments({
      ...base,
      glossary: withEntries({ doNotTranslate: ["Workers"] }),
      documentContext: "A page about Workers",
      translator: replies("@@a@@\nBonjour"),
      segments: [{ id: "a", text: "Hello" }],
    });
    expect(keptWarnings(result)).toEqual(new Map());
    expect(result.batchCount).toBe(1);
  });

  it("resends only the rejected segment and keeps the other segment's warning", async () => {
    const glossary = withEntries({
      preferredTranslations: { edge: "bordure", cache: { translation: "cache", warnOnly: true } },
    });
    const model = replies("@@a@@\nle bord\n\n@@b@@\nle stockage", "@@a@@\nla bordure");
    const result = await translateSegments({
      ...base,
      glossary,
      translator: model,
      segments: [
        { id: "a", text: "the edge" },
        { id: "b", text: "the cache" },
      ],
    });
    expect(result.translations.get("a")).toBe("la bordure");
    expect(result.translations.get("b")).toBe("le stockage");
    expect(keptWarnings(result)).toEqual(new Map([["b", ['"cache" must be translated as "cache"']]]));
    expect(result.batchCount).toBe(2);
    expect(model.prompts[1]).toContain("@@a@@");
    expect(model.prompts[1]).not.toContain("@@b@@");
  });

  it("drops a warning the resend fixed, and keeps the one it didn't", async () => {
    const glossary = withEntries({
      preferredTranslations: {
        edge: "bordure",
        cache: { translation: "cache", warnOnly: true },
        node: { translation: "nœud", warnOnly: true },
      },
    });
    const model = replies("@@a@@\nle bord, le stockage, le point", "@@a@@\nla bordure, le cache, le point");
    const result = await translateSegments({
      ...base,
      glossary,
      translator: model,
      segments: [{ id: "a", text: "the edge, the cache, the node" }],
    });
    expect(keptWarnings(result)).toEqual(new Map([["a", ['"node" must be translated as "nœud"']]]));
  });

  it("lets the inline-markup error win when both problems survive the resend", async () => {
    const run = translateSegments({
      ...base,
      glossary: edge,
      translator: replies("@@a@@\nle bord"),
      segments: [{ id: "a", text: "the **edge**", markup: "markdown" }],
    });
    await expect(run).rejects.toMatchObject({ name: "InlineMarkupError" });
  });

  it("fails with a GlossaryMismatchError naming every rejected segment, when markup is fine", async () => {
    const run = translateSegments({
      ...base,
      glossary: edge,
      translator: replies("@@a@@\nle bord\n\n@@b@@\nle bord"),
      segments: [
        { id: "a", text: "the edge" },
        { id: "b", text: "an edge" },
      ],
    });
    await expect(run).rejects.toMatchObject({ name: "GlossaryMismatchError", corrections: [{ id: "a" }, { id: "b" }] });
  });

  it("does not resend or reject a segment that only has a warnOnly miss, even next to markup that is fine", async () => {
    const model = replies("@@a@@\nle {{ps_1}}bord{{ps_2}}");
    const result = await translateSegments({
      ...base,
      glossary: withEntries({ preferredTranslations: { edge: { translation: "bordure", warnOnly: true } } }),
      translator: model,
      segments: [{ id: "a", text: "the <b>edge</b>", markup: "html" }],
    });
    expect(result.batchCount).toBe(1);
    expect(keptWarnings(result).get("a")).toEqual(['"edge" must be translated as "bordure"']);
  });
});

describe("catalog glossary output check", () => {
  const glossary = withEntries({
    preferredTranslations: { edge: "bordure", cache: { translation: "cache", warnOnly: true } },
  });

  it("sends the token problem and the glossary problem of one key in a single correction", async () => {
    const model = replies("@@catalog:0@@\nle bord de {{nom}}", "@@catalog:0@@\nla bordure de {{name}}");
    const result = await translateCatalogEntries({
      ...base,
      glossary,
      translator: model,
      maxRetries: 1,
      entries: [{ key: "title", source: "the edge of {{name}}" }],
    });
    expect(result.translations.get("title")).toBe("la bordure de {{name}}");
    expect(result.tokenFailures).toEqual([]);
    const correction = model.systems[1] ?? "";
    expect(correction.match(/- Segment /g)).toHaveLength(1);
    expect(correction).toContain("missing {{name}}");
    expect(correction).toContain("{{nom}} is not in the source");
    expect(correction).toContain('"edge" must be translated as "bordure"');
  });

  it("lists both problems on the failure when retries run out", async () => {
    const result = await translateCatalogEntries({
      ...base,
      glossary,
      translator: replies("@@catalog:0@@\nle bord de {{nom}}"),
      maxRetries: 1,
      entries: [{ key: "title", source: "the edge of {{name}}" }],
    });
    expect(result.translations.has("title")).toBe(false);
    expect(result.tokenFailures).toEqual([
      { key: "title", missing: ["name"], spurious: ["nom"], problems: ['"edge" must be translated as "bordure"'] },
    ]);
  });

  it("keeps a warnOnly key's translation and warning while a rejected key is retried", async () => {
    const model = replies("@@catalog:0@@\nle stockage\n\n@@catalog:1@@\nle bord", "@@catalog:1@@\nla bordure");
    const result = await translateCatalogEntries({
      ...base,
      glossary,
      translator: model,
      maxRetries: 1,
      entries: [
        { key: "a", source: "the cache" },
        { key: "b", source: "the edge" },
      ],
    });
    expect(result.translations).toEqual(
      new Map([
        ["a", "le stockage"],
        ["b", "la bordure"],
      ]),
    );
    expect(keptWarnings(result)).toEqual(new Map([["a", ['"cache" must be translated as "cache"']]]));
    expect(model.prompts[1]).not.toContain("the cache");
    expect(model.systems[1]).not.toContain("le stockage");
  });

  it("returns no warning for a key whose warnOnly miss never reaches the result because the key failed", async () => {
    const both = withEntries({ preferredTranslations: { edge: "bordure", cache: { translation: "cache", warnOnly: true } } });
    const result = await translateCatalogEntries({
      ...base,
      glossary: both,
      translator: replies("@@catalog:0@@\nle bord du stockage"),
      maxRetries: 1,
      entries: [{ key: "a", source: "the edge of the cache" }],
    });
    expect(result.translations.has("a")).toBe(false);
    expect(keptWarnings(result)).toEqual(new Map());
  });

  it("has no warnings and the same batchCount for an empty glossary or no matching entry", async () => {
    const entries = [{ key: "a", source: "Hello" }];
    for (const g of [EMPTY_GLOSSARY, glossary]) {
      const entriesResult = await translateCatalogEntries({ ...base, glossary: g, translator: replies("@@catalog:0@@\nBonjour"), entries });
      expect(keptWarnings(entriesResult)).toEqual(new Map());
      expect(entriesResult.batchCount).toBe(1);
      const uiResult = await translateUiStringsForLocale({
        ...base,
        glossary: g,
        translator: replies("@@catalog:0@@\nBonjour"),
        sourceDict: { a: "Hello" },
        localeDict: { a: "" },
      });
      expect(keptWarnings(uiResult)).toEqual(new Map());
      expect(uiResult.batchCount).toBe(1);
    }
  });

  it("does not demand a rendering for a term that only appears as a placeholder name", async () => {
    const result = await translateCatalogEntries({
      ...base,
      glossary: edge,
      translator: replies("@@catalog:0@@\nVider {{edge}}"),
      maxRetries: 0,
      entries: [{ key: "clear", source: "Clear {{edge}}" }],
    });
    expect(result.translations.get("clear")).toBe("Vider {{edge}}");
  });

  it("reads ICU messages as their visible text: names aren't terms, branch text is", async () => {
    const run = (source: string, answer: string, targetLocale = "fr") =>
      translateCatalogEntries({
        ...base,
        targetLocale,
        glossary: withEntries({ preferredTranslations: { user: "utilisateur", edge: "bordure" } }),
        translator: replies(`@@catalog:0@@\n${answer}`),
        maxRetries: 0,
        messageSyntax: "icu",
        entries: [{ key: "k", source }],
      });
    expect((await run("Welcome, {user}", "Bienvenue, {user}")).translations.get("k")).toBe("Bienvenue, {user}");
    const branch = await run("{count, plural, one {# edge} other {# edges}}", "{count, plural, one {# bord} other {# bords}}");
    expect(branch.tokenFailures).toEqual([expect.objectContaining({ problems: ['"edge" must be translated as "bordure"'] })]);
    // Japanese has no "one" branch, so the term only there isn't required.
    const dropped = await run("{count, plural, one {# edge} other {# items}}", "{count, plural, other {# 個}}", "ja");
    expect(dropped.translations.get("k")).toBe("{count, plural, other {# 個}}");
  });
});

describe("glossary check on backtick-heavy text", () => {
  it("finishes in linear time on long runs of backticks", () => {
    const text = `${"`".repeat(50_000)}${"edge ".repeat(10_000)}${"` `` ".repeat(10_000)}`;
    const problems = checkGlossaryOutput(
      { ...EMPTY_GLOSSARY, preferredTranslations: { edge: "bordure" } },
      [{ id: "s", text }],
      new Map([["s", text]]),
      { sourceLocale: "en", targetLocale: "fr" },
    );
    expect(problems.get("s")?.reject).toEqual(['"edge" must be translated as "bordure"']);
  });
});
