import { describe, expect, it } from "vitest";
import { INFLECTION_SCOPE } from "../../src/index.js";
import { inflection, project, workspace } from "../../tests/fixtures.js";
import {
  builtInRules,
  inflectionEntity,
  inflectionLanguages,
  parseSuffixes,
  parseWords,
  suffixText,
  wordsText,
  writtenIn,
} from "./inflections";

describe("inflection rule lists", () => {
  it("round-trips suffix rules and whole-word rules through their text", () => {
    const suffixes: [string, string][] = [
      ["", "s"],
      ["y", "ies"],
    ];
    expect(suffixText(suffixes)).toBe("→ s\ny → ies");
    expect(parseSuffixes(suffixText(suffixes))).toEqual({ value: suffixes });
    expect(parseSuffixes(" z -> ces \n\n")).toEqual({ value: [["z", "ces"]] });
    const words = [
      ["child", "children"],
      ["ir", "vá"],
    ];
    expect(parseWords(wordsText(words))).toEqual(words);
    expect(parseWords(" child ,children,\n\n , \n")).toEqual([["child", "children"]]);
    expect(parseWords("child, children, child")).toEqual([["child", "children"]]);
  });

  it("names the line of a suffix rule without an arrow", () => {
    expect(parseSuffixes("→ s\nies")).toEqual({ error: expect.stringMatching(/^Line 2: /) });
    expect(parseSuffixes("→ s\nY → ies")).toEqual({ error: expect.stringMatching(/^Line 2: write the ending in lowercase/) });
    expect(parseSuffixes("\ny →")).toEqual({ error: expect.stringMatching(/^Line 2: give what replaces the ending/) });
  });

  it("builds the entity, deletes it when every list is the built-in one, and reports PolyStella's problem", () => {
    expect(inflectionEntity("pt", [["", "s"]], undefined)).toEqual({
      value: { language: "pt", scope: INFLECTION_SCOPE, suffixes: [["", "s"]] },
    });
    expect(inflectionEntity("en", [], undefined)).toEqual({ value: { language: "en", scope: INFLECTION_SCOPE, suffixes: [] } });
    expect(inflectionEntity("en", undefined, undefined)).toEqual({ value: null });
    expect(inflectionEntity("en", undefined, [["man", "men"], ["child"]])).toEqual({
      error: expect.stringMatching(/^Whole-word rules, rule 2: must list at least two/),
    });
    expect(
      inflectionEntity("en", undefined, [
        ["child", "children"],
        ["child", "kids"],
      ]),
    ).toEqual({
      error: "“child” is in more than one whole-word rule; put all its forms on one line.",
    });
    // The server's size limits, so a save it would refuse keeps what was typed.
    const nine = Array.from({ length: 9 }, (_, i) => `w${"x".repeat(i)}`);
    expect(inflectionEntity("en", undefined, [nine])).toEqual({
      error: expect.stringMatching(/^Whole-word rules, rule 1: must be a list of at most 8/),
    });
    const many = Array.from({ length: 61 }, (_, i): [string, string] => [`e${"x".repeat(i)}`.slice(0, 30), "s"]);
    expect(inflectionEntity("en", many, undefined)).toEqual({
      error: expect.stringMatching(/^Suffix rules: must be a list of at most 60/),
    });
    expect(inflectionEntity("en", undefined, parseWords("child, child"))).toEqual({
      error: expect.stringMatching(/^Whole-word rules, rule 1: must list at least two/),
    });
  });

  it("offers every language projects use as a locale or source locale, plus ones that have rules", () => {
    const ws = workspace({
      projects: {
        blog: project("blog", ["de-DE", "pt-BR"], { sourceLocale: "en-US" }),
        old: project("old", ["pt-PT"], { sourceLocale: undefined }),
      },
      inflections: [inflection("pl", { words: [["nowy", "nowa"]] })],
    });
    expect(inflectionLanguages(ws)).toEqual(["de", "en", "pl", "pt"]);
  });

  it("counts a content source's own source locale, naming only the sources written in the language", () => {
    const sources = [
      { id: "default", name: "Help" },
      { id: "guides", name: "Guides", sourceLocale: "fr-FR" },
    ];
    const ws = workspace({
      projects: { blog: project("blog", ["de-DE"], { sources }), www: project("www", ["de-DE"]) },
    });
    expect(inflectionLanguages(ws)).toEqual(["de", "en", "fr"]);
    expect(["en", "fr", "de"].map((language) => writtenIn(ws, language))).toEqual([["blog · Help", "www"], ["blog · Guides"], []]);
  });

  it("knows PolyStella's built-in lists, as copies", () => {
    expect(builtInRules("en").suffixes).toContainEqual(["y", "ies"]);
    expect(builtInRules("en").words).toBeUndefined();
    expect(builtInRules("pt")).toEqual({});
  });
});
