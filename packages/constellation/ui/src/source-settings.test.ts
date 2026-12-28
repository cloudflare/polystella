import { describe, expect, it } from "vitest";
import type { ContentSource } from "../../src/index.js";
import { BLOG_DE, at, project, term, workspace } from "../../tests/fixtures.js";
import { otherLanguageNote, sourceForm, sourceFromForm, sourceLocaleEffects } from "./source-settings";

const GUIDES: ContentSource = { id: "guides", name: "Guides" };
const save = (source: ContentSource, change: Partial<ReturnType<typeof sourceForm>> = {}) =>
  sourceFromForm(source.id, { ...sourceForm(source), ...change });

describe("a content source's form", () => {
  it("gives back the saved source untouched, so an untouched row has nothing to save", () => {
    for (const source of [
      GUIDES,
      { ...GUIDES, locales: ["de-DE"], sourceLocale: "fr-FR", format: "json", fields: ["title", '["a.b"]'] },
      { ...GUIDES, format: "catalog", messageSyntax: "icu" },
    ] satisfies ContentSource[]) {
      expect(JSON.stringify(save(source))).toBe(JSON.stringify({ source }));
    }
  });

  it("cleans up what was typed, and reads empty text as not set", () => {
    expect(save(GUIDES, { name: " Guides ", sourceLocale: " fr-fr ", format: "yaml", fields: " title \n\n**\ntitle" })).toEqual({
      source: { ...GUIDES, sourceLocale: "fr-FR", format: "yaml", fields: ["title", "**"] },
    });
    expect(save({ ...GUIDES, sourceLocale: "fr-FR" }, { sourceLocale: "" })).toEqual({ source: GUIDES });
  });

  it("leaves out settings the format can't use", () => {
    const json: ContentSource = { ...GUIDES, format: "json", fields: ["title"] };
    expect(save(json, { format: "text", fields: "a..b" })).toEqual({ source: { ...GUIDES, format: "text" } });
    expect(save({ ...GUIDES, format: "catalog", messageSyntax: "icu" }, { format: undefined })).toEqual({ source: GUIDES });
  });

  it("keeps fields both formats allow, and asks to fix the ones only the old format did", () => {
    const json: ContentSource = { ...GUIDES, format: "json", fields: ["title", '["og.title"]'] };
    const markdown: ContentSource = { ...json, format: "markdown" };
    expect(save(json, { format: "markdown" })).toEqual({ source: markdown });
    expect(save(markdown, { format: "json" })).toEqual({ source: json });
    const nested = { ...json, fields: ["title", "seo.title"] };
    expect(save(nested, { format: "mdx" })).toEqual({
      errors: {
        fields:
          "Line 2: \"seo.title\" isn't a top-level front matter field, such as title. Nested fields and wildcards don't work in front matter",
      },
    });
    expect(save(nested, { format: "mdx", fields: "" })).toEqual({ source: { ...GUIDES, format: "mdx" } });
  });

  it("asks for wildcards when there are more than 50 fields", () => {
    const fields = Array.from({ length: 51 }, (_, i) => `k${i}`);
    expect(save(GUIDES, { format: "json", fields: fields.join("\n") })).toEqual({
      errors: { fields: "Use at most 50 fields. One with a wildcard, such as products.*.name, covers many texts." },
    });
    expect(save(GUIDES, { format: "json", fields: [...fields.slice(1), "k1"].join("\n") })).toHaveProperty("source");
  });

  it("names the line and PolyStella's reason for a field it can't read", () => {
    expect(save(GUIDES, { format: "json", fields: "title\na.**.b", sourceLocale: "french" })).toEqual({
      errors: {
        sourceLocale: "“french” isn't a locale tag like en-US.",
        fields: 'Line 2: malformed key path "a.**.b": "**" must be the last segment',
      },
    });
  });
});

describe("a new source locale", () => {
  const blog = project("blog", ["de-DE"], { sourceLocale: "en-GB", sources: [{ id: "default", name: "Help" }, GUIDES] });
  const own = term("own", at("blog", "de-DE", "guides"), "Shelf", "Regal");
  const ws = workspace({ projects: { blog }, terms: [term("project", BLOG_DE, "Basket", "Warenkorb"), own] });
  const french = { ...GUIDES, sourceLocale: "fr-FR" };
  const inFrench = { ...blog, sources: [{ id: "default", name: "Help" }, french] };

  it("says what turns off or on, and asks to check the source's own preferred translations", () => {
    expect(sourceLocaleEffects(ws, blog, french)).toEqual([
      "Inherited preferred translations turn off here: they're written for en-GB.",
      "Check the 1 preferred translation added in this source: text in fr-FR uses them from now on.",
    ]);
    expect(sourceLocaleEffects({ ...ws, terms: [] }, inFrench, GUIDES)).toEqual(["Inherited preferred translations apply here again."]);
    expect(sourceLocaleEffects({ ...ws, terms: [] }, inFrench, { ...GUIDES, sourceLocale: "pt-PT" })).toEqual([]);
    for (const next of [GUIDES, { ...GUIDES, sourceLocale: "en-US" }]) expect(sourceLocaleEffects(ws, blog, next)).toEqual([]);
  });

  it("is explained on the source's list, and nowhere else", () => {
    expect(otherLanguageNote(inFrench, "guides")).toMatch(/written in fr-FR, so inherited .* written for en-GB, are off here/);
    for (const source of ["default", "all"]) expect(otherLanguageNote(inFrench, source)).toBeNull();
    expect(otherLanguageNote(undefined, "guides")).toBeNull();
  });
});
