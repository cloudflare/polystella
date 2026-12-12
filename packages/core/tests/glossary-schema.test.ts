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

  it.each([undefined, null, [], "x"])("rejects locales %j", (locales) => {
    expect(() => parse({ locales })).toThrow(/locales: Expected object/);
  });

  it("names the locale when its glossary is invalid", () => {
    expect(() => parse({ locales: { "de-DE": { bogus: true } } })).toThrow(/locale "de-DE"[\s\S]*bogus: Unrecognized key/);
  });
});
