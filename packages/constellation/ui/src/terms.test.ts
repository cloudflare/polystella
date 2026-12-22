import { describe, expect, it } from "vitest";
import { BLOG_DE, SHARED_DE, term } from "../../tests/fixtures.js";
import { clashingTerm, editedTerm } from "./terms";

const fresh = { id: "new", scope: BLOG_DE, source: "zone" };

describe("editedTerm", () => {
  it("builds a new term with the translations and flags", () => {
    expect(editedTerm(undefined, fresh, ["Zone", "Gebiet"], { ignoreCase: true })).toEqual({
      ...fresh,
      translation: "Zone",
      otherTranslations: ["Gebiet"],
      ignoreCase: true,
    });
    expect(editedTerm(undefined, fresh, ["Zone"], {})).not.toHaveProperty("otherTranslations", ["Zone"]);
  });

  it("keeps a warning when only the flags change, and drops it when the translation does", () => {
    const warned = term("t", BLOG_DE, "zone", "Zone", { warning: "Check this", otherTranslations: ["Gebiet"] });
    expect(editedTerm(warned, fresh, ["Zone", "Gebiet"], { inflections: true })).toMatchObject({
      id: "t",
      warning: "Check this",
      inflections: true,
    });
    expect(editedTerm(warned, fresh, ["Zonen", "Gebiet"], {})).not.toHaveProperty("warning");
    expect(editedTerm(warned, fresh, ["Zone"], {})).not.toHaveProperty("warning");
    expect(editedTerm(warned, fresh, ["Gebiet", "Zone"], {})).not.toHaveProperty("warning");
  });

  it("replaces the flags it is given, so a switch turned off or reset is stored as unset", () => {
    const flagged = term("t", BLOG_DE, "zone", "Zone", { ignoreCase: true, warnOnly: true });
    const saved = editedTerm(flagged, fresh, ["Zone"], { inflections: true });
    expect(saved.ignoreCase).toBeUndefined();
    expect(saved.warnOnly).toBeUndefined();
    expect(saved.inflections).toBe(true);
  });
});

describe("clashingTerm", () => {
  const upper = term("u", BLOG_DE, "API", "API");
  const lower = term("l", BLOG_DE, "api", "Schnittstelle");
  const inherited = term("i", SHARED_DE, "api", "Schnittstelle");

  it("lets two exact-case entries differ only in case, until one starts ignoring case", () => {
    expect(clashingTerm([upper, lower], BLOG_DE, lower, true, false)).toBeUndefined();
    expect(clashingTerm([upper, lower], BLOG_DE, lower, true, true)).toBe(upper);
    expect(clashingTerm([upper, lower], BLOG_DE, upper, true, true)).toBe(lower);
  });

  it("counts an entry that already ignores case, and never the entry being edited or another layer's", () => {
    const loose = term("x", BLOG_DE, "API", "API", { ignoreCase: true });
    expect(clashingTerm([loose, lower], BLOG_DE, lower, true, false)).toBe(loose);
    expect(clashingTerm([upper], BLOG_DE, upper, true, true)).toBeUndefined();
    expect(clashingTerm([inherited], BLOG_DE, upper, true, true)).toBeUndefined();
  });

  it("stops an override from landing on this layer's own entry", () => {
    expect(clashingTerm([upper, inherited], BLOG_DE, inherited, false, false)).toBeUndefined();
    expect(clashingTerm([upper, inherited], BLOG_DE, inherited, false, true)).toBe(upper);
  });
});
