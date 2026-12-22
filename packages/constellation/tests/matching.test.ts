import { parseGlossaryBundle, selectGlossaryForText } from "@cloudflare/polystella-core";
import { describe, expect, it } from "vitest";

import { buildBundle, entryMatches, matchExamples } from "../src/index.js";
import { GLOBAL, SHARED_DE, dnt, term as termEntry, workspace } from "./fixtures.js";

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
    expect(entryMatches("Worker", { inflections: true }, "Workers run.", "xx")).toBe(false);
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
