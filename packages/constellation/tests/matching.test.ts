import { EMPTY_GLOSSARY, parseGlossaryBundle, selectGlossaryForText } from "@cloudflare/polystella-core";
import { describe, expect, it } from "vitest";

import { type ExampleRules, buildBundle, entryMatches, exampleRules, glossaryInflectionRules, matchExamples } from "../src/index.js";
import { GLOBAL, SHARED_DE, at, dnt, inflection, project, term as termEntry, workspace } from "./fixtures.js";

// Core is the reference: build the bundle a project would fetch, read it as PolyStella does, and see what its matcher picks.
const coreAgrees = (term: string, flags: object, text: string): boolean => {
  // A preferred translation hides a Do not translate entry for the same term, so each list gets its own bundle.
  const picks = [
    workspace({ dnt: [dnt("d", GLOBAL, term, flags)] }),
    workspace({ terms: [termEntry("t", SHARED_DE, term, "x", flags)] }),
  ].map((ws) => {
    const sent = JSON.parse(JSON.stringify(buildBundle(ws, [], "blog", "default", 1)));
    const glossary = parseGlossaryBundle(sent, "bundle").locales["de-DE"];
    if (!glossary) throw new Error("no glossary");
    const picked = selectGlossaryForText(glossary, text, { sourceLocale: "en" }).glossary;
    return picked.doNotTranslate.length + Object.keys(picked.preferredTranslations).length > 0;
  });
  expect(picks[0]).toBe(picks[1]);
  return picks[0] === true;
};

const FLAGS = [{}, { ignoreCase: true }, { inflections: true }, { ignoreCase: true, inflections: true }, { warnOnly: true }];
const TERMS = ["Worker", "worker", "API", "policy", "data center", "Access", "C++", "R2", "日本語", "Bus"];

describe("matchExamples", () => {
  it("agrees with Core's matcher for every example, whatever the flags", () => {
    for (const term of TERMS) {
      for (const flags of FLAGS) {
        for (const example of Object.values(matchExamples(term, flags))) {
          expect(example.matches, `${term} ${JSON.stringify(flags)} ${example.text}`).toBe(coreAgrees(term, flags, example.text));
        }
      }
    }
  });

  it("shows what each switch changes", () => {
    expect(matchExamples("Worker", {})).toEqual({
      ignoreCase: { text: "worker", matches: false },
      inflections: { text: "Workers", matches: false },
    });
    expect(matchExamples("Worker", { ignoreCase: true, inflections: true })).toEqual({
      ignoreCase: { text: "worker", matches: true },
      inflections: { text: "Workers", matches: true },
    });
    expect(matchExamples("policy", { inflections: true }).inflections).toEqual({ text: "policies", matches: true });
    expect(matchExamples("Bus", { inflections: true }).inflections).toEqual({ text: "Buses", matches: true });
  });

  it("has no example where a term can't change", () => {
    expect(matchExamples("日本語", {}).ignoreCase).toBeUndefined();
    expect(matchExamples("C++", {}).inflections).toBeUndefined();
    expect(matchExamples("", {})).toEqual({});
  });

  it("matches the term itself and nothing else without flags", () => {
    expect(entryMatches("Worker", {}, "A Worker runs.")).toBe(true);
    expect(entryMatches("Worker", {}, "A worker runs.")).toBe(false);
    expect(entryMatches("Worker", { inflections: true }, "Workers run.")).toBe(true);
    // Core has no inflection rules for a language it wasn't given.
    expect(entryMatches("Worker", { inflections: true }, "Workers run.", { sourceLocale: "xx", inflectionRules: {} })).toBe(false);
  });

  it("agrees with Core for multi-word, s/x/z-ending, all-caps and mixed-script terms", () => {
    const terms = [
      "edge cache",
      "Pass",
      "box",
      "Quiz",
      "Match",
      "Wish",
      "CDN",
      "DNS records",
      "Workers AI",
      "Cloudflare クラウド",
      "naïve",
      "Straße",
      "Key2",
    ];
    for (const t of terms) {
      for (const flags of [{}, { ignoreCase: true }, { inflections: true }, { ignoreCase: true, inflections: true }]) {
        for (const example of Object.values(matchExamples(t, flags))) {
          expect(example.matches, `${t} ${JSON.stringify(flags)} ${example.text}`).toBe(coreAgrees(t, flags, example.text));
        }
      }
    }
  });

  it("picks the plural spelling Core understands", () => {
    expect(matchExamples("box", { inflections: true }).inflections).toEqual({ text: "boxes", matches: true });
    expect(matchExamples("Match", { inflections: true }).inflections).toEqual({ text: "Matches", matches: true });
    expect(matchExamples("day", { inflections: true }).inflections).toEqual({ text: "days", matches: true });
    expect(matchExamples("CDN", {}).ignoreCase?.text).toBe("cdn");
    expect(matchExamples("cdn", {}).ignoreCase?.text).toBe("Cdn");
    expect(matchExamples("Cdn", {}).ignoreCase?.text).toBe("cdn");
  });
});

describe("examples with a workspace's inflection rules", () => {
  const rules = [
    inflection("pt", {
      suffixes: [
        ["", "s"],
        ["ão", "ões"],
      ],
      words: [["ir", "vá"]],
    }),
    inflection("en", { words: [["child", "children"]] }),
  ];
  const ws = workspace({
    projects: {
      blog: project("blog", ["de-DE"], { sourceLocale: "pt-BR" }),
      www: project("www", ["de-DE"], { sourceLocale: "pt-PT" }),
      docs: project("docs", ["de-DE"], { sourceLocale: "en-US" }),
      old: project("old", ["de-DE"], { sourceLocale: undefined }),
    },
    inflections: rules,
  });
  const inLanguage = (sourceLocale: string, inflectionRules = glossaryInflectionRules(rules)): ExampleRules => ({
    sourceLocale,
    inflectionRules,
  });

  it("takes the view's project's source language, or in shared layers the one every project shares, else English", () => {
    expect(exampleRules(ws, at("blog", "de-DE"))).toEqual(inLanguage("pt"));
    expect(exampleRules(ws, at("old", "de-DE")).sourceLocale).toBe("en");
    expect(exampleRules(ws, at("shared", "de-DE")).sourceLocale).toBe("en");
    const allPortuguese = { ...ws, projects: { blog: ws.projects.blog!, www: ws.projects.www! } };
    expect(exampleRules(allPortuguese, at("shared", "de-DE")).sourceLocale).toBe("pt");
  });

  it("takes a content source's own source language in that source's layers only", () => {
    const sources = [
      { id: "default", name: "Default" },
      { id: "guides", name: "Guides", sourceLocale: "en-GB" },
    ];
    const mixed = { ...ws, projects: { blog: project("blog", ["de-DE"], { sourceLocale: "pt-BR", sources }) } };
    expect(["guides", "default", "all"].map((source) => exampleRules(mixed, at("blog", "de-DE", source)).sourceLocale)).toEqual([
      "en",
      "pt",
      "pt",
    ]);
  });

  it("shows a form from the source language's rules, keyed by language so pt-BR uses pt", () => {
    expect(matchExamples("casa", { inflections: true }, inLanguage("pt-BR")).inflections).toEqual({ text: "casas", matches: true });
    expect(matchExamples("Avião", { inflections: true }, inLanguage("pt-PT")).inflections).toEqual({ text: "Aviões", matches: true });
    expect(matchExamples("ir", {}, inLanguage("pt")).inflections).toEqual({ text: "vá", matches: false });
    expect(matchExamples("Child", { inflections: true }, inLanguage("en-US")).inflections).toEqual({ text: "Children", matches: true });
    // Rules that set one list keep the built-in other one.
    expect(matchExamples("policy", { inflections: true }, inLanguage("en-US")).inflections).toEqual({ text: "policies", matches: true });
  });

  it("shows a form that doesn't count when the rules turn the built-in ones off, and none for a language without rules", () => {
    const noSuffixes = inLanguage("en", { en: { suffixes: [] } });
    expect(matchExamples("Worker", { inflections: true }, noSuffixes).inflections).toEqual({ text: "Workers", matches: false });
    expect(matchExamples("casa", { inflections: true }, inLanguage("ja-JP")).inflections).toBeUndefined();
  });

  it("agrees with Core given the same rules", () => {
    for (const [term, sourceLocale] of [
      ["casa", "pt-BR"],
      ["Avião", "pt"],
      ["ir", "pt"],
      ["Child", "en"],
      ["box", "en"],
      ["luz", "es"],
    ] as const) {
      for (const flags of [{}, { inflections: true }, { ignoreCase: true, inflections: true }]) {
        const given = inLanguage(sourceLocale);
        for (const example of Object.values(matchExamples(term, flags, given))) {
          const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: [{ term, ...flags }] };
          const core = selectGlossaryForText(glossary, example.text, given).stats.sentTerms > 0;
          expect(example.matches, `${term} ${JSON.stringify(flags)} ${example.text}`).toBe(core);
        }
      }
    }
  });
});
