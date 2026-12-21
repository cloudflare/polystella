import { describe, expect, it } from "vitest";
import { BLOG_DE, term } from "../../tests/fixtures.js";
import { editedTerm } from "./terms";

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
