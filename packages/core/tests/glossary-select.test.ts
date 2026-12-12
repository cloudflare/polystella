import { describe, expect, it } from "vitest";

import {
  doNotTranslateTerm,
  EMPTY_GLOSSARY,
  glossaryPluralRulesProblem,
  PromptTooLargeError,
  selectGlossaryForText,
  translateSegments,
  type Glossary,
  type Translator,
} from "../src/index.js";

const glossary: Glossary = {
  ...EMPTY_GLOSSARY,
  doNotTranslate: ["API", "Cloudflare Access", ".NET"],
  preferredTranslations: { Access: "Accès", Worker: "Worker (FR)", Cache: "Cache (FR)" },
  styleRules: [{ category: "tone", instruction: "Use the formal register." }],
  notes: "Keep it short.",
};

const sentTerms = (text: string, matchInflections?: boolean) => {
  const selected = selectGlossaryForText(glossary, text, { matchInflections });
  return [...selected.glossary.doNotTranslate, ...Object.keys(selected.glossary.preferredTranslations)];
};

describe("selectGlossaryForText", () => {
  it.each([
    ["Use the api today", ["API"]],
    ["Rapid scaling and Precache", []],
    ["Meet {{ps_1}}Cloudflare\nAccess{{ps_2}}", ["Cloudflare Access", "Access"]],
    ["Accessibility for Workers", []],
    ["Built on ASP.NET and .NET 8", [".NET"]],
    ["Cache-Control and the Worker.", ["Worker", "Cache"]],
  ])("matches whole terms only: %s", (text, expected) => {
    expect(sentTerms(text)).toEqual(expected);
  });

  it("lets letters follow a term with matchInflections", () => {
    expect(sentTerms("Accessibility for Workers", true)).toEqual(["Access", "Worker"]);
  });

  it("keeps style rules and notes, and counts what it sent", () => {
    const selected = selectGlossaryForText(glossary, "The API");
    expect(selected.glossary).toMatchObject({ styleRules: glossary.styleRules, notes: "Keep it short." });
    expect(selected.stats).toEqual({ totalTerms: 6, sentTerms: 1, sentCharacters: 3, totalRules: 1, sentRules: 1 });
  });

  it("sends a style rule only when its when condition matches", () => {
    const conditional: Glossary = {
      ...EMPTY_GLOSSARY,
      styleRules: [
        { category: "tone", instruction: "Formal." },
        { category: "numbers", instruction: "Comma decimal.", when: { pattern: "\\d" } },
        { category: "tiers", instruction: "Keep tier names.", when: { terms: ["Pro", "Free"] } },
      ],
    };
    const categories = (text: string) => selectGlossaryForText(conditional, text).glossary.styleRules.map((rule) => rule.category);
    expect(categories("Upgrade to pro today")).toEqual(["tone", "tiers"]);
    expect(categories("A Product that costs 9.99")).toEqual(["tone", "numbers"]);
    expect(categories("Welcome back")).toEqual(["tone"]);
    expect(selectGlossaryForText(conditional, "Welcome back").stats).toMatchObject({ totalRules: 3, sentRules: 1 });
  });

  it("combines matchInflections with when.terms", () => {
    const conditional: Glossary = {
      ...EMPTY_GLOSSARY,
      styleRules: [{ category: "tiers", instruction: "Keep tier names.", when: { terms: ["Access"] } }],
    };
    const sent = (text: string, matchInflections?: boolean) =>
      selectGlossaryForText(conditional, text, { matchInflections }).stats.sentRules;
    expect(sent("Accessibility matters")).toBe(0);
    expect(sent("Accessibility matters", true)).toBe(1);
    expect(sent("Welcome", true)).toBe(0);
  });

  it("matches a matchCase term across whitespace and newlines, still case-sensitively", () => {
    const cased: Glossary = { ...EMPTY_GLOSSARY, doNotTranslate: [{ term: "Cloudflare Access", matchCase: true }] };
    const sent = (text: string) => selectGlossaryForText(cased, text).glossary.doNotTranslate.length;
    expect(sent("Meet Cloudflare\n  Access today")).toBe(1);
    expect(sent("Meet cloudflare\nAccess today")).toBe(0);
    expect(sent("Meet Cloudflare Access's")).toBe(1);
  });

  it("matches matchCase terms only with their exact capitalisation", () => {
    const cased: Glossary = {
      ...EMPTY_GLOSSARY,
      doNotTranslate: [{ term: "API", matchCase: true }, "Workers", { term: "R2" }, { term: "D1", matchCase: false }],
      preferredTranslations: { Edge: { translation: "Edge", matchCase: true }, cache: "Cache (FR)", blog: { translation: "Blog" } },
    };
    const sent = (text: string) => {
      const selected = selectGlossaryForText(cased, text).glossary;
      return [...selected.doNotTranslate.map(doNotTranslateTerm), ...Object.keys(selected.preferredTranslations)];
    };
    expect(sent("the api, the edge, workers, r2, d1, BLOG and CACHE")).toEqual(["Workers", "R2", "D1", "cache", "blog"]);
    expect(sent("The API on the Edge")).toEqual(["API", "Edge"]);
  });
});

describe("selectGlossaryForText plurals", () => {
  const plural: Glossary = {
    ...EMPTY_GLOSSARY,
    doNotTranslate: ["Tunnel", { term: "Worker", plurals: true }, { term: "API", matchCase: true, plurals: true }, "R2"],
    preferredTranslations: {
      policy: "politique",
      address: "adresse",
      "data center": "centre de données",
      Pro: { translation: "Pro", plurals: false },
      "C++": "C++",
      R2: "R2 (FR)",
    },
  };
  const sent = (text: string, options: Parameters<typeof selectGlossaryForText>[2] = { sourceLocale: "en-US" }) => {
    const selected = selectGlossaryForText(plural, text, options).glossary;
    return [...selected.doNotTranslate.map(doNotTranslateTerm), ...Object.keys(selected.preferredTranslations)];
  };

  it.each([
    ["Two policies, three addresses", ["policy", "address"]],
    ["Our data\ncenters", ["data center"]],
    ["Tunnels and Workers", ["Worker"]],
    ["Two APIs, not apis", ["API"]],
    ["Pros and cons", []],
    ["Two R2s", []],
    ["Policyholders and addressed letters", []],
  ])("matches English plurals on an English source: %s", (text, expected) => {
    expect(sent(text)).toEqual(expected);
  });

  it("matches exactly without a source locale, for a language without a rule, or for a malformed tag", () => {
    expect(sent("Two policies and Workers", {})).toEqual([]);
    expect(sent("Two policies and Workers", { sourceLocale: "de-DE" })).toEqual([]);
    expect(sent("Two policies and Workers", { sourceLocale: "not a tag!" })).toEqual([]);
  });

  it("uses a configured rule for its language, replacing the built-in one", () => {
    const casas: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { casa: "house", luz: "light", policy: "Richtlinie" } };
    const pluralRules = {
      es: [
        ["", "s"],
        ["z", "ces"],
      ],
      en: [["", "s"]],
    } as const;
    const keys = (text: string, sourceLocale: string) =>
      Object.keys(selectGlossaryForText(casas, text, { sourceLocale, pluralRules }).glossary.preferredTranslations);
    expect(keys("Las casas y las luces", "es-MX")).toEqual(["casa", "luz"]);
    expect(keys("Two policies", "en")).toEqual([]);
    expect(keys("Two policys", "en")).toEqual(["policy"]);
    expect(keys("Two policies", "en-GB")).toEqual([]);
    expect(selectGlossaryForText(casas, "Two policies", { sourceLocale: "en", pluralRules: { en: [] } }).stats.sentTerms).toBe(0);
  });

  it("keeps ending-swap plurals when matchInflections is on", () => {
    expect(sent("Tunnels and Professionals", { sourceLocale: "en", matchInflections: true })).toEqual(["Tunnel", "Pro"]);
    expect(sent("Two policies", { sourceLocale: "en", matchInflections: true })).toEqual(["policy"]);
  });

  it("combines matchCase with plurals, and matches a y-ending term's ies plural", () => {
    const cased: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: { Policy: { translation: "Politique", matchCase: true }, POLICY: "POLITIQUE" },
    };
    const keys = (text: string) => Object.keys(selectGlossaryForText(cased, text, { sourceLocale: "en" }).glossary.preferredTranslations);
    expect(keys("Two Policies")).toEqual(["Policy", "POLICY"]);
    expect(keys("two policies")).toEqual(["POLICY"]);
    expect(keys("TWO POLICIES")).toEqual(["POLICY"]);
  });

  it("doesn't crash or misapply for prototype-like keys in pluralRules", () => {
    const pluralRules = JSON.parse('{"constructor":[["","x"]],"__proto__":[["","x"]]}') as Record<string, [string, string][]>;
    expect(sent("Two policies", { sourceLocale: "en", pluralRules })).toEqual(["policy"]);
  });

  it("keeps when.terms exact", () => {
    const conditional: Glossary = {
      ...EMPTY_GLOSSARY,
      styleRules: [{ category: "tiers", instruction: "Keep tier names.", when: { terms: ["Pro"] } }],
    };
    expect(selectGlossaryForText(conditional, "Pros and cons", { sourceLocale: "en" }).stats.sentRules).toBe(0);
  });
});

describe("glossaryPluralRulesProblem", () => {
  it.each([
    [{ es: [["", "s"]] }, undefined],
    [{ en: [] }, undefined],
    [[], "must be an object"],
    [{ "en-US": [["", "s"]] }, 'key "en-US" must be a lowercase language code'],
    [{ es: "s" }, "es must be an array"],
    [{ es: [["", ""]] }, "es[0] must be [ending, replacement]"],
    [{ es: [["s"]] }, "es[0] must be [ending, replacement]"],
    [{ es: [["Z", "ces"]] }, "es[0] must be [ending, replacement]"],
  ])("checks %j", (value, problem) => {
    const result = glossaryPluralRulesProblem(value);
    if (problem === undefined) expect(result).toBeUndefined();
    else expect(result).toContain(problem);
  });
});

describe("translateSegments glossary and prompt ceiling", () => {
  const base = { glossary, sourceLocale: "en", targetLocale: "fr" };
  const echo = (systems: string[]): Translator => ({
    modelId: "echo",
    async translate(system, user) {
      systems.push(system);
      return [...user.matchAll(/^@@([^@\n]+?)@@$/gm)].map(([, id]) => `@@${id}@@\nFR`).join("\n\n");
    },
  });

  it("sends each batch only the terms in its segments or document context", async () => {
    const systems: string[] = [];
    await translateSegments({
      ...base,
      translator: echo(systems),
      segments: [{ id: "a", text: "Try the API" }],
      documentContext: "A page about Cache",
    });
    expect(systems[0]).toContain("- API");
    expect(systems[0]).toContain("- Cache -> Cache (FR)");
    expect(systems[0]).not.toContain("Accès");
    expect(systems[0]).toContain("Use the formal register.");
  });

  it("prints match-case entries as their text and flags match-case preferred translations", async () => {
    const systems: string[] = [];
    await translateSegments({
      ...base,
      glossary: {
        ...EMPTY_GLOSSARY,
        doNotTranslate: [{ term: "API", matchCase: true }],
        preferredTranslations: { Edge: { translation: "Bord", matchCase: true }, cache: { translation: "Cache (FR)", matchCase: false } },
      },
      translator: echo(systems),
      segments: [{ id: "a", text: "The API at the Edge, with a cache" }],
    });
    expect(systems[0]).toContain("- API\n");
    expect(systems[0]).toContain("- Edge -> Bord (match case)");
    expect(systems[0]).toContain("- cache -> Cache (FR)\n");
  });

  it("sends a preferred translation for its plural on an English source and tells the model to inflect it", async () => {
    const systems: string[] = [];
    await translateSegments({
      ...base,
      translator: echo(systems),
      segments: [{ id: "a", text: "Two Workers" }],
      pluralRules: { fr: [["", "s"]] },
    });
    expect(systems[0]).toContain("- Worker -> Worker (FR)");
    expect(systems[0]).toContain("Inflect each rendering");
  });

  it("splits a batch whose whole prompt is over maxPromptTokens, and fails when one segment is", async () => {
    const systems: string[] = [];
    const segments = ["a", "b", "c", "d"].map((id) => ({ id, text: "x".repeat(800) }));
    const result = await translateSegments({ ...base, translator: echo(systems), segments, maxPromptTokens: 450 });
    expect(result.batchCount).toBe(4);
    expect(result.translations.size).toBe(4);

    const rejected = translateSegments({ ...base, translator: echo([]), segments: [segments[0]!], maxPromptTokens: 100 });
    await expect(rejected).rejects.toBeInstanceOf(PromptTooLargeError);
    await expect(rejected).rejects.toThrow(/prompt for segment "a" is about \d+ tokens, over maxPromptTokens \(100\)/);
  });
});
