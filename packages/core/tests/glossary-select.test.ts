import { describe, expect, it } from "vitest";

import {
  doNotTranslateTerm,
  EMPTY_GLOSSARY,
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
