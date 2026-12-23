import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";

import type { AccountGrant, ContentSource, Project, RetiredSource, ServiceAccount, Workspace } from "../src/index.js";
import { planTranslation } from "../src/translation/plan.js";
import { TranslationRequestError, translationRequestSchema } from "../src/translation/request.js";
import { project, workspace } from "./fixtures.js";

// This file also runs in workerd, from tests/workerd/translation.test.ts.

const SECRET = "SECRET-TEXT";
const LOCALES = ["de-DE", "ja-JP", "pt-BR", "pt-PT"];

const grant = (project: string, source: string, locale = "*", permissions: AccountGrant["permissions"] = ["translate"]): AccountGrant => ({
  project,
  source,
  locale,
  permissions,
});
const account = (grants: AccountGrant[] = [grant("shop", "*")], disabled = false): ServiceAccount => ({
  id: "ci",
  name: "CI",
  grants,
  disabled,
});

/** A project with one content source, saved with `settings`. */
const shop = (settings: Partial<ContentSource> = {}, extra: Partial<Project> = {}): Workspace =>
  workspace({
    projects: { shop: project("shop", LOCALES, { sources: [{ id: "default", name: "Help center", ...settings }], ...extra }) },
  });

interface Setup {
  account?: ServiceAccount;
  workspace?: Workspace;
  retired?: RetiredSource[];
}
const plan = (body: unknown, setup: Setup = {}) => planTranslation(body, { account: account(), workspace: shop(), retired: [], ...setup });
const request = (content: unknown, extra: Record<string, unknown> = {}) => ({ content, targetLocales: ["de-DE"], ...extra });

function refusal(body: unknown, setup: Setup = {}): { code: string; message: string } {
  try {
    plan(body, setup);
  } catch (error) {
    if (error instanceof TranslationRequestError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error("The request was accepted");
}
const code = (body: unknown, setup?: Setup): string => refusal(body, setup).code;

const segments = (content: unknown, extra: Record<string, unknown>, setup?: Setup): [string, string][] => {
  const read = plan(request(content, extra), setup).content;
  if (!("segments" in read)) throw new Error("Not a document");
  return read.segments.map(({ id, text }) => [id, text]);
};
const texts = (content: unknown, extra: Record<string, unknown>, setup?: Setup): string[] =>
  segments(content, extra, setup).map(([, text]) => text);
const messages = (content: unknown): [string, string][] => {
  const read = plan(request(content, { format: "catalog" })).content;
  if (read.format !== "catalog") throw new Error("Not a catalog");
  return read.messages.map(({ key, source }) => [key, source]);
};

const network = vi.fn(() => {
  throw new Error("A check called the network");
});
beforeEach(() => vi.stubGlobal("fetch", network));
afterEach(() => {
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

describe("request shape", () => {
  it("plans a text with only the required options", () => {
    expect(plan(request("Hello"))).toEqual({
      project: "shop",
      source: "default",
      sourceLocale: "en",
      targetLocales: ["de-DE"],
      cache: "default",
      content: { format: "text", text: "Hello" },
    });
    expect(plan(request("Hello", { cache: "bypass" })).cache).toBe("bypass");
  });

  it.each([
    ["no content", { targetLocales: ["de-DE"] }],
    ["no targets", { content: "Hello" }],
    ["an empty target list", { content: "Hello", targetLocales: [] }],
    ["a target that isn't a string", { content: "Hello", targetLocales: [1] }],
    ["a malformed target", { content: "Hello", targetLocales: ["de_DE"] }],
    ["a malformed source locale", request("Hello", { sourceLocale: "english please" })],
    ["one target twice, spelled differently", { content: "Hello", targetLocales: ["pt-br", "pt-BR"] }],
    ["an unknown format", request("Hello", { format: SECRET })],
    ["an unknown message syntax", request({ a: "Hello" }, { format: "catalog", messageSyntax: SECRET })],
    ["an unknown cache mode", request("Hello", { cache: SECRET })],
    ["fields that aren't a list", request({ a: "Hello" }, { format: "json", fields: "a" })],
    ["null for an option", request("Hello", { project: null })],
    ["a list", []],
    ["a string", "Hello"],
    ["nothing", undefined],
  ])("refuses %s", (_name, body) => {
    const { code, message } = refusal(body);
    expect(code).toBe("INVALID_REQUEST");
    expect(message).not.toContain(SECRET);
  });

  it("names unknown options, also those planned for later and __proto__", () => {
    for (const option of ["context", "instructions", "model", "targetLocale", "toString"]) {
      const { code, message } = refusal(request("Hello", { [option]: SECRET }));
      expect([code, message]).toEqual(["UNKNOWN_OPTION", `Unknown options: ${option}`]);
    }
    const body: unknown = JSON.parse(`{"content":"Hello","targetLocales":["de-DE"],"__proto__":{"format":"text"}}`);
    expect(refusal(body)).toEqual({ code: "UNKNOWN_OPTION", message: "Unknown options: __proto__" });
  });

  it("lists at most ten names and cuts long ones, so misplaced content doesn't come back", () => {
    const long = "word ".repeat(1000);
    const options = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}x ${long}`, true]));
    const { message } = refusal(request("Hello", options));
    expect(message).toContain("and 2 more");
    expect(message.length).toBeLessThan(700);

    const targetLocales = Array.from({ length: 30 }, (_, i) => `de-${100 + i}`);
    const targets = refusal({ content: "Hello", targetLocales }).message;
    expect(targets).toContain("de-109 and 20 more");
    expect(targets).not.toContain("de-110");

    expect(refusal(request({ a: "x" }, { format: "json", fields: [`a..${long}`] })).message.length).toBeLessThan(330);
    expect(refusal(request({ [long]: 1 }, { format: "catalog" })).message.length).toBeLessThan(200);
  });

  it("describes every option in the JSON Schema the API document will use", () => {
    const schema = z.toJSONSchema(translationRequestSchema, { io: "input" });
    expect(schema.required).toEqual(["content", "targetLocales"]);
    expect(schema.additionalProperties).toBe(false);
    for (const option of Object.values(schema.properties ?? {})) expect(option).toHaveProperty("description");
  });
});

describe("project and content source", () => {
  const SOURCES = ["default", "mobile", "web"].map((id) => ({ id, name: id }));
  const two = workspace({ projects: { shop: project("shop", LOCALES, { sources: SOURCES }), www: project("www", LOCALES) } });
  const where = (grants: AccountGrant[], named: Record<string, unknown> = {}, retired: RetiredSource[] = []) => {
    const setup = { account: account(grants), workspace: two, retired };
    try {
      const { project, source } = plan(request("Hello", named), setup);
      return `${project}/${source}`;
    } catch (error) {
      if (error instanceof TranslationRequestError) return error.code;
      throw error;
    }
  };

  it.each<[string, AccountGrant[], Record<string, unknown>, string]>([
    ["one of each", [grant("shop", "mobile")], {}, "shop/mobile"],
    ["one project, several sources with default", [grant("shop", "*")], {}, "shop/default"],
    ["one project, several sources without default", [grant("shop", "mobile"), grant("shop", "web")], {}, "SOURCE_NOT_AVAILABLE"],
    ["one project, a named source", [grant("shop", "mobile"), grant("shop", "web")], { source: "web" }, "shop/web"],
    ["several projects", [grant("shop", "*"), grant("www", "*")], {}, "SOURCE_NOT_AVAILABLE"],
    ["several projects, only a source named", [grant("shop", "*"), grant("www", "*")], { source: "mobile" }, "SOURCE_NOT_AVAILABLE"],
    ["several projects, one named", [grant("shop", "*"), grant("www", "*")], { project: "www" }, "www/default"],
    ["no project", [], {}, "SOURCE_NOT_AVAILABLE"],
    ["only another permission", [grant("shop", "*", "*", ["glossary:read"])], {}, "SOURCE_NOT_AVAILABLE"],
    ["a source outside the grant", [grant("shop", "mobile")], { source: "web" }, "SOURCE_NOT_AVAILABLE"],
    ["an unknown source", [grant("shop", "mobile")], { source: "ghost" }, "SOURCE_NOT_AVAILABLE"],
    ["a project outside the grant", [grant("shop", "*")], { project: "www" }, "SOURCE_NOT_AVAILABLE"],
    ["an unknown project", [grant("shop", "*")], { project: "constructor" }, "SOURCE_NOT_AVAILABLE"],
  ])("%s", (_name, grants, named, expected) => expect(where(grants, named)).toBe(expected));

  it("refuses a disabled account and a deleted source", () => {
    expect(code(request("Hello"), { account: account([grant("shop", "*")], true) })).toBe("SOURCE_NOT_AVAILABLE");
    expect(where([grant("shop", "mobile")], {}, [{ project: "shop", source: "mobile" }])).toBe("SOURCE_NOT_AVAILABLE");
  });

  it("gives unknown, not allowed and several the same answer, and hides every later problem behind it", () => {
    const setup = { account: account([grant("shop", "mobile"), grant("shop", "web")]), workspace: two };
    const broken = { targetLocales: ["xx-XX"], format: "json", fields: ["a..b"], messageSyntax: "icu" };
    const answers = [
      { source: "ghost" },
      { source: "default" },
      { project: "ghost" },
      { project: "www" },
      {},
      { ...broken, source: "ghost" },
      { ...broken, source: "default" },
    ].map((named) => refusal(request("Hello", named), setup));
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]?.message).toContain("Name a project and a content source that this service account may translate");
  });
});

describe("locales", () => {
  it("returns canonical tags and accepts a source locale no project lists", () => {
    const planned = plan(request("Hello", { targetLocales: ["pt-br", "JA-jp"], sourceLocale: "gsw-ch" }));
    expect(planned).toMatchObject({ targetLocales: ["pt-BR", "ja-JP"], sourceLocale: "gsw-CH" });
  });

  it("takes the source locale from the request, then the content source, then the project", () => {
    const french = { workspace: shop({ sourceLocale: "fr-FR" }) };
    expect(plan(request("Hello", { sourceLocale: "it-IT" }), french).sourceLocale).toBe("it-IT");
    expect(plan(request("Hello"), french).sourceLocale).toBe("fr-FR");
    expect(plan(request("Hello")).sourceLocale).toBe("en");
    const none = { workspace: shop({}, { sourceLocale: undefined }) };
    expect(code(request("Hello"), none)).toBe("SOURCE_LOCALE_REQUIRED");
    expect(plan(request("Hello", { sourceLocale: "en" }), none).sourceLocale).toBe("en");
  });

  it("translates between variants of one language, but never into the source locale", () => {
    expect(plan(request("Olá", { sourceLocale: "pt-BR", targetLocales: ["pt-PT"] })).targetLocales).toEqual(["pt-PT"]);
    expect(code(request("Olá", { sourceLocale: "pt-br", targetLocales: ["de-DE", "pt-BR"] }))).toBe("SAME_LOCALE");
    expect(code(request("Hello", { targetLocales: ["en"] }))).toBe("SAME_LOCALE");
  });

  it("supports the project's and the content source's own source locale, when the grant covers them", () => {
    const blog = { workspace: shop({ sourceLocale: "fr-FR", locales: ["de-DE"] }) };
    expect(plan(request("Bonjour", { targetLocales: ["en"] }), blog).targetLocales).toEqual(["en"]);
    expect(plan(request("Hallo", { sourceLocale: "de-DE", targetLocales: ["fr-FR"] }), blog).targetLocales).toEqual(["fr-FR"]);
    const german = { ...blog, account: account([grant("shop", "*", "de-DE")]) };
    for (const locale of ["en", "fr-FR"])
      expect(code(request("Hallo", { sourceLocale: "it", targetLocales: [locale] }), german)).toBe("TARGET_NOT_AVAILABLE");
  });

  it("answers an unknown, an unused and a not allowed target alike, before looking at the rest", () => {
    const setup = {
      account: account([grant("shop", "*", "de-DE")]),
      workspace: shop({ locales: ["de-DE", "ja-JP"] }),
    };
    const answer = (locale: string, extra: Record<string, unknown> = {}) => {
      const { code, message } = refusal(request("Hello", { targetLocales: ["de-DE", locale], ...extra }), setup);
      return [code, message.replace(locale, "?")];
    };
    const refused = ["TARGET_NOT_AVAILABLE", "This service account can't translate this content source into ?"];
    // Not in the project, in the project but not this source, and used here but not granted.
    for (const locale of ["sv-SE", "pt-PT", "ja-JP"]) {
      expect(answer(locale)).toEqual(refused);
      expect(answer(locale, { format: "json", sourceLocale: locale })).toEqual(refused);
    }
  });
});

describe("format and saved settings", () => {
  const saved = { workspace: shop({ format: "json", fields: ["title"] }) };

  it("uses the request's format, then the saved one, then text for a string", () => {
    expect(plan(request("# Hi", { format: "markdown" }), saved).content.format).toBe("markdown");
    expect(plan(request({ title: "Hi" }), saved).content.format).toBe("json");
    expect(plan(request("Hi")).content.format).toBe("text");
    for (const content of [{ title: "Hi" }, ["Hi"], 1, null]) expect(code(request(content))).toBe("FORMAT_REQUIRED");
    // The saved format wins over the guess from the content.
    expect(code(request("Hi"), saved)).toBe("INVALID_CONTENT");
  });

  it("replaces saved fields with the request's, and keeps them for the same format", () => {
    const content = { title: "Hi", body: "Text" };
    expect(texts(content, {}, saved)).toEqual(["Hi"]);
    expect(texts(content, { format: "json" }, saved)).toEqual(["Hi"]);
    expect(texts(content, { fields: ["body"] }, saved)).toEqual(["Text"]);
    expect(code(request(content, { fields: [] }), saved)).toBe("FIELDS_REQUIRED");
  });

  it("never carries saved fields or message syntax over to another format", () => {
    expect(texts("---\ntitle: Front\n---\n\nBody\n", { format: "markdown" }, saved)).toEqual(["Body"]);
    expect(code(request("title: Hi", { format: "yaml" }), saved)).toBe("FIELDS_REQUIRED");
    expect(plan(request({ title: "Hi" }, { format: "catalog" }), saved).content.format).toBe("catalog");
    const icu = { workspace: shop({ format: "catalog", messageSyntax: "icu" }) };
    expect(plan(request({ a: "Hi" }), icu).content).toMatchObject({ messageSyntax: "icu" });
    expect(plan(request({ a: "Hi" }, { messageSyntax: "polystella" }), icu).content).toMatchObject({ messageSyntax: "polystella" });
    expect(plan(request("Hi", { format: "text" }), icu).content).toEqual({ format: "text", text: "Hi" });
    expect(plan(request({ a: "Hi" }, { format: "catalog" })).content).toMatchObject({ messageSyntax: "polystella" });
  });

  it("refuses options the format can't use", () => {
    expect(code(request("Hi", { fields: ["a"] }))).toBe("OPTION_NOT_ALLOWED");
    expect(code(request("Hi", { fields: [] }))).toBe("OPTION_NOT_ALLOWED");
    expect(code(request({ a: "Hi" }, { format: "catalog", fields: ["a"] }))).toBe("OPTION_NOT_ALLOWED");
    for (const format of ["text", "json", "yaml", "toml", "markdown", "mdx"])
      expect(code(request("Hi", { format, messageSyntax: "icu" }))).toBe("OPTION_NOT_ALLOWED");
  });
});

describe("content per format", () => {
  it.each([
    ["text", { a: "Hi" }],
    ["markdown", { a: "Hi" }],
    ["mdx", ["Hi"]],
    ["yaml", { a: "Hi" }],
    ["toml", 3],
    ["json", '{"a":"Hi"}'],
    ["json", null],
    ["catalog", '{"a":"Hi"}'],
    ["catalog", ["Hi"]],
  ])("refuses the wrong kind of content for %s", (format, content) => {
    const fields = ["json", "yaml", "toml"].includes(format) ? { fields: ["**"] } : {};
    expect(code(request(content, { format, ...fields }))).toBe("INVALID_CONTENT");
  });

  it.each<[string, unknown, Record<string, unknown>]>([
    ["text", " \n", {}],
    ["catalog", { a: "", b: { c: " " } }, {}],
    ["catalog", {}, {}],
    ["json", { title: "", count: 3 }, { fields: ["**"] }],
    ["json", { other: "Hi" }, { fields: ["title"] }],
    ["yaml", "", { fields: ["**"] }],
    ["toml", "a = 1", { fields: ["**"] }],
    ["markdown", "```js\ncode\n```\n", {}],
    ["mdx", "", {}],
  ])("refuses %s with nothing to translate", (format, content, extra) => {
    expect(code(request(content, { format, ...extra }))).toBe("NOTHING_TO_TRANSLATE");
  });

  it.each([
    ["yaml", `ok: 1\na: b: ${SECRET}`, "(line 2)"],
    ["yaml", `a: ${SECRET}\n---\nb: 1`, "(line 2)"],
    ["yaml", `a: *${SECRET}`, "alias"],
    ["toml", `ok = 1\na = "${SECRET}`, "(line 2)"],
    ["mdx", `# Hi\n\n<Foo ${SECRET}={>\n`, "(line 4)"],
    ["mdx", `# Hi\n\n<${SECRET}>\n`, "MDX"],
    ["markdown", `---\ntitle: a: ${SECRET}\n---\n\nHi\n`, "(line 2)"],
  ])("says where unreadable %s breaks without quoting it", (format, content, where) => {
    const fields = format === "mdx" ? {} : { fields: [format === "markdown" ? "title" : "**"] };
    const { code, message } = refusal(request(content, { format, ...fields }));
    expect(code).toBe("INVALID_CONTENT");
    expect(message).toContain(where);
    expect(message).not.toContain(SECRET);
  });

  it("refuses YAML aliases that expand without end, and reads ordinary ones", () => {
    const bomb = [
      "a0: &a0 [x, x, x]",
      ...Array.from({ length: 9 }, (_, i) => `a${i + 1}: &a${i + 1} [${Array(9).fill(`*a${i}`).join(", ")}]`),
    ];
    const extra = { format: "yaml", fields: ["**"] };
    expect(code(request(bomb.join("\n"), extra))).toBe("INVALID_CONTENT");
    expect(code(request("a: &a\n  - *a\n  - *a\n", extra))).toBe("INVALID_CONTENT");
    expect(segments("a: &a {name: Hi}\nb: *a\n", extra)).toEqual([
      ["a.name", "Hi"],
      ["b.name", "Hi"],
    ]);
  });

  it("answers content nested too deeply for a reader, and reads a deep catalog", () => {
    const nested = (depth: number): unknown => JSON.parse(`${'{"a":'.repeat(depth)}"x"${"}".repeat(depth)}`);
    expect(code(request(nested(50_000), { format: "json", fields: ["**"] }))).toBe("INVALID_CONTENT");
    expect(code(request("[".repeat(20_000) + "]".repeat(20_000), { format: "yaml", fields: ["**"] }))).toBe("INVALID_CONTENT");
    expect(code(request(`${">".repeat(20_000)} hi\n`, { format: "markdown" }))).toBe("INVALID_CONTENT");
    expect(messages(nested(50_000))).toHaveLength(1);
  });

  it("hands on what writing the translation back needs", () => {
    const mdx = plan(request("# Hi\n\n<Note>Text</Note>\n", { format: "mdx" })).content;
    if (!("adapter" in mdx)) throw new Error("Not a document");
    const translations = new Map(mdx.segments.map(({ id, text }) => [id, text.replace("Hi", "Hallo")]));
    expect(mdx.adapter.applyTranslations(mdx.parsed, mdx.text, translations, { sourcePath: mdx.sourcePath })).toContain("# Hallo");

    const json = plan(request({ "a.b": "Hi", n: 1 }, { format: "json", fields: ["*"] })).content;
    if (!("adapter" in json)) throw new Error("Not a document");
    const written = json.adapter.applyTranslations(json.parsed, json.text, new Map([[json.segments[0]?.id ?? "", "Hallo"]]));
    expect(JSON.parse(written)).toEqual({ "a.b": "Hallo", n: 1 });
  });
});

describe("catalogs", () => {
  it("reads flat and nested messages in order, with any key", () => {
    const catalog: unknown = JSON.parse(
      `{"z":"1","menu":{"open":"2","i18n_group_title":"3","":"4"},"__proto__":"5","constructor":{"name":"6"},"toString":"7","":"8","a.b":"9","c[0]":"10","10":"11"}`,
    );
    expect(messages(catalog)).toEqual([
      ["10", "11"],
      ["z", "1"],
      ["menu.open", "2"],
      ["menu.i18n_group_title", "3"],
      ["menu.", "4"],
      ["__proto__", "5"],
      ["constructor.name", "6"],
      ["toString", "7"],
      ["", "8"],
      ["a.b", "9"],
      ["c[0]", "10"],
    ]);
  });

  it("leaves blank messages in the content but out of the messages", () => {
    const content = { title: "Hi", subtitle: "", note: " " };
    expect(plan(request(content, { format: "catalog" })).content).toMatchObject({ content, messages: [{ key: "title", source: "Hi" }] });
  });

  it("refuses two messages with one dotted key, and values that aren't text, by key only", () => {
    for (const content of [
      { "a.b": SECRET, a: { b: SECRET } },
      { a: { b: SECRET }, "a.b": "" },
    ]) {
      const { code, message } = refusal(request(content, { format: "catalog" }));
      expect(code).toBe("INVALID_CONTENT");
      expect(message).toContain('"a.b"');
      expect(message).not.toContain(SECRET);
    }
    for (const value of [4242, null, true, [SECRET]]) {
      const { code, message } = refusal(request({ ok: "Hi", a: { b: value } }, { format: "catalog" }));
      expect(code).toBe("INVALID_CONTENT");
      expect(message).toContain('"a.b"');
      expect(message).not.toMatch(/SECRET|4242/);
    }
  });
});

describe("fields", () => {
  const CONTENT = {
    products: { lamp: { name: "Lamp", note: "Warm" }, desk: { name: "Desk", tags: ["wood", 3] } },
    footer: "Bye",
  };
  const json = (fields: string[]) => ({ format: "json", fields });

  it("selects with a wildcard, everything below a key, and everything", () => {
    expect(texts(CONTENT, json(["products.*.name"]))).toEqual(["Lamp", "Desk"]);
    expect(texts(CONTENT, json(["products.**"]))).toEqual(["Lamp", "Warm", "Desk", "wood"]);
    expect(texts(CONTENT, json(["**"]))).toEqual(["Lamp", "Warm", "Desk", "wood", "Bye"]);
    expect(texts(["One", { a: "Two" }], json(["[0]", "*.a"]))).toEqual(["One", "Two"]);
  });

  it("takes a text once from overlapping selections", () => {
    const fields = ["products.*.name", "products.**", "products.lamp.name", '["products"].lamp["name"]', "products.lamp.name"];
    expect(texts(CONTENT, json(fields))).toEqual(["Lamp", "Desk", "Warm", "wood"]);
  });

  it("skips a path the content doesn't have", () => {
    expect(texts(CONTENT, json(["footer", "missing", "products.*.missing", "products.lamp.name.more", "list[4]"]))).toEqual(["Bye"]);
  });

  it("refuses a path without a wildcard that finds a list or an object, by its name even when it was saved", () => {
    const refusals: [unknown, Record<string, unknown>, Setup?][] = [
      [{ title: "Hi", tags: [SECRET] }, json(["title", "tags"])],
      [{ title: "Hi", tags: [SECRET] }, {}, { workspace: shop({ format: "json", fields: ["title", "tags"] }) }],
      [`title: Hi\ntags: {a: ${SECRET}}\n`, { format: "yaml", fields: ["title", "tags"] }],
      [`title = "Hi"\ntags = ["${SECRET}"]\n`, { format: "toml", fields: ["title", "tags"] }],
    ];
    for (const [content, extra, setup] of refusals)
      expect(refusal(request(content, extra), setup)).toEqual({
        code: "INVALID_FIELDS",
        message: "The field tags is a list or an object in this content. Use tags.** to translate every text in it",
      });
    expect(refusal(request({ a: "Hi" }, json(["."]))).message).toContain("Use ** to");
    expect(texts({ title: "Hi", tags: ["a"] }, json(["title", "tags.**", "*"]))).toEqual(["Hi", "a"]);
  });

  it("skips a path to a number, a boolean, null or a date", () => {
    expect(texts({ title: "Hi", a: 1, b: true, c: null }, json(["title", "a", "b", "c"]))).toEqual(["Hi"]);
    expect(texts('title = "Hi"\nday = 2026-01-02\n', { format: "toml", fields: ["title", "day"] })).toEqual(["Hi"]);
  });

  it("selects the same way in YAML and TOML", () => {
    expect(texts("products:\n  lamp: {name: Lamp, n: 1}\n", { format: "yaml", fields: ["products.*.name"] })).toEqual(["Lamp"]);
    expect(texts('[products.lamp]\nname = "Lamp"\nday = 2026-01-02\n', { format: "toml", fields: ["products.**"] })).toEqual(["Lamp"]);
  });

  it("reads the right text under keys that look like paths", () => {
    const products = {
      "a.b": { name: "dotted" },
      a: { b: { name: "nested" } },
      "": { name: "empty" },
      "x[0]": { name: "brackets" },
      "*": { name: "star" },
      "me@@home": { name: "at" },
      toString: { name: "inherited" },
    };
    const found = ["dotted", "empty", "brackets", "star", "at", "inherited"];
    expect(texts({ products }, json(["products.*.name"]))).toEqual(found);
    expect(texts(products, json(["*.name"]))).toEqual(found);
    expect(texts({ products }, json(["*.*.*"]))).toEqual(found);
    expect(texts({ "a.b": "x", a: { b: "y" } }, json(["*"]))).toEqual(["x"]);
    expect(texts({ products }, json(['products["a.b"].name', "products.a.b.name"]))).toEqual(["dotted", "nested"]);
    // "@" would break the marker lines a model answers with.
    expect(segments({ "me@@home": "x" }, json(["me@@home"]))).toEqual([['["me\\u0040\\u0040home"]', "x"]]);
  });

  it("refuses fields naming a reserved key", () => {
    for (const field of ["constructor", "a.__proto__.b", '["prototype"]'])
      expect(code(request({ a: "Hi" }, json([field])))).toBe("INVALID_FIELDS");
    expect(code(request("# Hi", { format: "markdown", fields: ["constructor"] }))).toBe("INVALID_FIELDS");
  });

  it("refuses a wildcard that selects text under a reserved key, naming the key", () => {
    const parse = (text: string): unknown => JSON.parse(text);
    const cases: [unknown, string, string][] = [
      [{ constructor: SECRET }, "**", '"constructor"'],
      [{ constructor: SECRET }, "*", '"constructor"'],
      [parse(`{"cars":{"__proto__":{"name":"${SECRET}"},"b":{"name":"B"}}}`), "cars.*.name", '"cars.__proto__"'],
      [{ ok: "Hi", list: [{ prototype: { deep: [SECRET] } }] }, "**", '"list.0.prototype"'],
      [{ list: [{ constructor: SECRET }] }, "list[0].*", '"list.0.constructor"'],
    ];
    for (const [content, field, key] of cases) {
      const { code, message } = refusal(request(content, json([field])));
      expect(code).toBe("INVALID_CONTENT");
      expect(message).toContain(key);
      expect(message).not.toContain(SECRET);
    }
    expect(code(request("constructor: Ferrari", { format: "yaml", fields: ["**"] }))).toBe("INVALID_CONTENT");
  });

  it("ignores a reserved key whose text isn't selected", () => {
    const content = { title: "Hi", cars: { constructor: { country: "Italy", wins: 3, note: "" } } };
    expect(texts(content, json(["title"]))).toEqual(["Hi"]);
    expect(texts(content, json(["*"]))).toEqual(["Hi"]);
    expect(texts(content, json(["title", "cars.*.name", "cars.*.wins", "cars.*.note"]))).toEqual(["Hi"]);
  });

  it("refuses malformed paths by index", () => {
    for (const field of ["", "a..b", "a.**.b", "a[x]"]) {
      const { code, message } = refusal(request({ a: "Hi" }, json(["a", field])));
      expect(code).toBe("INVALID_FIELDS");
      expect(message).toMatch(/^fields\[1\]: /);
    }
  });

  it("picks top-level front matter in Markdown and MDX, and needs none", () => {
    const content = "---\ntitle: Front\ntags: [one, 2]\na.b: Dotted\ndraft: x\n---\n\nBody\n";
    for (const format of ["markdown", "mdx"]) {
      expect(texts(content, { format })).toEqual(["Body"]);
      expect(texts(content, { format, fields: ["title", "tags", '["a.b"]', "missing"] })).toEqual(["Body", "Front", "one", "Dotted"]);
      for (const field of ["seo.title", "*", "**", "tags[0]", '["tags[0]"]'])
        expect(code(request(content, { format, fields: [field] }))).toBe("INVALID_FIELDS");
    }
    const saved = { workspace: shop({ format: "markdown", fields: ["title"] }) };
    expect(texts(content, {}, saved)).toEqual(["Body", "Front"]);
    expect(texts(content, { fields: [] }, saved)).toEqual(["Body"]);
  });
});
