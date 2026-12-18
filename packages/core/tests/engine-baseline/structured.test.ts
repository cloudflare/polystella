import { describe, expect, expectTypeOf, it } from "vitest";

import { jsonAdapter } from "../../src/adapters/index.js";
import { flattenCatalog } from "../../src/catalog/index.js";
import {
  translateCatalogEntries,
  translateUiStringsForLocale,
  validateMessageTranslation,
  type CatalogTranslationEntry,
  type TokenValidationIssue,
} from "../../src/catalog/translate.js";
import { EMPTY_GLOSSARY, translateSegments } from "../../src/index.js";
import {
  CONTEXTUAL_MESSAGE_CATALOG,
  DUPLICATE_LABEL_CATALOG,
  DUPLICATE_LABEL_HINTS,
  DUPLICATE_LABEL_TRANSLATIONS,
} from "../fixtures/engine/catalog.js";
import { markerReply, prefixReply, promptSegments, scriptedTranslator } from "../fixtures/engine/fakes.js";
import {
  BOOKSHOP_DOCUMENT,
  BOOKSHOP_DOCUMENT_FIELDS,
  BOOKSHOP_DOCUMENT_PATH,
  BOOKSHOP_DOCUMENT_SOURCE,
  ROOT_ARRAY_SOURCE,
  ROOT_STRING_SOURCE,
} from "../fixtures/engine/json.js";
import { PLACEHOLDER_CASES } from "../fixtures/engine/placeholders.js";

// Characterization: pins today's JSON, catalog and placeholder behaviour, limitations included.
// A later change should flip an expectation here on purpose.

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };

function extract(source: string, keys: string[]) {
  const parsed = jsonAdapter.parse(source);
  const segments = jsonAdapter.extractSegments(parsed, source, {
    sourcePath: BOOKSHOP_DOCUMENT_PATH,
    translatableKeys: { "data/**": keys },
  });
  return { parsed, segments };
}

describe("nested JSON through the JSON adapter", () => {
  it("selects strings at the listed paths, expanding arrays and skipping non-strings and empty strings", () => {
    expect(extract(BOOKSHOP_DOCUMENT_SOURCE, BOOKSHOP_DOCUMENT_FIELDS).segments).toEqual([
      { id: "title", text: "Spring catalogue" },
      { id: "sections[0].heading", text: "Poetry" },
      { id: "sections[1].heading", text: "Maps" },
      { id: "sections[0].blurb", text: "Short verses for long evenings." },
      { id: "tags[0]", text: "new" },
      { id: "tags[1]", text: "signed" },
      // "shipping.note" reads the nested path; the literal dotted key needs quoting: ["shipping.note"].
      { id: "shipping.note", text: "Free delivery over 30 euros." },
      { id: "preview.text", text: "Open" },
    ]);
  });

  it("translates the selection by key path and rebuilds the document, re-indented, with every other value kept", async () => {
    const { parsed, segments } = extract(BOOKSHOP_DOCUMENT_SOURCE, BOOKSHOP_DOCUMENT_FIELDS);
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const { translations } = await translateSegments({ ...base, translator, segments });

    expect(promptSegments(translator.calls[0]?.userPrompt ?? "")).toEqual(segments);
    const expected = {
      ...BOOKSHOP_DOCUMENT,
      title: "PT:Spring catalogue",
      sections: [
        { heading: "PT:Poetry", blurb: "PT:Short verses for long evenings." },
        { heading: "PT:Maps", blurb: "" },
      ],
      tags: ["PT:new", "PT:signed", 2026],
      shipping: { note: "PT:Free delivery over 30 euros." },
      preview: { ...BOOKSHOP_DOCUMENT.preview, text: "PT:Open" },
    };
    expect(jsonAdapter.applyTranslations(parsed, BOOKSHOP_DOCUMENT_SOURCE, translations)).toBe(JSON.stringify(expected, null, 2));
  });

  it("keeps the source text of a selected value that got no translation", () => {
    const { parsed } = extract(BOOKSHOP_DOCUMENT_SOURCE, BOOKSHOP_DOCUMENT_FIELDS);
    const output = JSON.parse(jsonAdapter.applyTranslations(parsed, BOOKSHOP_DOCUMENT_SOURCE, new Map([["title", "Catálogo"]])));
    expect(output).toEqual({ ...BOOKSHOP_DOCUMENT, title: "Catálogo" });
  });

  it("expands `*` to every top-level string, slugs included, and reads a literal dotted key as the nested path", () => {
    expect(extract(BOOKSHOP_DOCUMENT_SOURCE, ["*"]).segments).toEqual([
      { id: "title", text: "Spring catalogue" },
      { id: "slug", text: "spring-catalogue" },
      { id: "shipping.note", text: "Free delivery over 30 euros." },
    ]);
  });

  it("selects every string at every depth with `**`, and a literal dotted key by quoting it", () => {
    expect(extract(BOOKSHOP_DOCUMENT_SOURCE, ["**"]).segments).toEqual([
      { id: "title", text: "Spring catalogue" },
      { id: "slug", text: "spring-catalogue" },
      { id: "sections[0].heading", text: "Poetry" },
      { id: "sections[0].blurb", text: "Short verses for long evenings." },
      { id: "sections[1].heading", text: "Maps" },
      { id: "tags[0]", text: "new" },
      { id: "tags[1]", text: "signed" },
      { id: '["shipping.note"]', text: "Ships in two days." },
      { id: "shipping.note", text: "Free delivery over 30 euros." },
      { id: "preview.text", text: "Open" },
      { id: "preview._context", text: "Button that opens a sample chapter, not a shop status." },
    ]);
    expect(extract(BOOKSHOP_DOCUMENT_SOURCE, ['["shipping.note"]']).segments).toEqual([
      { id: '["shipping.note"]', text: "Ships in two days." },
    ]);
  });

  it("treats a text-and-_context object as ordinary data, so a wildcard selects the hint as text", () => {
    expect(extract(BOOKSHOP_DOCUMENT_SOURCE, ["preview.*"]).segments).toEqual([
      { id: "preview.text", text: "Open" },
      { id: "preview._context", text: "Button that opens a sample chapter, not a shop status." },
    ]);
  });

  it("round-trips a root array, keeping its non-string items", () => {
    const { parsed, segments } = extract(ROOT_ARRAY_SOURCE, ["[*]"]);
    expect(segments).toEqual([
      { id: "[0]", text: "Open" },
      { id: "[1]", text: "Closed" },
    ]);
    const translations = new Map(segments.map(({ id, text }) => [id, `PT:${text}`]));
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, ROOT_ARRAY_SOURCE, translations))).toEqual(["PT:Open", "PT:Closed", 3, null]);
  });

  it("selects a root string with `**`, under the root path `.`, but not with `*`", () => {
    expect(extract(ROOT_STRING_SOURCE, ["*"]).segments).toEqual([]);
    expect(() => extract(ROOT_STRING_SOURCE, [""])).toThrow("[polystella] empty key path is invalid");
    const { parsed, segments } = extract(ROOT_STRING_SOURCE, ["**"]);
    expect(segments).toEqual([{ id: ".", text: "Welcome to the bookshop" }]);
    expect(jsonAdapter.applyTranslations(parsed, ROOT_STRING_SOURCE, new Map([[".", "Bem-vindo à livraria"]]))).toBe(
      '"Bem-vindo à livraria"',
    );
  });
});

describe("catalog messages", () => {
  const duplicateLabels = flattenCatalog(DUPLICATE_LABEL_CATALOG);
  const duplicateLabelReply = markerReply([
    ["catalog:0", "Abrir"],
    ["catalog:1", "Aberto"],
    ["catalog:2", "Cesto"],
  ]);

  it("sends duplicate labels as separate messages under ids that hide their keys", async () => {
    expect(duplicateLabels).toEqual({ "book.actions.open": "Open", "shop.status.open": "Open", "basket.title": "Basket" });
    const translator = scriptedTranslator([duplicateLabelReply]);
    const result = await translateUiStringsForLocale({ ...base, translator, sourceDict: duplicateLabels, localeDict: {} });

    expect(result).toEqual({
      dict: DUPLICATE_LABEL_TRANSLATIONS,
      filled: Object.keys(DUPLICATE_LABEL_TRANSLATIONS).sort(),
      tokenFailures: [],
      batchCount: 1,
    });
    const [call] = translator.calls;
    expect(promptSegments(call?.userPrompt ?? "")).toEqual([
      { id: "catalog:0", text: "Open" },
      { id: "catalog:1", text: "Open" },
      { id: "catalog:2", text: "Basket" },
    ]);
    expect(`${call?.systemPrompt}${call?.userPrompt}`).not.toMatch(/book\.actions|shop\.status/);
    // The placeholder rule is sent even though no message has a placeholder.
    expect(call?.systemPrompt).toContain("- [placeholders] Preserve every `{{token}}` placeholder verbatim");
  });

  it("takes per-message hints by catalog key and sends each under the id that hides its key", async () => {
    // Hints ride in the options, keyed like the catalog, not on the entries.
    expectTypeOf<keyof CatalogTranslationEntry>().toEqualTypeOf<"key" | "source">();
    const entries: CatalogTranslationEntry[] = Object.entries(duplicateLabels).map(([key, source]) => ({ key, source }));
    const translator = scriptedTranslator([duplicateLabelReply]);
    const result = await translateCatalogEntries({ ...base, translator, entries, messageContext: DUPLICATE_LABEL_HINTS });

    expect(result.translations).toEqual(new Map(Object.entries(DUPLICATE_LABEL_TRANSLATIONS)));
    const [call] = translator.calls;
    expect(call?.systemPrompt).toContain(
      '{\n  "catalog:0": "Button that opens a sample chapter.",\n  "catalog:1": "Status: the shop is open right now."\n}',
    );
    expect(`${call?.systemPrompt}${call?.userPrompt}`).not.toMatch(/book\.actions|shop\.status/);
  });

  it("flattens a text-and-_context object into two messages and translates the hint too", async () => {
    const flat = flattenCatalog(CONTEXTUAL_MESSAGE_CATALOG);
    expect(flat).toEqual({ "book.open.text": "Open", "book.open._context": "Button that opens a sample chapter." });
    const translator = scriptedTranslator([prefixReply("PT:")]);
    const result = await translateUiStringsForLocale({ ...base, translator, sourceDict: flat, localeDict: {} });
    expect(result.dict).toEqual({ "book.open.text": "PT:Open", "book.open._context": "PT:Button that opens a sample chapter." });
  });
});

describe("placeholder validation", () => {
  const expected: Record<keyof typeof PLACEHOLDER_CASES, Omit<TokenValidationIssue, "key"> | null> = {
    kept: null,
    reordered: null,
    renamed: { missing: ["name"], spurious: ["nome"] },
    lost: { missing: ["name"], spurious: [] },
    extra: { missing: [], spurious: ["count"] },
    repeatedOnce: { missing: [], spurious: [], problems: ["{{title}} appears 2 times in the source but 1 time in the translation"] },
    repeatedExtra: { missing: [], spurious: [], problems: ["{{title}} appears 1 time in the source but 2 times in the translation"] },
    lostIcu: { missing: ["name"], spurious: [], messageSyntax: "icu" },
    pluralMissingCategories: { missing: [], spurious: [], problems: ["{{count}} plural is missing few, many for pl"] },
    pluralUnusedCategory: { missing: [], spurious: [], problems: ["{{count}} plural branch one is never used in ja (use other)"] },
    pluralLostExact: { missing: [], spurious: [], problems: ["{{count}} plural lost exact branch =0"] },
    selectChangedKeys: { missing: [], spurious: [], problems: ["{{format}} select branches must match the source (other, paper)"] },
    percentLost: { missing: [], spurious: [], problems: ["missing %{name}"] },
    percentRenamed: { missing: [], spurious: [], problems: ["missing %{name}", "%{nome} is not in the source"] },
    percentExtra: { missing: [], spurious: [], problems: ["%{count} is not in the source"] },
    percentReordered: null,
    componentLost: { missing: [], spurious: [], problems: ["missing <0>…</0>"] },
    componentMisnested: { missing: [], spurious: [], problems: ["</0> closes before </1>; close the inner tag first"] },
    componentRenumbered: { missing: [], spurious: [], problems: ["missing <0>…</0>", "<1>…</1> is not in the source"] },
    componentUnclosed: { missing: [], spurious: [], problems: ["missing </0>"] },
    componentSelfClosingLost: { missing: [], spurious: [], problems: ["missing <1/>"] },
    componentsReordered: null,
    pluralExtraCategories: null,
    prose: null,
  };

  it.each(Object.entries(PLACEHOLDER_CASES))("%s", (name, { source, translation, targetLocale, syntax }) => {
    const issue = expected[name as keyof typeof PLACEHOLDER_CASES];
    expect(validateMessageTranslation(name, source, translation, targetLocale, syntax)).toEqual(
      issue === null ? null : { key: name, ...issue },
    );
  });

  it("retries only the failed message, with what was wrong, and keeps the accepted one", async () => {
    const { renamed } = PLACEHOLDER_CASES;
    const entries = [
      { key: "greeting", source: renamed.source },
      { key: "basket", source: "Your basket" },
    ];
    const firstReply = markerReply([
      ["catalog:0", renamed.translation],
      ["catalog:1", "O seu cesto"],
    ]);
    const translator = scriptedTranslator([firstReply, markerReply([["catalog:0", PLACEHOLDER_CASES.kept.translation]])]);
    const result = await translateCatalogEntries({ ...base, translator, entries, maxRetries: 1 });

    expect(result).toEqual({
      translations: new Map([
        ["basket", "O seu cesto"],
        ["greeting", PLACEHOLDER_CASES.kept.translation],
      ]),
      tokenFailures: [],
      batchCount: 1,
    });
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["catalog:0"]);
    expect(translator.calls[1]?.systemPrompt).toContain("missing {{name}}");

    const once = await translateCatalogEntries({ ...base, translator: scriptedTranslator([firstReply]), entries });
    expect(once).toEqual({
      translations: new Map([["basket", "O seu cesto"]]),
      tokenFailures: [{ key: "greeting", missing: ["name"], spurious: ["nome"] }],
      batchCount: 1,
    });
  });

  it("drops plural branches the target language never uses before validating", async () => {
    const { source, translation, targetLocale } = PLACEHOLDER_CASES.pluralUnusedCategory;
    const translator = scriptedTranslator([markerReply([["catalog:0", translation]])]);
    const result = await translateCatalogEntries({ ...base, targetLocale, translator, entries: [{ key: "books", source }] });
    expect(result.translations.get("books")).toBe("{{count, plural, other {#冊}}}");
  });
});
