import { describe, expect, it } from "vitest";

import { parseGlossaryBundle } from "../src/index.js";

const parse = (raw: unknown) => parseGlossaryBundle(raw, "test");

describe("parseGlossaryBundle", () => {
  it("accepts a minimal bundle and an empty locales object", () => {
    expect(parse({ locales: {} })).toEqual({ locales: {} });
  });

  it("keeps site and release, validates each locale, and drops unknown root keys", () => {
    const result = parse({ site: "blog", release: 0, generatedAt: "x", locales: { "de-DE": { version: "3" } } });
    expect(result).toEqual({
      site: "blog",
      release: 0,
      locales: { "de-DE": expect.objectContaining({ version: "3", doNotTranslate: [] }) },
    });
    expect(Object.keys(result).sort()).toEqual(["locales", "release", "site"]);
  });

  it("keeps project and source, and still returns the legacy site of an older bundle", () => {
    expect(parse({ project: "bookshop", source: "web", release: 2, locales: {} })).toEqual({
      project: "bookshop",
      source: "web",
      release: 2,
      locales: {},
    });
    expect(parse({ site: "blog", locales: {} })).toEqual({ site: "blog", locales: {} });
    expect(parse({ project: "bookshop", site: "blog", locales: {} })).toEqual({ project: "bookshop", site: "blog", locales: {} });
  });

  it("passes style-rule conditions, entry flags and translation arrays through the per-locale parser", () => {
    const de = parse({
      site: "blog",
      release: 12,
      locales: {
        "de-DE": {
          version: "3",
          doNotTranslate: ["Workers", { term: "API", ignoreCase: true }],
          preferredTranslations: { "data center": "Rechenzentrum", zone: { translation: ["Zone", "Bereich"], inflections: true } },
          styleRules: [
            { category: "Numbers & currency", instruction: "Use a comma as the decimal separator.", when: { pattern: "\\d" } },
            { category: "Plan tier names", instruction: "Keep tier names in English.", when: { terms: ["Free", "Pro"] } },
          ],
        },
      },
    }).locales["de-DE"];
    expect(de?.doNotTranslate).toEqual([{ term: "API", ignoreCase: true }, "Workers"]);
    expect(de?.preferredTranslations.zone).toEqual({ translation: ["Zone", "Bereich"], inflections: true });
    expect(de?.styleRules.map((rule) => rule.when)).toEqual([{ pattern: "\\d" }, { terms: ["Free", "Pro"] }]);
  });

  it.each([null, [], "text", 1])("rejects a non-object root (%j)", (raw) => {
    expect(() => parse(raw)).toThrow(/<root>: Expected object/);
  });

  it.each([1.5, -1, "3", null, Number.NaN, Number.MAX_SAFE_INTEGER + 1])("rejects release %j", (release) => {
    expect(() => parse({ release, locales: {} })).toThrow(/release: Expected non-negative integer/);
  });

  it("rejects an empty or non-string site", () => {
    expect(() => parse({ site: "", locales: {} })).toThrow(/site: Expected non-empty string/);
    expect(() => parse({ site: 1, locales: {} })).toThrow(/site: Expected non-empty string/);
  });

  it.each(["project", "source"])("rejects an empty or non-string %s", (key) => {
    expect(() => parse({ [key]: "", locales: {} })).toThrow(new RegExp(`${key}: Expected non-empty string`));
    expect(() => parse({ [key]: 1, locales: {} })).toThrow(new RegExp(`${key}: Expected non-empty string`));
  });

  it.each([undefined, null, [], "x"])("rejects locales %j", (locales) => {
    expect(() => parse({ locales })).toThrow(/locales: Expected object/);
  });

  it("keeps inflection rules without touching any locale's glossary", () => {
    const inflectionRules = { en: { words: [["child", "children"]] }, pt: { suffixes: [["", "s"]] } };
    const locales = { "pt-BR": { version: "3", doNotTranslate: ["Workers"] } };
    const withRules = parse({ project: "bookshop", source: "web", release: 2, locales, inflectionRules });
    expect(withRules.inflectionRules).toEqual(inflectionRules);
    expect(withRules.locales).toEqual(parse({ project: "bookshop", source: "web", release: 2, locales }).locales);
    expect(parse({ locales: {} })).not.toHaveProperty("inflectionRules");
  });

  it.each([
    [[], /inflectionRules: must be an object/],
    [{ "pt-BR": { suffixes: [["", "s"]] } }, /inflectionRules: key "pt-BR" must be a lowercase language code/],
    [{ en: { suffixes: [["Y", "ies"]] } }, /inflectionRules: en\.suffixes\[0\] must be \[ending, replacement\]/],
    [{ en: { words: [["child"]] } }, /inflectionRules: en\.words\[0\] must list at least two/],
    [{ en: { plurals: [] } }, /inflectionRules: en\.plurals is not recognized/],
  ])("rejects invalid inflection rules %j with Core's own message", (inflectionRules, message) => {
    expect(() => parse({ locales: {}, inflectionRules })).toThrow(message);
  });

  it("names the locale when its glossary is invalid", () => {
    expect(() => parse({ locales: { "de-DE": { bogus: true } } })).toThrow(/locale "de-DE"[\s\S]*bogus: Unrecognized key/);
  });
});
