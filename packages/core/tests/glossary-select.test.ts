import { describe, expect, it } from "vitest";

import {
  doNotTranslateTerm,
  EMPTY_GLOSSARY,
  glossaryInflectionRulesProblem,
  PromptTooLargeError,
  selectGlossaryForText,
  translateSegments,
  type Glossary,
  type GlossaryInflectionRules,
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
    ["Use the API today, not the api", ["API"]],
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

  it("matches a term across whitespace and newlines, in its exact capitalisation by default", () => {
    const cased: Glossary = { ...EMPTY_GLOSSARY, doNotTranslate: ["Cloudflare Access"] };
    const sent = (text: string) => selectGlossaryForText(cased, text).glossary.doNotTranslate.length;
    expect(sent("Meet Cloudflare\n  Access today")).toBe(1);
    expect(sent("Meet cloudflare\nAccess today")).toBe(0);
    expect(sent("Meet Cloudflare Access's")).toBe(1);
  });

  it("matches ignoreCase terms in any capitalisation and other terms only exactly", () => {
    const cased: Glossary = {
      ...EMPTY_GLOSSARY,
      doNotTranslate: ["API", { term: "workers", ignoreCase: true }, { term: "R2" }, { term: "D1", ignoreCase: false }],
      preferredTranslations: { Edge: "Edge", cache: { translation: "Cache (FR)", ignoreCase: true }, blog: { translation: "Blog" } },
    };
    const sent = (text: string) => {
      const selected = selectGlossaryForText(cased, text).glossary;
      return [...selected.doNotTranslate.map(doNotTranslateTerm), ...Object.keys(selected.preferredTranslations)];
    };
    expect(sent("the api, the edge, Workers, r2, D1, BLOG and CACHE")).toEqual(["workers", "D1", "cache"]);
    expect(sent("The API on the Edge")).toEqual(["API", "Edge"]);
  });
});

describe("selectGlossaryForText inflections", () => {
  const inflected: Glossary = {
    ...EMPTY_GLOSSARY,
    doNotTranslate: ["Tunnel", { term: "Worker", inflections: true }, { term: "API", inflections: true }, "R2"],
    preferredTranslations: {
      policy: { translation: "politique", inflections: true },
      address: { translation: "adresse", inflections: true },
      "data center": { translation: "centre de données", inflections: true },
      Pro: "Pro",
      "C++": { translation: "C++", inflections: true },
      R2: { translation: "R2 (FR)", inflections: true },
    },
  };
  const keys = (glossary: Glossary, text: string, options: Parameters<typeof selectGlossaryForText>[2] = { sourceLocale: "en-US" }) => {
    const selected = selectGlossaryForText(glossary, text, options).glossary;
    return [...selected.doNotTranslate.map(doNotTranslateTerm), ...Object.keys(selected.preferredTranslations)];
  };
  const sent = (text: string, options?: Parameters<typeof selectGlossaryForText>[2]) => keys(inflected, text, options);

  it.each([
    ["Two policies, three addresses", ["policy", "address"]],
    ["Our data\ncenters", ["data center"]],
    ["Tunnels and Workers", ["Worker"]],
    ["Two APIs, not apis", ["API"]],
    ["Pros and cons", []],
    ["Two R2s", []],
    ["Policyholders and addressed letters", []],
  ])("matches English suffixes for entries with inflections on: %s", (text, expected) => {
    expect(sent(text)).toEqual(expected);
  });

  it("leaves inflections off for both lists when an entry doesn't set them", () => {
    const plain: Glossary = { ...EMPTY_GLOSSARY, doNotTranslate: ["Worker"], preferredTranslations: { policy: "politique" } };
    expect(keys(plain, "Two policies and Workers")).toEqual([]);
    expect(keys(plain, "One policy and a Worker")).toEqual(["Worker", "policy"]);
  });

  it.each([
    [false, false, ["Policy"]],
    [true, false, ["policy", "Policy"]],
    [false, true, ["Policy", "Policies"]],
    [true, true, ["policy", "Policy", "policies", "Policies"]],
  ])("applies ignoreCase %s and inflections %s independently, on both lists", (ignoreCase, inflections, expected) => {
    const flags = { ignoreCase, inflections };
    const lists: Glossary[] = [
      { ...EMPTY_GLOSSARY, doNotTranslate: [{ term: "Policy", ...flags }] },
      { ...EMPTY_GLOSSARY, preferredTranslations: { Policy: { translation: "Politique", ...flags } } },
    ];
    for (const glossary of lists) {
      const matched = ["policy", "Policy", "policies", "Policies"].filter((text) => keys(glossary, text).length === 1);
      expect(matched).toEqual(expected);
    }
  });

  it("matches exactly without a source locale, for a language without rules, or for a malformed tag", () => {
    expect(sent("Two policies and Workers", {})).toEqual([]);
    expect(sent("Two policies and Workers", { sourceLocale: "de-DE" })).toEqual([]);
    expect(sent("Two policies and Workers", { sourceLocale: "not a tag!" })).toEqual([]);
  });

  it("uses a configured language's arrays, keeping each built-in array it doesn't set", () => {
    const casas: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: Object.fromEntries(
        ["casa", "luz", "policy", "child"].map((term) => [term, { translation: term.toUpperCase(), inflections: true }]),
      ),
    };
    const inflectionRules = {
      es: {
        suffixes: [
          ["", "s"],
          ["z", "ces"],
        ],
      },
      en: { suffixes: [["", "s"]] },
    } as const;
    const terms = (text: string, sourceLocale: string, rules: GlossaryInflectionRules = inflectionRules) =>
      Object.keys(selectGlossaryForText(casas, text, { sourceLocale, inflectionRules: rules }).glossary.preferredTranslations);
    expect(terms("Las casas y las luces", "es-MX")).toEqual(["casa", "luz"]);
    expect(terms("Two policies", "en")).toEqual([]);
    expect(terms("Two policys", "en")).toEqual(["policy"]);
    expect(terms("Two policies", "en", { en: { suffixes: [] } })).toEqual([]);
    const words = { en: { words: [["child", "children"]] } };
    expect(terms("Two policies and their children", "en", words)).toEqual(["policy", "child"]);
  });

  it("matches a Child entry's Children only with inflections on and a words rule", () => {
    const rules = { en: { words: [["child", "children"]] } };
    const off: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { Child: "Criança" } };
    const on: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { Child: { translation: "Criança", inflections: true } } };
    expect(keys(off, "Child", { sourceLocale: "en", inflectionRules: rules })).toEqual(["Child"]);
    expect(keys(off, "Children", { sourceLocale: "en", inflectionRules: rules })).toEqual([]);
    expect(keys(on, "Children", { sourceLocale: "en" })).toEqual([]);
    expect(keys(on, "Children", { sourceLocale: "en", inflectionRules: rules })).toEqual(["Child"]);
    expect(keys(on, "children", { sourceLocale: "en", inflectionRules: rules })).toEqual([]);
  });

  it("matches word groups as whole words, so man → men never reaches human", () => {
    const rules = { en: { words: [["man", "men"]] } };
    const people: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: { man: { translation: "homem", inflections: true }, human: { translation: "humano", inflections: true } },
    };
    const options = { sourceLocale: "en", inflectionRules: rules };
    expect(keys(people, "Two men", options)).toEqual(["man"]);
    expect(keys(people, "A human", options)).toEqual(["human"]);
    expect(keys(people, "Two humans", options)).toEqual(["human"]);
    expect(keys(people, "Two humen", options)).toEqual([]);
    expect(keys(people, "Two women", options)).toEqual([]);
  });

  it("matches every form in an unordered group, at a multi-word term's last word", () => {
    const rules = { pl: { words: [["nowy", "nowa", "nowe"]] }, en: { words: [["child", "children"]] } };
    const forms: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: {
        nowa: { translation: "new", inflections: true },
        Nowy: { translation: "New", inflections: true },
        "parent children": { translation: "pais e filhos", inflections: true },
      },
    };
    expect(keys(forms, "nowy dom, nowe okno", { sourceLocale: "pl", inflectionRules: rules })).toEqual(["nowa"]);
    expect(keys(forms, "Nowe okno", { sourceLocale: "pl", inflectionRules: rules })).toEqual(["Nowy"]);
    expect(keys(forms, "nowym oknem", { sourceLocale: "pl", inflectionRules: rules })).toEqual([]);
    expect(keys(forms, "Every parent child", { sourceLocale: "en", inflectionRules: rules })).toEqual(["parent children"]);
  });

  it("keeps ending-swap suffixes when matchInflections is on", () => {
    expect(sent("Tunnels and Professionals", { sourceLocale: "en", matchInflections: true })).toEqual(["Tunnel", "Pro"]);
    expect(sent("Two policies", { sourceLocale: "en", matchInflections: true })).toEqual(["policy"]);
  });

  it("doesn't crash or misapply for prototype-like keys in inflectionRules", () => {
    const inflectionRules = JSON.parse(
      '{"constructor":{"suffixes":[["","x"]]},"__proto__":{"suffixes":[["","x"]]}}',
    ) as GlossaryInflectionRules;
    expect(sent("Two policies", { sourceLocale: "en", inflectionRules })).toEqual(["policy"]);
  });

  it("matches a multi-word term's last word, a group form that is itself the term, and an ALL CAPS last word", () => {
    const rules = { en: { words: [["child", "children"]] } };
    const options = { sourceLocale: "en", inflectionRules: rules };
    const entry = (term: string, ignoreCase = false): Glossary => ({
      ...EMPTY_GLOSSARY,
      preferredTranslations: { [term]: { translation: "x", inflections: true, ignoreCase } },
    });
    expect(keys(entry("data child"), "all data children", options)).toEqual(["data child"]);
    expect(keys(entry("data child"), "all\ndata   children", options)).toEqual(["data child"]);
    expect(keys(entry("data child"), "all child data", options)).toEqual([]);
    expect(keys(entry("children"), "one child", options)).toEqual(["children"]);
    expect(keys(entry("Children"), "One Child", options)).toEqual(["Children"]);
    expect(keys(entry("Children"), "One child", options)).toEqual([]);
    // An ALL CAPS last word gets both the capitalised and the ALL CAPS forms.
    expect(keys(entry("CHILD"), "Children", options)).toEqual(["CHILD"]);
    expect(keys(entry("CHILD"), "CHILDREN", options)).toEqual(["CHILD"]);
    expect(keys(entry("CHILD"), "children", options)).toEqual([]);
    expect(keys(entry("API"), "Two APIs", { sourceLocale: "en" })).toEqual(["API"]);
    expect(keys(entry("POLICY"), "TWO POLICIES", { sourceLocale: "en" })).toEqual(["POLICY"]);
    expect(keys(entry("POLICY"), "two policies", { sourceLocale: "en" })).toEqual([]);
  });

  it("matches Unicode word groups and capitalises their first letter", () => {
    const rules = {
      pl: {
        words: [
          ["nowy", "nowa", "nowe"],
          ["ósmy", "ósma"],
        ],
      },
      fr: { words: [["café", "cafés"]] },
    };
    const entry = (term: string): Glossary => ({
      ...EMPTY_GLOSSARY,
      doNotTranslate: [{ term, inflections: true }],
    });
    expect(keys(entry("nowy"), "to jest nowa rzecz", { sourceLocale: "pl", inflectionRules: rules })).toEqual(["nowy"]);
    expect(keys(entry("Ósmy"), "Ósma runda", { sourceLocale: "pl", inflectionRules: rules })).toEqual(["Ósmy"]);
    expect(keys(entry("ósmy"), "Ósma runda", { sourceLocale: "pl", inflectionRules: rules })).toEqual([]);
    expect(keys(entry("Café"), "Deux Cafés", { sourceLocale: "fr-FR", inflectionRules: rules })).toEqual(["Café"]);
    expect(keys(entry("café"), "Un cafétéria", { sourceLocale: "fr", inflectionRules: rules })).toEqual([]);
  });

  it.each([false, true])("combines ending swaps and word groups with matchInflections %s and inflections on or off", (matchInflections) => {
    const rules = { en: { words: [["child", "children"]] } };
    const options = { sourceLocale: "en", inflectionRules: rules, matchInflections };
    const entry = (term: string, inflections: boolean): Glossary => ({
      ...EMPTY_GLOSSARY,
      doNotTranslate: [{ term, inflections }],
    });
    // Without the flag an entry matches only itself, plus any letters after it when matchInflections is on.
    expect(keys(entry("Policy", false), "Policies", options)).toEqual([]);
    expect(keys(entry("Policy", false), "Policyholders", options)).toEqual(matchInflections ? ["Policy"] : []);
    expect(keys(entry("Child", false), "Children", options)).toEqual(matchInflections ? ["Child"] : []);
    expect(keys(entry("Child", false), "Childhood", options)).toEqual(matchInflections ? ["Child"] : []);
    expect(keys(entry("Policy", true), "Policies", options)).toEqual(["Policy"]);
    expect(keys(entry("Policy", true), "Policyholders", options)).toEqual(matchInflections ? ["Policy"] : []);
    expect(keys(entry("Child", true), "Children", options)).toEqual(["Child"]);
    expect(keys(entry("Child", true), "Childhood", options)).toEqual(matchInflections ? ["Child"] : []);
  });

  it("lets matchInflections drop the end boundary of an inflected form, with ignoreCase", () => {
    const rules = { en: { words: [["child", "children"]] } };
    const options = { sourceLocale: "en", inflectionRules: rules, matchInflections: true };
    const entry = (term: string, ignoreCase: boolean): Glossary => ({
      ...EMPTY_GLOSSARY,
      doNotTranslate: [{ term, ignoreCase, inflections: true }],
    });
    expect(keys(entry("Policy", true), "POLICIES, policyholders", options)).toEqual(["Policy"]);
    expect(keys(entry("Policy", false), "POLICIES", options)).toEqual([]);
    expect(keys(entry("Child", true), "CHILDRENS books", options)).toEqual(["Child"]);
    expect(keys(entry("Child", false), "Childrens books", options)).toEqual(["Child"]);
    // The start boundary stays.
    expect(keys(entry("Policy", true), "antipolicies", options)).toEqual([]);
  });

  it.each(["C++", ".NET", "a.b", "R&D", "(beta)", "$1", "x|y", "^caret", "back\\slash", "[a]", "q?"])(
    "treats %s as literal text under ignoreCase and inflections",
    (term) => {
      const special: Glossary = { ...EMPTY_GLOSSARY, doNotTranslate: [{ term, ignoreCase: true, inflections: true }] };
      const upper = term.toUpperCase();
      expect(keys(special, `We use ${term} daily`)).toEqual([term]);
      expect(keys(special, `We use ${upper} daily`)).toEqual([term]);
      expect(keys(special, "We use nothing special")).toEqual([]);
    },
  );

  it("doesn't let a regex-special term act as a pattern, and inflects only after a letter", () => {
    const entry = (term: string): Glossary => ({ ...EMPTY_GLOSSARY, doNotTranslate: [{ term, inflections: true }] });
    expect(keys(entry("a.b"), "axb a b")).toEqual([]);
    expect(keys(entry("a.b"), "two a.bs")).toEqual(["a.b"]);
    // A symbol edge is its own boundary, so "C++" has no inflections and still matches before a letter.
    expect(keys(entry("C++"), "two C++s")).toEqual(["C++"]);
    expect(keys(entry(".NET"), "many .NETs")).toEqual([".NET"]);
    expect(keys(entry("a+"), "aaaa")).toEqual([]);
    expect(keys(entry("a.*"), "abc")).toEqual([]);
  });

  it("keeps when.terms exact and case-insensitive", () => {
    const conditional: Glossary = {
      ...EMPTY_GLOSSARY,
      styleRules: [{ category: "tiers", instruction: "Keep tier names.", when: { terms: ["Pro"] } }],
    };
    expect(selectGlossaryForText(conditional, "Pros and cons", { sourceLocale: "en" }).stats.sentRules).toBe(0);
    expect(selectGlossaryForText(conditional, "PRO plan", { sourceLocale: "en" }).stats.sentRules).toBe(1);
  });

  it("counts every approved rendering in the sent characters", () => {
    const options: Glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { On: { translation: ["ativo", "ativa"] } } };
    expect(selectGlossaryForText(options, "On").stats).toMatchObject({ sentTerms: 1, sentCharacters: 2 + 5 + 5 });
  });

  it("counts renderings across entries, and nothing for an array entry that isn't sent", () => {
    const options: Glossary = {
      ...EMPTY_GLOSSARY,
      doNotTranslate: [{ term: "API", ignoreCase: true }],
      preferredTranslations: {
        On: { translation: ["ativo", "ativa", "ativos"], inflections: true },
        Off: { translation: ["desligado", "desligada"] },
      },
    };
    expect(selectGlossaryForText(options, "The API is on", { sourceLocale: "en" }).stats).toEqual({
      totalTerms: 3,
      sentTerms: 1,
      sentCharacters: 3,
      totalRules: 0,
      sentRules: 0,
    });
    expect(selectGlossaryForText(options, "The API is On", { sourceLocale: "en" }).stats).toMatchObject({
      sentTerms: 2,
      sentCharacters: 3 + 2 + 5 + 5 + 6,
    });
  });
});

describe("glossaryInflectionRulesProblem", () => {
  it.each([
    [{ es: { suffixes: [["", "s"]] } }, undefined],
    [{ en: { suffixes: [] } }, undefined],
    [{ en: { words: [["child", "children"]] } }, undefined],
    [{ pl: { words: [["nowy", "nowa", "nowe"]] }, pt: { words: [["ir", "vá"]] } }, undefined],
    [[], "must be an object"],
    [{ "en-US": {} }, 'key "en-US" must be a lowercase language code'],
    [{ es: [["", "s"]] }, "es must be an object with suffixes and/or words"],
    [{ es: { plurals: [] } }, "es.plurals is not recognized"],
    [{ es: { suffixes: "s" } }, "es.suffixes must be an array"],
    [{ es: { suffixes: [["", ""]] } }, "es.suffixes[0] must be [ending, replacement]"],
    [{ es: { suffixes: [["s"]] } }, "es.suffixes[0] must be [ending, replacement]"],
    [{ es: { suffixes: [["Z", "ces"]] } }, "es.suffixes[0] must be [ending, replacement]"],
    [{ es: { suffixes: [["z", "ces", "x"]] } }, "es.suffixes[0] must be [ending, replacement]"],
    [{ es: { suffixes: [[1, "s"]] } }, "es.suffixes[0] must be [ending, replacement]"],
    [{ es: { suffixes: [["", 1]] } }, "es.suffixes[0] must be [ending, replacement]"],
    [{ es: { suffixes: ["zs"] } }, "es.suffixes[0] must be [ending, replacement]"],
    [
      {
        es: {
          suffixes: [
            ["", "s"],
            ["Z", "ces"],
          ],
        },
      },
      "es.suffixes[1] must be [ending, replacement]",
    ],
    [{ es: { suffixes: null } }, "es.suffixes must be an array"],
    [{ en: { words: null } }, "en.words must be an array"],
    [{ en: { words: ["child"] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["child", 3]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["child", ""]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["co-op", "co-ops"]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["r2", "r2s"]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["child", "children"], ["man"]] } }, "en.words[1] must list at least two lowercase single words"],
    [{ en: { words: [["child", "Children"]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ EN: {} }, 'key "EN" must be a lowercase language code'],
    [{ e: {} }, 'key "e" must be a lowercase language code'],
    [{ engl: {} }, 'key "engl" must be a lowercase language code'],
    [{ en: null }, "en must be an object"],
    [{ en: { suffixes: [], word: [] } }, "en.word is not recognized"],
    [null, "must be an object"],
    ["en", "must be an object"],
    [undefined, "must be an object"],
    [{ en: {} }, undefined],
    [{}, undefined],
    [{ en: { suffixes: undefined, words: undefined } }, undefined],
    [{ en: { suffixes: [["", "S"]] } }, undefined],
    [{ pl: { words: [["łódź", "łodzie"]] } }, undefined],
    [{ en: { words: "child" } }, "en.words must be an array"],
    [{ en: { words: [["child"]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["Child", "Children"]] } }, "en.words[0] must list at least two lowercase single words"],
    [{ en: { words: [["data center", "data centers"]] } }, "en.words[0] must list at least two lowercase single words"],
  ])("checks %j", (value, problem) => {
    const result = glossaryInflectionRulesProblem(value);
    if (problem === undefined) expect(result).toBeUndefined();
    else expect(result).toContain(problem);
  });
});

describe("translateSegments glossary and prompt ceiling", () => {
  const base = { glossary, sourceLocale: "en", targetLocale: "fr" };
  // Keeps each source text and adds the preferred renderings its prompt lists, so the output check passes.
  const echo = (systems: string[]): Translator => ({
    modelId: "echo",
    async translate(system, user) {
      systems.push(system);
      const renderings = [...system.matchAll(/^- .+? -> (?:one of: )?(.+?)(?: \((?:ignore case|inflect)(?:, inflect)?\))?$/gm)]
        .flatMap(([, list = ""]) => list.split(" | "))
        .join(" ");
      return [...user.matchAll(/^@@([^@\n]+?)@@\n(.*)$/gm)].map(([, id, text]) => `@@${id}@@\n${text} ${renderings}`).join("\n\n");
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

  it("marks ignore-case and inflected preferred translations, lists alternatives and explains only the marks it uses", async () => {
    const systems: string[] = [];
    await translateSegments({
      ...base,
      glossary: {
        ...EMPTY_GLOSSARY,
        doNotTranslate: [{ term: "api", ignoreCase: true }],
        preferredTranslations: {
          Edge: "Bord",
          cache: { translation: "Cache (FR)", ignoreCase: true },
          Enabled: { translation: ["ativado", "ativada", "ativo", "ativa"], inflections: true },
        },
      },
      translator: echo(systems),
      segments: [{ id: "a", text: "The API at the Edge, with a Cache, Enabled" }],
    });
    expect(systems[0]).toContain("keep each exactly as written in the source text");
    expect(systems[0]).toContain("- api\n");
    expect(systems[0]).toContain("- Edge -> Bord\n");
    expect(systems[0]).toContain("- cache -> Cache (FR) (ignore case)\n");
    expect(systems[0]).toContain("- Enabled -> one of: ativado | ativada | ativo | ativa (inflect)");
    expect(systems[0]).toContain('marked "ignore case" may change its capitalisation');
    expect(systems[0]).toContain('Inflect a rendering marked "inflect"');

    await translateSegments({ ...base, translator: echo(systems), segments: [{ id: "a", text: "A Cache" }] });
    expect(systems[1]).toContain("- Cache -> Cache (FR)\n");
    expect(systems[1]).not.toContain("ignore case");
    expect(systems[1]).not.toContain("Inflect");
  });

  it("sends a preferred translation for its inflected form only when the entry has inflections on", async () => {
    const systems: string[] = [];
    const segments = [{ id: "a", text: "Two Workers" }];
    await translateSegments({ ...base, translator: echo(systems), segments });
    expect(systems[0]).not.toContain("Worker (FR)");
    const inflected = { ...glossary, preferredTranslations: { Worker: { translation: "Worker (FR)", inflections: true } } };
    await translateSegments({
      ...base,
      glossary: inflected,
      translator: echo(systems),
      segments,
      inflectionRules: { fr: { suffixes: [["", "s"]] } },
    });
    expect(systems[1]).toContain("- Worker -> Worker (FR) (inflect)");
    expect(systems[1]).toContain('Inflect a rendering marked "inflect"');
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
