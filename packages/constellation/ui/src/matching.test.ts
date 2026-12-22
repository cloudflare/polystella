import { describe, expect, it } from "vitest";
import { matchingSwitches } from "./matching";

const ENGLISH = { sourceLocale: "en", inflectionRules: {} };

const switches = (term: string, flags: object, kind: "dnt" | "term" = "dnt") =>
  Object.fromEntries(matchingSwitches(term, flags, kind, ENGLISH).map((s) => [s.flag, s]));

describe("matchingSwitches", () => {
  it("has the three switches off by default, with examples from the entry", () => {
    const s = switches("Worker", {});
    expect([s.ignoreCase?.on, s.inflections?.on, s.warnOnly?.on]).toEqual([false, false, false]);
    expect(s.ignoreCase?.example).toBe("“worker” doesn't count as “Worker”.");
    expect(s.inflections?.example).toBe("“Workers” doesn't count as “Worker”.");
  });

  it("changes the examples as the switches turn on, using Core's matcher", () => {
    const s = switches("Worker", { ignoreCase: true, inflections: true });
    expect(s.ignoreCase?.example).toBe("“worker” counts as “Worker”.");
    expect(s.inflections?.example).toBe("“Workers” counts as “Worker”.");
  });

  it("makes warn-only follow Match other forms until it is set", () => {
    expect(switches("Worker", { inflections: true }).warnOnly).toMatchObject({ on: true, follows: "Match other forms" });
    expect(switches("Worker", {}).warnOnly).toMatchObject({ on: false, follows: "Match other forms" });
    const explicit = switches("Worker", { inflections: true, warnOnly: false }).warnOnly;
    expect(explicit?.on).toBe(false);
    expect(explicit).not.toHaveProperty("follows");
    expect(explicit?.hint).toMatch(/only warns when it can't be sure/);
  });

  it("words the warn-only example for the kind of entry", () => {
    expect(switches("Worker", {}, "dnt").warnOnly?.example).toBe("If a translation changes the term, PolyStella asks the model again.");
    expect(switches("Worker", { warnOnly: true }, "term").warnOnly?.example).toBe(
      "If a translation doesn't use the preferred translation, PolyStella keeps it and shows a warning.",
    );
  });

  it("asks for a term while there is none", () => {
    expect(switches("  ", {}).ignoreCase?.example).toBe("Type a term to see an example.");
  });

  it("marks warn-only as following only while it is unset, for both kinds", () => {
    for (const kind of ["dnt", "term"] as const) {
      expect(switches("Worker", { warnOnly: false }, kind).warnOnly).not.toHaveProperty("follows");
      expect(switches("Worker", { warnOnly: true }, kind).warnOnly).toMatchObject({ on: true });
      expect(switches("Worker", { warnOnly: true }, kind).warnOnly).not.toHaveProperty("follows");
      expect(switches("Worker", { inflections: true, warnOnly: false }, kind).warnOnly?.hint).toMatch(/only warns/);
      expect(switches("Worker", { inflections: true }, kind).warnOnly).not.toHaveProperty("hint");
      expect(switches("Worker", { inflections: true, warnOnly: true }, kind).warnOnly).not.toHaveProperty("hint");
      expect(switches("Worker", {}, kind).warnOnly).not.toHaveProperty("hint");
    }
  });

  it("trims the term, and leaves no example for a term without letters", () => {
    expect(switches("  Worker ", {}).ignoreCase?.example).toBe("“worker” doesn't count as “Worker”.");
    expect(switches("123", {}).ignoreCase?.example).toBe("There's no example for this term.");
    expect(switches("123", {}).inflections?.example).toBe("There's no example for this term.");
  });
});

describe("matchingSwitches with inflection rules", () => {
  const portuguese = { sourceLocale: "pt-BR", inflectionRules: { pt: { suffixes: [["", "s"]] as [string, string][] } } };
  const inflections = (term: string, rules: typeof ENGLISH) =>
    matchingSwitches(term, { inflections: true }, "dnt", rules).find((s) => s.flag === "inflections");

  it("shows the source language's rules, as drafted, and names the language", () => {
    expect(inflections("casa", portuguese)).toMatchObject({
      example: "“casas” counts as “casa”.",
      hint: "Uses the Portuguese inflection rules, which you can change under Inflection rules.",
    });
    expect(inflections("Worker", ENGLISH)?.hint).toBe("Uses the English inflection rules, which you can change under Inflection rules.");
  });

  it("says when the source language has no rules yet", () => {
    expect(inflections("Haus", { sourceLocale: "de-DE", inflectionRules: {} })).toMatchObject({
      example: "There's no example for this term.",
      hint: "There are no German inflection rules yet; add them under Inflection rules.",
    });
  });
});
