import { describe, expect, it } from "vitest";

import { expandPath, jsonAdapter, parsePath, readAtPath, type PathSegment } from "../src/adapters/index.js";
import { compileIgnoreKeys, flattenCatalog, formatNestedLocaleFile } from "../src/catalog/index.js";
import { translateCatalogEntries } from "../src/catalog/translate.js";
import { EMPTY_GLOSSARY, InlineMarkupError, translateSegments, type Segment, type Translator } from "../src/index.js";
import { markerReply, prefixReply, promptSegments, scriptedTranslator, type RecordedCall } from "./fixtures/engine/fakes.js";
import { BOOKSHOP_DOCUMENT, BOOKSHOP_DOCUMENT_SOURCE } from "./fixtures/engine/json.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const SOURCE_PATH = "data/record.json";

/** A product record: nested arrays, mixed primitives, a URL and an id that must stay as they are. */
const PRODUCT = {
  id: "sku-1042",
  title: "Reading lamp",
  price: 24.5,
  inStock: true,
  discontinued: null,
  link: "https://shop.example/lamps/sku-1042?ref=feed&lang=en",
  variants: [
    { label: "Brass", sizes: ["Small", "Large"], weight: 1.2 },
    { label: "Steel", sizes: [], weight: 1.1 },
  ],
  notes: [
    ["Warm light", 2700],
    [false, "Cool light"],
  ],
};
const PRODUCT_SOURCE = JSON.stringify(PRODUCT);

/** Valid both as a catalog and as JSON data, to compare the two paths on one object. */
const BASKET_MESSAGES = {
  $schema: "https://example.com/messages.schema.json",
  basket: { title: "Your basket", greeting: "Hello <b>{{name}}</b>" },
};

function select(source: string, fields: string[]): { parsed: unknown; segments: Segment[] } {
  const parsed = jsonAdapter.parse(source);
  const segments = jsonAdapter.extractSegments(parsed, source, { sourcePath: SOURCE_PATH, translatableKeys: { [SOURCE_PATH]: fields } });
  return { parsed, segments };
}

/** Core's JSON path: select fields, translate them, rebuild the document from the original values. */
async function translateJson(
  source: string,
  translatableKeys: Record<string, string[]>,
  translator: Translator,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = jsonAdapter.parse(source);
  const segments = jsonAdapter.extractSegments(parsed, source, { sourcePath: SOURCE_PATH, translatableKeys });
  const { translations } = await translateSegments({ ...base, translator, segments, inputTokenBudget: 1, ...(signal ? { signal } : {}) });
  return jsonAdapter.applyTranslations(parsed, source, translations);
}

/** A translator that answers every call with `reply`. */
function answering(reply: (call: RecordedCall) => string): ReturnType<typeof scriptedTranslator> {
  return scriptedTranslator(Array.from({ length: 10 }, () => reply));
}

/** Answers every segment with `PT:` + its text, except that segments matching `breaks` get `broken`. */
function replyBreaking(breaks: (text: string) => boolean, broken: string): (call: RecordedCall) => string {
  return ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, breaks(text) ? broken : `PT:${text}`]));
}

describe("selecting JSON fields", () => {
  it("`**` selects every string at every depth, through objects and nested arrays, and nothing else", async () => {
    expect(select(PRODUCT_SOURCE, ["**"]).segments.map(({ id }) => id)).toEqual([
      "id",
      "title",
      "link",
      "variants[0].label",
      "variants[0].sizes[0]",
      "variants[0].sizes[1]",
      "variants[1].label",
      "notes[0][0]",
      "notes[1][1]",
    ]);
    expect(select(PRODUCT_SOURCE, ["variants.**"]).segments.map(({ id }) => id)).toEqual([
      "variants[0].label",
      "variants[0].sizes[0]",
      "variants[0].sizes[1]",
      "variants[1].label",
    ]);

    const output = await translateJson(PRODUCT_SOURCE, { [SOURCE_PATH]: ["variants[*].**"] }, answering(prefixReply("PT:")));
    expect(JSON.parse(output)).toEqual({
      ...PRODUCT,
      variants: [
        { label: "PT:Brass", sizes: ["PT:Small", "PT:Large"], weight: 1.2 },
        { label: "PT:Steel", sizes: [], weight: 1.1 },
      ],
    });
  });

  it("keeps `*` and `[*]` to one level, with the concrete paths they had before", () => {
    expect(expandPath("*", BOOKSHOP_DOCUMENT)).toEqual([
      "title",
      "slug",
      "pages",
      "featured",
      "discontinued",
      "sections",
      "tags",
      // The literal dotted key still comes out unquoted, so it reads the nested path, as before.
      "shipping.note",
      "shipping",
      "preview",
    ]);
    expect(expandPath("sections[*].heading", BOOKSHOP_DOCUMENT)).toEqual(["sections[0].heading", "sections[1].heading"]);
    expect(expandPath("tags[*]", BOOKSHOP_DOCUMENT)).toEqual(["tags[0]", "tags[1]", "tags[2]"]);
    // A null parent still yields its would-be path, which then reads nothing.
    expect(expandPath("*.note", BOOKSHOP_DOCUMENT)).toEqual(["discontinued.note", "shipping.note"]);
    expect(parsePath("sections[*].*")).toEqual({ segments: ["sections", "*", "*"], hasWildcard: true });
  });

  it("accepts `**` only as the last segment", () => {
    expect(parsePath("sections.**")).toEqual({ segments: ["sections", "**"], hasWildcard: true });
    expect(() => parsePath("**.heading")).toThrow('"**" must be the last segment');
    expect(() => parsePath("sections[**]")).toThrow('"[**]" must be a non-negative integer or "*", or a quoted key');
  });

  it("reads a quoted dotted key as that one key, and the same key unquoted as a nested path", async () => {
    const quoted = await translateJson(BOOKSHOP_DOCUMENT_SOURCE, { [SOURCE_PATH]: ['["shipping.note"]'] }, answering(prefixReply("PT:")));
    expect(JSON.parse(quoted)).toEqual({ ...BOOKSHOP_DOCUMENT, "shipping.note": "PT:Ships in two days." });

    const nested = await translateJson(BOOKSHOP_DOCUMENT_SOURCE, { [SOURCE_PATH]: ["shipping.note"] }, answering(prefixReply("PT:")));
    expect(JSON.parse(nested)).toEqual({ ...BOOKSHOP_DOCUMENT, shipping: { note: "PT:Free delivery over 30 euros." } });

    // A quoted rule comes back in the same quoted form `**` uses, so ids match and never carry `@`.
    const jsonLd = JSON.stringify({ "@type": "Product", title: "Lamp" });
    expect(select(jsonLd, ['["@type"]', '["title"]', "title"]).segments).toEqual([
      { id: '["\\u0040type"]', text: "Product" },
      { id: "title", text: "Lamp" },
    ]);

    expect(parsePath('["a.b"].c["*"][0]')).toEqual({ segments: ["a.b", "c", "*", 0], hasWildcard: false });
    expect(() => parsePath('["a.b"')).toThrow("unclosed quoted key");
    expect(() => parsePath('["\\x"]')).toThrow("is not a valid JSON string");
    expect(() => parsePath('["__proto__"]')).toThrow(/reserved/);
  });

  it("gives every `**` field a path that reads back its own value, whatever its key", () => {
    const record = {
      "a.b": "dotted",
      "*": "star",
      "**": "stars",
      "@type": "Product",
      " padded ": "spaces",
      "": "empty key",
      "line\nbreak": "newline",
      'say "hi"': "quotes",
      "x[0]": "brackets",
      list: [{ "k.v": "inside" }],
    };
    const source = JSON.stringify(record);
    const { parsed, segments } = select(source, ["**"]);

    expect(segments.map(({ text }) => text)).toEqual(Object.values(record).slice(0, -1).concat("inside"));
    for (const { id, text } of segments) {
      expect(readAtPath(parsed, parsePath(id).segments as PathSegment[])).toBe(text);
      // A segment id carrying `@` or a line break would break its marker line.
      expect(id).not.toMatch(/[@\n]/);
    }
    const translations = new Map(segments.map(({ id, text }) => [id, `PT:${text}`]));
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, source, translations))).toEqual(
      Object.fromEntries(
        Object.entries(record).map(([key, value]) => [key, typeof value === "string" ? `PT:${value}` : [{ "k.v": "PT:inside" }]]),
      ),
    );
  });

  it("translates fields whose keys hold line separators, control characters or marker text, end to end", async () => {
    const record: Record<string, string> = {
      "line\u2028sep": "one",
      "para\u2029sep": "two",
      "c1\u0085x": "three",
      "del\u007fx": "four",
      "tab\tkey": "five",
      "nl\nkey": "six",
      "at@@sign": "seven",
      "[0]": "eight",
      "": "nine",
      日本語: "ten",
    };
    const source = JSON.stringify(record);
    const translator = answering(prefixReply("PT:"));
    const output = await translateJson(source, { [SOURCE_PATH]: ["**"] }, translator);
    expect(JSON.parse(output)).toEqual(Object.fromEntries(Object.entries(record).map(([key, value]) => [key, `PT:${value}`])));
  });

  it("does not translate one field twice when `**` and an explicit rule name it", () => {
    const { segments } = select(JSON.stringify({ title: "T", list: ["a"] }), ['["title"]', "list[0]", "**"]);
    expect(segments.map(({ id }) => id)).toEqual(["title", "list[0]"]);
  });

  it("selects a field once when `*` and `**` spell it differently, keeping the first rule's spelling", () => {
    const source = JSON.stringify({ "*": "star", " padded ": "spaces", nested: { "*": "deep" } });
    expect(select(source, ["*", "**"]).segments.map(({ id }) => id)).toEqual(["*", " padded ", 'nested["*"]']);
    expect(select(source, ["**", "*"]).segments.map(({ id }) => id)).toEqual(['["*"]', '[" padded "]', 'nested["*"]']);
  });

  it("leaves fields under reserved key names untranslated under `**`, instead of failing the document", () => {
    const record = JSON.parse(
      '{"brand":{"constructor":"Acme","name":"Lamp"},"prototype":"Early model","__proto__":{"note":"x"}}',
    ) as unknown;
    expect(select(JSON.stringify(record), ["**"]).segments).toEqual([{ id: "brand.name", text: "Lamp" }]);
    // A one-level wildcard before `**` reaches the reserved key first.
    const nested = JSON.stringify({ constructor: { note: "x" }, shop: { note: "Open" } });
    expect(select(nested, ["*.**"]).segments).toEqual([{ id: "shop.note", text: "Open" }]);
  });

  it("round-trips a root string and a root array", async () => {
    const rootString = await translateJson(JSON.stringify("Welcome"), { [SOURCE_PATH]: ["**"] }, answering(prefixReply("PT:")));
    expect(rootString).toBe('"PT:Welcome"');

    const rootArray = ["Open", ["Closed", 3], { label: "Shelf", count: 2 }, null, true];
    const translator = answering(prefixReply("PT:"));
    const output = await translateJson(JSON.stringify(rootArray), { [SOURCE_PATH]: ["**"] }, translator);
    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt)[0]?.id)).toEqual(["[0]", "[1][0]", "[2].label"]);
    expect(JSON.parse(output)).toEqual(["PT:Open", ["PT:Closed", 3], { label: "PT:Shelf", count: 2 }, null, true]);
  });

  it("leaves numbers, booleans and null untouched, even when a rule names them", async () => {
    const translator = answering(prefixReply("PT:"));
    const output = await translateJson(
      PRODUCT_SOURCE,
      { [SOURCE_PATH]: ["title", "price", "inStock", "discontinued", "notes[*][*]"] },
      translator,
    );
    expect(translator.calls.flatMap(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([
      "title",
      "notes[0][0]",
      "notes[1][1]",
    ]);
    expect(JSON.parse(output)).toEqual({
      ...PRODUCT,
      title: "PT:Reading lamp",
      notes: [
        ["PT:Warm light", 2700],
        [false, "PT:Cool light"],
      ],
    });
  });

  it("keeps URLs and every unselected field byte for byte", async () => {
    const output = await translateJson(PRODUCT_SOURCE, { [SOURCE_PATH]: ["title"] }, answering(prefixReply("PT:")));
    expect(output).toBe(JSON.stringify({ ...PRODUCT, title: "PT:Reading lamp" }, null, 2));
    expect(output).toContain('"link": "https://shop.example/lamps/sku-1042?ref=feed&lang=en"');
  });

  it("treats `text` and `_context` as ordinary fields: translated when selected, untouched when not, never a hint", async () => {
    const both = answering(prefixReply("PT:"));
    const everything = JSON.parse(await translateJson(BOOKSHOP_DOCUMENT_SOURCE, { [SOURCE_PATH]: ["preview.**"] }, both));
    expect(everything.preview).toEqual({ text: "PT:Open", _context: "PT:Button that opens a sample chapter, not a shop status." });
    expect(both.calls.some(({ systemPrompt }) => systemPrompt.includes("SEGMENT CONTEXT"))).toBe(false);
    expect(select(BOOKSHOP_DOCUMENT_SOURCE, ["preview.**"]).segments.every((segment) => segment.context === undefined)).toBe(true);

    const textOnly = answering(prefixReply("PT:"));
    const output = JSON.parse(await translateJson(BOOKSHOP_DOCUMENT_SOURCE, { [SOURCE_PATH]: ["preview.text"] }, textOnly));
    expect(output.preview).toEqual({ ...BOOKSHOP_DOCUMENT.preview, text: "PT:Open" });
    expect(textOnly.calls.some(({ systemPrompt, userPrompt }) => `${systemPrompt}${userPrompt}`.includes("sample chapter"))).toBe(false);
  });
});

describe("a JSON document needs a field selection", () => {
  it.each([
    ["no rules", {}],
    ["no rule for this file", { "other/**": ["title"] }],
    ["an empty rule", { [SOURCE_PATH]: [] }],
  ])("rejects %s before any model call", async (_name, translatableKeys) => {
    const translator = answering(prefixReply("PT:"));
    await expect(translateJson(PRODUCT_SOURCE, translatableKeys, translator)).rejects.toThrow(
      '[polystella] no fields selected for JSON document "data/record.json": list the key paths to translate, or "**" for every string.',
    );
    expect(translator.calls).toHaveLength(0);
  });

  it("accepts a selection that matches nothing, and sends nothing", async () => {
    const translator = answering(prefixReply("PT:"));
    expect(JSON.parse(await translateJson(PRODUCT_SOURCE, { [SOURCE_PATH]: ["subtitle"] }, translator))).toEqual(PRODUCT);
    expect(translator.calls).toHaveLength(0);
  });

  it("never asks a catalog for one", async () => {
    const entries = Object.entries(flattenCatalog(BASKET_MESSAGES.basket)).map(([key, source]) => ({ key, source }));
    const result = await translateCatalogEntries({ ...base, translator: answering(prefixReply("PT:")), entries });
    expect([...result.translations.keys()]).toEqual(["title", "greeting"]);
  });
});

describe("partial failure", () => {
  // The model renames the placeholder and drops the bold tags, every time it sees the greeting.
  const reply = replyBreaking((text) => text.includes("{{name}}"), "Olá {{nome}}");

  it("leaves a failed catalog message out, but keeps a failed JSON field's source text, on the same object", async () => {
    const ignoreKey = compileIgnoreKeys(["\\$schema"]);
    const catalogTranslator = answering(reply);
    const entries = Object.entries(flattenCatalog(BASKET_MESSAGES, ignoreKey)).map(([key, source]) => ({ key, source }));
    const catalog = await translateCatalogEntries({ ...base, translator: catalogTranslator, entries, maxRetries: 1 });
    expect(catalog.tokenFailures).toEqual([{ key: "basket.greeting", missing: ["name"], spurious: ["nome"] }]);
    const deliveredCatalog = formatNestedLocaleFile({ dict: Object.fromEntries(catalog.translations), source: BASKET_MESSAGES, ignoreKey });
    expect(JSON.parse(deliveredCatalog)).toEqual({ $schema: BASKET_MESSAGES.$schema, basket: { title: "PT:Your basket" } });

    // The host knows these fields hold HTML, so their tags are checked after the one resend.
    const source = JSON.stringify(BASKET_MESSAGES);
    const { parsed, segments } = select(source, ["basket.*"]);
    const options = { ...base, maxRetries: 1, segments: segments.map((s): Segment => ({ ...s, markup: "html" })) };
    const jsonTranslator = answering(reply);
    const error = await translateSegments({ ...options, translator: jsonTranslator }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    if (!(error instanceof InlineMarkupError)) throw new Error(`expected an InlineMarkupError, got ${String(error)}`);
    expect(error.corrections.map(({ id }) => id)).toEqual(["basket.greeting"]);
    expect(jsonTranslator.calls).toHaveLength(2);
    const { translations } = await translateSegments({ ...options, translator: answering(reply), partialResults: true });
    const delivered = JSON.parse(jsonAdapter.applyTranslations(parsed, source, translations));
    expect(delivered).toEqual({ ...BASKET_MESSAGES, basket: { title: "PT:Your basket", greeting: "Hello <b>{{name}}</b>" } });
  });

  it("reports a failed field by its source path, a quoted key included, and keeps its original text", async () => {
    const record = {
      "shipping.note": "Ships <b>today</b>.",
      shipping: { note: "Free <i>delivery</i>." },
      sections: [{ blurb: "Short <em>verses</em>." }],
    };
    const source = JSON.stringify(record);
    const { parsed, segments } = select(source, ["**"]);
    const options = { ...base, segments: segments.map((s): Segment => ({ ...s, markup: "html" })) };
    const breaking = () => answering(replyBreaking((text) => text.startsWith("Ships"), "Envia hoje."));
    const error = await translateSegments({ ...options, translator: breaking() }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    if (!(error instanceof InlineMarkupError)) throw new Error(`expected an InlineMarkupError, got ${String(error)}`);

    const [failure] = error.corrections;
    expect(error.corrections).toHaveLength(1);
    expect(failure?.id).toBe('["shipping.note"]');
    expect(readAtPath(parsed, parsePath(failure?.id ?? "").segments as PathSegment[])).toBe(record["shipping.note"]);
    const { translations, outcomes } = await translateSegments({ ...options, translator: breaking(), partialResults: true });
    expect(outcomes?.get('["shipping.note"]')).toMatchObject({ status: "failed" });
    expect([...translations.keys()]).toEqual(["shipping.note", "sections[0].blurb"]);
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, source, translations))).toEqual({
      ...record,
      shipping: { note: "PT:Free <i>delivery</i>." },
      sections: [{ blurb: "PT:Short <em>verses</em>." }],
    });
  });
});

describe("partial failure with a strict glossary", () => {
  const glossary = { ...EMPTY_GLOSSARY, preferredTranslations: { edge: "borda" } };

  it("treats a field that still misses a glossary entry after the resend like any failed field", async () => {
    const record = { "shipping.note": "Ships to the edge", blurb: "Warm light", count: 3 };
    const source = JSON.stringify(record);
    const { parsed, segments } = select(source, ["**"]);
    const translator = answering(prefixReply("PT:"));
    const options = { ...base, maxRetries: 1, glossary, segments };
    const error = await translateSegments({ ...options, translator }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    if (!(error instanceof InlineMarkupError)) throw new Error(`expected an InlineMarkupError, got ${String(error)}`);

    expect(error.name).toBe("GlossaryMismatchError");
    expect(translator.calls).toHaveLength(2);
    expect(error.corrections.map(({ id }) => id)).toEqual(['["shipping.note"]']);
    const { translations, outcomes } = await translateSegments({
      ...options,
      translator: answering(prefixReply("PT:")),
      partialResults: true,
    });
    expect(outcomes?.get('["shipping.note"]')).toMatchObject({ status: "failed", reasons: ['"edge" must be translated as "borda"'] });
    expect(Object.fromEntries(translations)).toEqual({ blurb: "PT:Warm light" });
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, source, translations))).toEqual({ ...record, blurb: "PT:Warm light" });
  });

  it("names every field still failing when markup and glossary fail on different fields", async () => {
    const record = { title: "The edge", note: "Ships <b>today</b>.", blurb: "Warm light" };
    const source = JSON.stringify(record);
    const { parsed, segments } = select(source, ["**"]);
    const breaking = () => answering(replyBreaking((text) => text.startsWith("Ships"), "Envia hoje."));
    const options = {
      ...base,
      glossary,
      segments: segments.map((segment): Segment => (segment.id === "note" ? { ...segment, markup: "html" } : segment)),
    };
    const error = await translateSegments({ ...options, translator: breaking() }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    if (!(error instanceof InlineMarkupError)) throw new Error(`expected an InlineMarkupError, got ${String(error)}`);

    expect(error.name).toBe("InlineMarkupError");
    expect(error.corrections.map(({ id }) => id)).toEqual(["note", "title"]);
    const { translations, outcomes } = await translateSegments({ ...options, translator: breaking(), partialResults: true });
    expect([...(outcomes ?? [])].filter(([, { status }]) => status === "failed").map(([id]) => id)).toEqual(["title", "note"]);
    expect(Object.fromEntries(translations)).toEqual({ blurb: "PT:Warm light" });
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, source, translations))).toEqual({ ...record, blurb: "PT:Warm light" });
  });
});

describe("partial failure with a host validator", () => {
  it("hands back only fields that passed every check, a field the validator blocked failed with its finding", async () => {
    const record = { title: "Reading lamp", blurb: "Warm light", note: "Ships <b>today</b>." };
    const source = JSON.stringify(record);
    const { parsed, segments } = select(source, ["**"]);
    const translator = answering(replyBreaking((text) => text.startsWith("Ships"), "Envia hoje."));
    let validatorCalls = 0;
    const { translations, outcomes } = await translateSegments({
      ...base,
      translator,
      segments: segments.map((segment): Segment => (segment.id === "note" ? { ...segment, markup: "html" } : segment)),
      validator: ({ translations: checked }) => {
        validatorCalls += 1;
        return checked.some(({ segment }) => segment.id === "blurb")
          ? [{ id: "blurb", severity: "blocking", message: "Too literal." }]
          : [];
      },
      partialResults: true,
    });

    // The note's broken markup keeps it from the validator.
    expect(validatorCalls).toBe(1);
    expect(outcomes?.get("blurb")).toMatchObject({ status: "failed", reasons: ["Too literal."] });
    expect(outcomes?.get("note")).toMatchObject({ status: "failed" });
    expect(Object.fromEntries(translations)).toEqual({ title: "PT:Reading lamp" });
    expect(JSON.parse(jsonAdapter.applyTranslations(parsed, source, translations))).toEqual({ ...record, title: "PT:Reading lamp" });
  });
});

describe("cancellation", () => {
  it("stops JSON translation before the first model call and between batches", async () => {
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    const idle = answering(prefixReply("PT:"));
    await expect(translateJson(PRODUCT_SOURCE, { [SOURCE_PATH]: ["**"] }, idle, aborted.signal)).rejects.toThrow("cancelled");
    expect(idle.calls).toHaveLength(0);

    const midway = new AbortController();
    const translator = answering((call) => {
      midway.abort(new Error("cancelled midway"));
      return prefixReply("PT:")(call);
    });
    await expect(translateJson(PRODUCT_SOURCE, { [SOURCE_PATH]: ["**"] }, translator, midway.signal)).rejects.toThrow("cancelled midway");
    expect(translator.calls).toHaveLength(1);
  });
});
