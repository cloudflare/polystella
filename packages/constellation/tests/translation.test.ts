import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownAdapter } from "@cloudflare/polystella-core/adapters";
import * as z from "zod";

import {
  type AccountGrant,
  type ContentSource,
  type Project,
  type RetiredSource,
  type ServiceAccount,
  type Workspace,
  modelCatalog,
} from "../src/index.js";
import { DEFAULT_TRANSLATION_LIMITS, type TranslationLimits, translationLimits } from "../src/translation/limits.js";
import { checkMarkup } from "../src/translation/markup.js";
import { planTranslation } from "../src/translation/plan.js";
import { TranslationRequestError, parseTranslationRequest, translationRequestSchema } from "../src/translation/request.js";
import { WORLD_LOCALES, project, workspace } from "./fixtures.js";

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
  requestLimits?: TranslationLimits;
}
const { limits } = modelCatalog({ available: [{ id: "alpha" }] });
const plan = (body: unknown, setup: Setup = {}) =>
  planTranslation(parseTranslationRequest(body), {
    account: account(),
    workspace: shop(),
    retired: [],
    limits,
    requestLimits: DEFAULT_TRANSLATION_LIMITS,
    ...setup,
  });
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

/** What a caller knows each text by, and the text. */
const named = (content: unknown, extra: Record<string, unknown>, setup?: Setup): [string, string][] =>
  plan(request(content, extra), setup).content.texts.map(({ name, text }) => [name, text]);
const texts = (content: unknown, extra: Record<string, unknown>, setup?: Setup): string[] =>
  named(content, extra, setup).map(([, text]) => text);
const messages = (content: unknown): [string, string][] => named(content, { format: "catalog" });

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
    expect(plan(request("Hello"))).toMatchObject({
      project: "shop",
      source: "default",
      sourceLocale: "en",
      targetLocales: ["de-DE"],
      cache: "default",
      content: { format: "text", texts: [{ id: "1", name: "1", text: "Hello" }] },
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
    ["a model named without id", request("Hello", { model: SECRET })],
    ["a model id that isn't a string", request("Hello", { model: { id: 1 } })],
    ["a number as text", request("Hello", { model: { maxTokens: "4096" } })],
    ["null for a number other than the temperature", request("Hello", { model: { maxTokens: null } })],
    ["a number that JSON reads as infinity", request("Hello", { model: { maxTokens: Infinity, temperature: -Infinity } })],
    ["infinite timeouts", request("Hello", { model: { timeouts: { timeoutMs: Infinity } } })],
    ["instructions that aren't text", request("Hello", { instructions: [SECRET] })],
    ["instructions that are too long", request("Hello", { instructions: SECRET.padEnd(2001, "x") })],
    ["a document note that is too long", request("Hello", { context: { document: SECRET.padEnd(4001, "x") } })],
    ["a list", []],
    ["a string", "Hello"],
    ["nothing", undefined],
  ])("refuses %s", (_name, body) => {
    const { code, message } = refusal(body);
    expect(code).toBe("INVALID_REQUEST");
    expect(message).not.toContain(SECRET);
  });

  it("takes instructions and a document note up to their limit, and blank ones as not set", () => {
    const [document, instructions] = ["d".repeat(4000), "i".repeat(2000)];
    expect(plan(request("Hello", { instructions, context: { document } }))).toMatchObject({
      documentContext: document,
      callerInstructions: instructions,
    });
    const blank = plan(request("Hello", { instructions: " \n", context: { document: "\n\u2028 " } }));
    expect([blank.documentContext, blank.callerInstructions]).toEqual([undefined, undefined]);
  });

  it("counts characters, not UTF-16 units, so emoji don't use two", () => {
    expect(plan(request("Hello", { instructions: "😀".repeat(2000), context: { document: "😀".repeat(4000) } }))).toBeTruthy();
    expect(code(request("Hello", { instructions: "😀".repeat(2001) }))).toBe("INVALID_REQUEST");
    expect(code(request("Hello", { context: { document: "😀".repeat(4001) } }))).toBe("INVALID_REQUEST");
  });

  it("names unknown options, also those planned for later and __proto__", () => {
    for (const option of ["style", "targetLocale", "toString"]) {
      const { code, message } = refusal(request("Hello", { [option]: SECRET }));
      expect([code, message]).toEqual(["UNKNOWN_OPTION", `Unknown options: ${option}`]);
    }
    for (const extra of [{ context: { tone: SECRET } }, { model: { timeoutMs: 5000 } }, { model: { timeouts: { totalMs: 5000 } } }])
      expect(code(request({ a: "Hello" }, { format: "catalog", ...extra }))).toBe("UNKNOWN_OPTION");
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

  it("answers a list with more problems than zod can collect, and never cuts a character in half", () => {
    expect(code({ content: "Hello", targetLocales: Array(300_000).fill(1) })).toBe("INVALID_REQUEST");
    const option = `${"x".repeat(59)}😀 and more`;
    expect(refusal(request("Hello", { [option]: 1 })).message).toBe(`Unknown options: ${"x".repeat(59)}…`);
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
    expect(texts("Hi", { format: "text" }, icu)).toEqual(["Hi"]);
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
    // One text, so its translation can't differ from place to place.
    expect(named("a: &a {name: Hi}\nb: *a\n", extra)).toEqual([["a.name", "Hi"]]);
    // A single text is copied, not shared.
    expect(named("a: &a Hi\nb: *a\n", extra)).toEqual([
      ["a", "Hi"],
      ["b", "Hi"],
    ]);
  });

  it("refuses YAML that contains itself before it walks any field, and keeps repeated values", () => {
    const loops = ["a: &a [*a, *a]", "&a\nk: *a", "x: &x {y: &y [{z: *x}]}\nb: *y", "a: &a [Hi, {b: [*a]}]"];
    const fields = [["title"], ["**"], [`a${".*".repeat(200)}`], ['["**"]']];
    for (const content of loops)
      for (const selected of fields) {
        const { code, message } = refusal(
          request(`${content}\n${content.startsWith("&") ? "" : `title: ${SECRET}\n`}`, { format: "yaml", fields: selected }),
        );
        expect([code, message]).toEqual(["INVALID_CONTENT", "content has a YAML alias inside the value it stands for"]);
      }
    const shared = "a: &a [Hi]\nb: [*a, *a, {c: *a}]\nd: &d {e: *a, f: *a}\ng: [*d, *d]\n";
    expect(named(shared, { format: "yaml", fields: ["**"] })).toEqual([["a[0]", "Hi"]]);
    expect(named(shared, { format: "yaml", fields: ["g.*.*.*"] })).toEqual([["g[0].e[0]", "Hi"]]);
  });

  it("refuses YAML whose aliases repeat too much, before it walks any field", () => {
    const doubled = (leaf: string, levels: number) =>
      [`t: ${SECRET}`, `a0: &a0 [${leaf}, ${leaf}]`]
        .concat(Array.from({ length: levels }, (_, i) => `a${i + 1}: &a${i + 1} [*a${i}, *a${i}]`))
        .join("\n");
    const list = (length: number, item: string) => `[${Array(length).fill(item).join(",")}]`;
    const refused = [doubled("[]", 20), doubled("[]", 28), doubled("{}", 28), `b: &b ${list(4_000, "x")}\nc: ${list(99, "*b")}`];
    const started = performance.now();
    for (const content of refused)
      for (const field of ["**", "t", `a20${".*".repeat(21)}`]) {
        const { code, message } = refusal(request(content, { format: "yaml", fields: [field] }));
        expect(code).toBe("REQUEST_TOO_LARGE");
        expect(message).toContain(`more than ${DEFAULT_TRANSLATION_LIMITS.values} values`);
      }
    expect(performance.now() - started).toBeLessThan(2_000);
    // Front matter is never expanded: only the named fields are read, one level deep, and aliases are written as aliases.
    const page = `---\n${doubled("[]", 40).replace(SECRET, "Hi")}\n---\n\nBody\n`;
    expect(texts(page, { format: "markdown", fields: ["t"] })).toEqual(["Body", "Hi"]);
    expect(code(request(page, { format: "markdown", fields: ["a40"] }))).toBe("INVALID_FIELDS");
  });

  it("answers content nested too deeply to read or to send back", () => {
    const nested = (depth: number): unknown => JSON.parse(`${'{"a":'.repeat(depth)}"x"${"}".repeat(depth)}`);
    expect(code(request(nested(50_000), { format: "json", fields: ["**"] }))).toBe("INVALID_CONTENT");
    expect(code(request("[".repeat(20_000) + "]".repeat(20_000), { format: "yaml", fields: ["**"] }))).toBe("INVALID_CONTENT");
    expect(code(request(nested(50_000), { format: "catalog" }))).toBe("INVALID_CONTENT");
    const { depth } = DEFAULT_TRANSLATION_LIMITS;
    for (const format of ["json", "catalog"]) {
      const fields = format === "json" ? { fields: ["**"] } : {};
      expect(texts(nested(depth), { format, ...fields })).toEqual(["x"]);
      expect(refusal(request(nested(depth + 1), { format, ...fields }))).toEqual({
        code: "INVALID_CONTENT",
        message: `content is nested more than ${depth} levels deep`,
      });
    }
  });
});

describe("how much a request may hold", () => {
  const limited = (limits: Partial<TranslationLimits>): Setup => ({
    requestLimits: { ...DEFAULT_TRANSLATION_LIMITS, ...limits },
  });
  const messagesOf = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`m${i}`, "Hi"]));

  it.each<[keyof TranslationLimits, number, unknown, Record<string, unknown>, string]>([
    ["locales", 2, "Hi", { targetLocales: ["de-DE", "ja-JP"] }, "2 target locales"],
    ["texts", 3, "One\n\nTwo\n\nThree", {}, "3 texts to translate"],
    ["texts", 3, messagesOf(3), { format: "catalog" }, "3 texts to translate"],
    [
      "translations",
      6,
      messagesOf(3),
      { format: "catalog", targetLocales: ["de-DE", "ja-JP"] },
      "6 translations (3 texts, 2 target locales)",
    ],
    // The text to translate counts, not what is around it.
    ["documentBytes", 6, "é\n\nb", { targetLocales: ["de-DE", "ja-JP"] }, "6 bytes of text to translate (3 bytes, 2 target locales)"],
    [
      "documentBytes",
      2,
      { title: "Hi", id: "a-long-id" },
      { format: "json", fields: ["title"] },
      "2 bytes of text to translate (2 bytes, 1",
    ],
    ["documentBytes", 2, "# Hi\n\n```\ncode\n```\n", { format: "markdown" }, "2 bytes of text to translate (2 bytes, 1 target locales)"],
  ])("takes what is exactly at %s, and names the limit, the size and a way out one above it (%s)", (name, most, content, extra, size) => {
    plan(request(content, extra), limited({ [name]: most }));
    const { code, message } = refusal(request(content, extra), limited({ [name]: most - 1 }));
    expect(code).toBe("REQUEST_TOO_LARGE");
    expect(message).toContain(`The request has ${size}`);
    expect(message).toContain(`at most ${most - 1} are allowed (${name}). S`);
  });

  it("counts no bytes for a catalog, whose limit is its number of messages", () => {
    expect(messages({ long: "word ".repeat(DEFAULT_TRANSLATION_LIMITS.documentBytes / 4) })).toHaveLength(1);
  });

  it("counts every value of JSON, YAML and catalogs, with YAML aliases written out", () => {
    const { values } = DEFAULT_TRANSLATION_LIMITS;
    // The object, its list and its text count too.
    const flat = (length: number) => ({ a: Array<number>(length).fill(1), t: "Hi" });
    const yaml = (length: number) => `a: [${flat(length).a.join(",")}]\nt: Hi`;
    const toml = (length: number) => `a = [${flat(length).a.join(",")}]\nt = "Hi"`;
    for (const [format, content] of [
      ["json", flat],
      ["yaml", yaml],
      ["toml", toml],
    ] as const) {
      expect(texts(content(values - 3), { format, fields: ["t"] })).toEqual(["Hi"]);
      expect(refusal(request(content(values - 2), { format, fields: ["t"] }))).toEqual({
        code: "REQUEST_TOO_LARGE",
        message: `The request has more than ${values} values in its lists and objects, with YAML aliases written out. Split the content`,
      });
    }
    expect(code(request(messagesOf(values), { format: "catalog" }))).toBe("REQUEST_TOO_LARGE");
    // Blank messages count as values but aren't texts, so a catalog can reach the limit with one text.
    const blanks = (count: number) => ({ t: "Hi", ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`b${i}`, ""])) });
    expect(messages(blanks(values - 2))).toEqual([["t", "Hi"]]);
    expect(code(request(blanks(values - 1), { format: "catalog" }))).toBe("REQUEST_TOO_LARGE");
    const shared = "base: &base {ok: OK, no: Cancel}\nform: *base\n";
    const setup = (most: number) => limited({ values: most });
    expect(texts(shared, { format: "yaml", fields: ["**"] }, setup(7))).toEqual(["OK", "Cancel"]);
    expect(code(request(shared, { format: "yaml", fields: ["**"] }), setup(6))).toBe("REQUEST_TOO_LARGE");
  });

  it("refuses long keys above many texts at once, instead of repeating them in every path", () => {
    const content = { ["k".repeat(100_000)]: messagesOf(900) };
    const started = performance.now();
    for (const body of [
      request(content, { format: "catalog" }),
      request(content, { format: "json", fields: ["**"] }),
      request(JSON.stringify(content), { format: "yaml", fields: ["**"] }),
    ]) {
      const { code, message } = refusal(body);
      expect(code).toBe("REQUEST_TOO_LARGE");
      expect(message).toContain("characters in its keys, which count again for every text below them");
      expect(message).not.toContain("kkk");
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("refuses more than 50 fields, also in a content source saved before that was a limit", () => {
    const content = { k0: "Hi" };
    const fields = (count: number) => Array.from({ length: count }, (_, i) => `k${i}`);
    expect(texts(content, { format: "json", fields: fields(50) })).toEqual(["Hi"]);
    expect(code(request(content, { format: "json", fields: fields(51) }))).toBe("REQUEST_TOO_LARGE");
    const saved = { workspace: shop({ format: "json", fields: fields(51) }) };
    expect(refusal(request(content), saved)).toMatchObject({
      code: "INVALID_FIELDS",
      message: expect.stringContaining("Take some out in its settings"),
    });
    expect(texts(content, { fields: ["k0"] }, saved)).toEqual(["Hi"]);
  });

  it("takes as many target locales and translations as the defaults say, and refuses one more", () => {
    const { locales, translations } = DEFAULT_TRANSLATION_LIMITS;
    const tags = (count: number) => WORLD_LOCALES.slice(0, count);
    const text = (count: number) => Array.from({ length: count }, (_, i) => `Text ${i}`).join("\n\n");
    const setup = { workspace: shop({}, { locales: WORLD_LOCALES }) };
    expect(plan(request("Hi", { targetLocales: tags(locales) }), setup).targetLocales).toHaveLength(locales);
    expect(refusal(request("Hi", { targetLocales: tags(locales + 1) }), setup).message).toContain(`${locales + 1} target locales`);
    // 1,000 is 100 texts into 10 locales, and 1,001 is 77 into 13.
    expect(translations).toBe(1_000);
    expect(plan(request(text(100), { targetLocales: tags(10) }), setup).targetLocales).toHaveLength(10);
    const { code, message } = refusal(request(text(77), { targetLocales: tags(13) }), setup);
    expect([code, message]).toEqual(["REQUEST_TOO_LARGE", expect.stringContaining("1001 translations (77 texts, 13 target locales)")]);
  });

  it("counts the depth of lists, YAML and TOML as it does that of JSON", () => {
    const { depth } = DEFAULT_TRANSLATION_LIMITS;
    const cases: [string, (levels: number) => unknown][] = [
      ["json", (levels) => JSON.parse(`${"[".repeat(levels)}"x"${"]".repeat(levels)}`)],
      ["yaml", (levels) => `${"{a: ".repeat(levels)}x${"}".repeat(levels)}`],
      // The top level is the first, and each table in the header is another.
      ["toml", (levels) => `[${"a.".repeat(levels - 2)}a]\nt = "x"`],
    ];
    for (const [format, content] of cases) {
      expect(texts(content(depth), { format, fields: ["**"] }), format).toEqual(["x"]);
      expect(refusal(request(content(depth + 1), { format, fields: ["**"] })), format).toEqual({
        code: "INVALID_CONTENT",
        message: `content is nested more than ${depth} levels deep`,
      });
    }
  });

  describe.each(["markdown", "mdx"])("front matter in %s", (format) => {
    const page = (front: string) => `---\n${front}\n---\n\nBody\n`;
    const selected = { format, fields: ["title", "tags", "more", "missing"] };
    const TAGS = "title: Hi\ntags: [new, sale]";

    it("gives its texts, and isn't needed", () => {
      const front = 'title: Hi\ndescription: A shop\ntags: [new, sale]\n"quoted key": Quoted\na.b: Dotted';
      const extra = { format, fields: ["title", "description", "tags", '["quoted key"]', '["a.b"]'] };
      expect(texts(page(front), extra)).toEqual(["Body", "Hi", "A shop", "new", "sale", "Quoted", "Dotted"]);
      expect(texts("Body\n", extra)).toEqual(["Body"]);
    });

    it.each<["depth" | "values", number, string, string]>([
      // A list in a field is as deep as front matter gets.
      ["depth", 2, TAGS, "INVALID_CONTENT"],
      // All selected fields count together, and an alias in full.
      ["values", 5, TAGS, "REQUEST_TOO_LARGE"],
      ["values", 8, "title: Hi\ntags: &tags [new, sale]\nmore: *tags", "REQUEST_TOO_LARGE"],
    ])("gets the same checks as other content, before its texts are read: %s of %i", (name, most, front, expected) => {
      expect(texts(page(front), selected, limited({ [name]: most }))).toContain("sale");
      const extractSegments = vi.spyOn(markdownAdapter, "extractSegments");
      try {
        const over = limited({ [name]: most - 1 });
        const refused = refusal(request(page(front), selected), over);
        expect(refused.code).toBe(expected);
        expect(refused).toEqual(refusal(request(front, { format: "yaml", fields: ["**"] }), over));
        expect(extractSegments).not.toHaveBeenCalled();
      } finally {
        extractSegments.mockRestore();
      }
    });

    it.each([
      ["INVALID_CONTENT", /\(line 3\)/, "title: Hi\nmenu: ]"],
      ["INVALID_FIELDS", /title holds nested values/, "title: {main: Open}"],
      ["INVALID_CONTENT", /at "day" that can't be written back/, "title: Hi\nday: !!timestamp 2026-01-02"],
    ])("keeps its other refusals over a limit: %s %s", (expected, message, front) => {
      const refused = refusal(request(page(front), selected), limited({ depth: 1, values: 1 }));
      expect(refused).toEqual({ code: expected, message: expect.stringMatching(message) });
      expect(refused).toEqual(refusal(request(page(front), selected)));
    });

    it("counts only its selected fields, and isn't read without any", () => {
      const front = "title: Hi\nmenu: {main: {label: Open}}";
      expect(texts(page(front), { format, fields: ["title"] }, limited({ depth: 1, values: 2 }))).toEqual(["Body", "Hi"]);
      expect(texts(page(front), { format }, limited({ depth: 1, values: 1 }))).toEqual(["Body"]);
    });
  });

  it("takes keys of 2,000,000 characters in all, and refuses one more", () => {
    // A blank message and a value that isn't selected have a key too, but no name in an answer.
    const keys = (length: number) => ({ ["k".repeat(length - 1)]: "", t: "Hi" });
    const most = 2_000_000;
    for (const [format, extra] of [
      ["catalog", {}],
      ["json", { fields: ["t"] }],
    ] as const) {
      expect(texts(keys(most), { format, ...extra }), format).toEqual(["Hi"]);
      const { code, message } = refusal(request(keys(most + 1), { format, ...extra }));
      expect([code, message], format).toEqual(["REQUEST_TOO_LARGE", expect.stringContaining("characters in its keys")]);
    }
  });

  it("counts the names of the selected texts for every target locale, because each one's errors repeat them", () => {
    // 125,000 characters into four locales are 500,000.
    const key = "k".repeat(125_000);
    const targetLocales = LOCALES;
    for (const [format, extra] of [
      ["catalog", {}],
      ["json", { fields: ["**"] }],
    ] as const) {
      expect(texts({ [key]: "Hi" }, { format, targetLocales, ...extra }), format).toEqual(["Hi"]);
      const { code, message } = refusal(request({ [`${key}k`]: "Hi" }, { format, targetLocales, ...extra }));
      expect([code, message], format).toEqual(["REQUEST_TOO_LARGE", expect.stringMatching(/^The request has more than 500000 .* names/)]);
      expect(message).not.toContain("kkk");
    }
    const mostlyLeftOut = { [key]: { a: "Hi", b: "Ho" }, title: "Hey" };
    expect(texts(mostlyLeftOut, { format: "json", targetLocales, fields: ["title"] })).toEqual(["Hey"]);
    expect(code(request(mostlyLeftOut, { format: "json", targetLocales, fields: ["**"] }))).toBe("REQUEST_TOO_LARGE");
  });

  it("starts from the defaults for every limit a deployment leaves out", () => {
    const times: Partial<TranslationLimits> = { timeMs: 10_000, replayMs: 7_200_000 };
    for (const name of Object.keys(DEFAULT_TRANSLATION_LIMITS) as (keyof TranslationLimits)[]) {
      const own = times[name] ?? 7;
      expect(translationLimits({ [name]: own }), name).toEqual({ ...DEFAULT_TRANSLATION_LIMITS, [name]: own });
    }
  });
});

describe("Markdown that would keep the parser busy", () => {
  /** `part` over and over, up to the most bytes a body may have. */
  const fill = (part: string, size = DEFAULT_TRANSLATION_LIMITS.bytes - 1_000) => part.repeat(Math.ceil(size / part.length));
  const wide = { requestLimits: { ...DEFAULT_TRANSLATION_LIMITS, texts: 1e6, translations: 1e6, documentBytes: 1e9 } };

  it.each([
    ["brackets", fill("[")],
    ["closing brackets", fill("a](")],
    ["emphasis", fill("*a_ ")],
    ["web addresses", fill("https://a.b_")],
    ["starts of web addresses", fill("www._", 10_000)],
    ["lines of one paragraph", fill("a*\n")],
    ["a table without its first pipe", `a|b\n-|-\n${fill("a|*b\n")}`],
    ["brackets below front matter", `---\na: b\n---\n${fill("[a")}`],
    ["brackets below front matter that ends early", `---\na: b\n--- \n${fill("[a")}\n---\n`],
    ["brackets after a fence in HTML", `<div>\n\`\`\`\n\n${fill("[a")}`],
    ["brackets after a fence that a comment hides", `<!--\n\n\`\`\`\n-->\n\n${fill("[a")}`],
    ["quotes in quotes", `${">".repeat(20_000)} hi`],
    ["quotes", fill("> a\n\n")],
    ["short lines", fill("a\n\n")],
  ])("refuses %s without reading them, in Markdown and MDX", (_name, content) => {
    for (const format of ["markdown", "mdx"]) {
      const started = performance.now();
      const { code, message } = refusal(request(content, { format }), wide);
      expect(performance.now() - started).toBeLessThan(500);
      expect([code, message]).toEqual([
        "REQUEST_TOO_LARGE",
        expect.stringMatching(/^The request('s Markdown takes \d+% of the most| has more than \d+ [a-z])/),
      ]);
      expect(message).not.toMatch(/a\]|\[a|https/);
    }
  });

  it.each([
    ["in a component", `<Rows of={[\n${fill("{}, {}, {}, {},\n\n", 40_000)}]} />\n\nHi\n`],
    ["in a sentence", `Hi {[${fill("{},", 13_000)}]}\n`],
    ["in a template", `Hi {\`${fill("${1}", 13_000)}\`}\n`],
    ["in an export", `export const rows = [\n${fill("1, 1, 1, 1,\n\n", 40_000)}]\n\nHi\n`],
    ["below an export that seems complete", `{a}\nexport const rows = 1\n+ [\n${fill("1, 1, 1, 1,\n\n", 40_000)}]\n\nHi\n`],
    ["in an export of empty lines", `export const rows = ${fill("\n", 90_000)}[]\n\nHi\n`],
    ["that a text seems to end", `{"}"\n+ [\n${fill("{}, {}, {}, {},\n\n", 40_000)}]}\n\nHi\n`],
  ])("refuses code %s that MDX would read again and again", (_name, content) => {
    const started = performance.now();
    const { code, message } = refusal(request(content, { format: "mdx" }), wide);
    expect(performance.now() - started).toBeLessThan(500);
    expect([code, message]).toEqual(["REQUEST_TOO_LARGE", expect.stringMatching(/^The request's Markdown takes \d+%.* code in MDX/)]);
  });

  it("takes any length of code, but not of what is outside it", () => {
    const line = "Open the basket.\n\n";
    const page = (length: number) => `${fill("const a = 1;\n", 100_000).replace(/^/, "```js\n")}\`\`\`\n\n${fill(line, length)}`;
    expect(texts(page(90_000), { format: "markdown" }, wide).length).toBeGreaterThan(4_000);
    expect(refusal(request(page(101_000), { format: "markdown" }), wide).message).toMatch(/^The request has more than 100000 characters/);
  });

  const code120KB = `\`\`\`js\n${fill("const a = 1;\n", 120_000)}\`\`\`\n`;

  it.each(["markdown", "mdx"])("takes any length of code below a code block in a list, in %s", (format) => {
    const page = `1. Open it.\n\n   \`\`\`sh\n   npm start\n\n     # Wait\n   \`\`\`\n\n2. Read on.\n\n${code120KB}`;
    expect(texts(page, { format }, wide)).toEqual(["Open it.", "Read on."]);
  });

  it.each([
    ["ends with its list", "- a\n\n  ```\n  b\nc\n\n"],
    ["may have its end at other spaces", "- a\n\n  ```\n  b\n    ```\n\n"],
    ["may be the end of one beside a list's marker", "- ```\n  a\n  ```\n\n"],
  ])("counts all code below an indented block that %s", (_name, start) => {
    expect(refusal(request(start + code120KB, { format: "markdown" }), wide).message).toMatch(
      /^The request has more than 100000 characters/,
    );
  });

  it.each(["markdown", "mdx"].flatMap((format) => ["", "\n"].map((end) => [format, end] as const)))(
    "takes exactly 100,000 characters outside code blocks, and refuses one more: %s, ending in %j",
    (format, end) => {
      /** `length` characters in all: letters, then `end`. */
      const page = (length: number) => `${"a".repeat(length - end.length)}${end}`;
      expect(texts(page(100_000), { format }, wide)).toHaveLength(1);
      const { code, message } = refusal(request(page(100_001), { format }), wide);
      expect([code, message]).toEqual(["REQUEST_TOO_LARGE", expect.stringMatching(/^The request has more than 100000 characters/)]);
    },
  );

  it.each([
    ["quotes", "> "],
    ["bullets", "- "],
    ["numbers", "1. "],
    ["footnotes", "[^a]: "],
  ])("takes 32 markers of %s at the start of a line, and refuses 33", (_name, marker) => {
    for (const format of ["markdown", "mdx"]) {
      expect(texts(`${marker.repeat(32)}Hi`, { format }, wide), format).toHaveLength(1);
      const { code, message } = refusal(request(`${marker.repeat(33)}Hi`, { format }), wide);
      expect([code, message], format).toEqual([
        "REQUEST_TOO_LARGE",
        expect.stringContaining("more than 32 list, quote and footnote markers"),
      ]);
    }
  });

  it("counts the time for every target locale, because each result is read again", () => {
    const content = fill("a* ", 11_000);
    expect(texts(content, { format: "markdown" }, wide)).toHaveLength(1);
    const { code, message } = refusal(request(content, { format: "markdown", targetLocales: LOCALES }), wide);
    expect(code).toBe("REQUEST_TOO_LARGE");
    expect(message).toMatch(/for 4 target locales\..* or send fewer target locales$/);
  });

  it("doesn't read replies that would take too long, one by one or all together", { timeout: 60_000 }, async () => {
    const check = checkMarkup({ format: "markdown", definitions: new Set() });
    const segment = { id: "body:0", text: "Hello" };
    const problems = async (translation: string) =>
      (await check({ translations: [{ segment, translation }], sourceLocale: "en", targetLocale: "de-DE" })).map(({ message }) => message);
    const started = performance.now();
    expect(await problems(fill("a* ", 100_000))).toEqual([expect.stringContaining("too long to check")]);
    expect(await problems(`${"> ".repeat(1_000)}Hallo`)).toEqual([expect.stringContaining("too long to check")]);
    expect(performance.now() - started).toBeLessThan(500);
    let replies = 0;
    while ((await problems(fill("a* ", 6_000))).length === 0 && replies < 100) replies += 1;
    expect(replies).toBeGreaterThan(3);
    expect(replies).toBeLessThan(100);
  });

  it("takes a long ordinary page, with code, tables and data that hold many of the same marks", () => {
    const code = `\`\`\`js\n${fill("const a = [[1, 2], { b: '|--|' }]; // *a* <b> `c`\n", 40_000)}\`\`\`\n`;
    const table = `| Name | Use |\n| --- | --- |\n${fill("| `a[0]` | [Read](https://example.com/a) *this* |\n", 13_000)}`;
    const list = fill("- Open the **basket** and [choose](/a) a size.\n", 10_000);
    const prose = fill("Open the basket, choose a size and [pay](https://example.com/pay). It takes *one* minute.\n\n", 20_000);
    const page = `---\ntitle: Hi\n---\n\n# Shop\n\n${prose}${code}\n${table}\n${list}\n${prose}`;
    for (const format of ["markdown", "mdx"]) expect(texts(page, { format }, wide).length).toBeGreaterThan(500);
    const component = `import { Rows } from "./rows";\n\n<Rows\n  of={[\n${fill("    { name: 'Basket', price: 12 },\n", 6_000)}  ]}\n/>\n\n`;
    expect(texts(`${component}${prose}`, { format: "mdx" }, wide).length).toBeGreaterThan(200);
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
    expect(plan(request(content, { format: "catalog" })).content).toMatchObject({ texts: [{ name: "title", text: "Hi" }] });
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
    // A wildcard before the last name changes nothing; a last one means the texts at that level.
    for (const field of ["products.*.tags", "*.desk.tags"])
      expect(refusal(request(CONTENT, json(["products.*.name", field])))).toMatchObject({
        code: "INVALID_FIELDS",
        message: expect.stringContaining(`Use ${field}.** to`),
      });
    expect(code(request([[[SECRET]]], json(["*[0]"])))).toBe("INVALID_FIELDS");
    expect(texts(CONTENT, json(["products.desk.*"]))).toEqual(["Desk"]);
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
    expect(named({ "me@@home": "x" }, json(["me@@home"]))).toEqual([['["me\\u0040\\u0040home"]', "x"]]);
  });

  it("reads the right text when a field has only wildcards and positions", () => {
    expect(texts({ "a.b": ["Hi"], a: { b: ["Other"] } }, json(["*[0]"]))).toEqual(["Hi"]);
    expect(texts([{ "a.b": "Hi", c: 1 }, { d: "No" }], json(["[0].*"]))).toEqual(["Hi"]);
    expect(named({ " k": ["Hi"], "me@@home": ["You", "No"] }, json(["*[0]"]))).toEqual([
      ['[" k"][0]', "Hi"],
      ['["me\\u0040\\u0040home"][0]', "You"],
    ]);
    expect(texts({ " k": ["Hi"], l: ["Yo"] }, json(["*[0]", "**", "l.0", "l[0]"]))).toEqual(["Hi", "Yo"]);
  });

  it("refuses YAML that can't be written back, selected or not, naming where", () => {
    const yaml = (...fields: string[]) => ({ format: "yaml", fields });
    const content = `title: Hi\nmenu: !!omap\n  - a: ${SECRET}\n`;
    for (const field of ["**", "menu.**", "*.a", "menu.a", "*"]) {
      const { code, message } = refusal(request(content, yaml("title", field)));
      expect(code).toBe("INVALID_CONTENT");
      expect(message).toContain('"menu"');
      expect(message).not.toContain(SECRET);
    }
    const values = ["!!binary aGk=", "!!set {x}", "!!timestamp 2026-01-02"].map((value) => `title: Hi\nlist: [1, {menu: ${value}}]`);
    for (const value of [...values, "%YAML 1.1\n---\ntitle: Hi\nlist: [1, {menu: 2026-01-02}]"]) {
      const { code, message } = refusal(request(value, yaml("title")));
      expect([code, message]).toEqual(["INVALID_CONTENT", expect.stringContaining('"list[1].menu"')]);
      expect(texts(`---\n${value.replace(/^%.*\n---\n/, "")}\n---\n\nBody\n`, { format: "markdown" })).toEqual(["Body"]);
    }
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

  it("reads quoted wildcards as keys and positions as list items", () => {
    const content = { "*": "star", "**": "stars", constructor: SECRET, a: { "0": { constructor: SECRET } } };
    expect(texts(content, json(['["*"]', '["**"]', "*[0].*"]))).toEqual(["star", "stars"]);
    expect(texts({ x: { "*": "in", b: { constructor: SECRET } } }, json(['*["*"]']))).toEqual(["in"]);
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
      for (const field of ["seo.title", "*", "**", "tags[0]"])
        expect(code(request(content, { format, fields: [field] }))).toBe("INVALID_FIELDS");
    }
    const nested = `---\nseo: {title: ${SECRET}}\nfaq: [ok, {q: ${SECRET}}]\nyear: 2026\n---\n\nBody\n`;
    for (const field of ["seo", "faq"]) {
      const { code, message } = refusal(request(nested, { format: "markdown", fields: [field] }));
      expect([code, message]).toEqual(["INVALID_FIELDS", expect.stringContaining(`The front matter field ${field} holds nested values`)]);
    }
    expect(texts(nested, { format: "mdx", fields: ["year"] })).toEqual(["Body"]);
    const saved = { workspace: shop({ format: "markdown", fields: ["title"] }) };
    expect(texts(content, {}, saved)).toEqual(["Body", "Front"]);
    expect(texts(content, { fields: [] }, saved)).toEqual(["Body"]);
  });
});

describe("grants combined across locales, sources and projects", () => {
  const SOURCES = ["default", "mobile"].map((id) => ({ id, name: id }));
  const two = workspace({ projects: { shop: project("shop", LOCALES, { sources: SOURCES }), www: project("www", LOCALES) } });
  const reach = (grants: AccountGrant[], extra: Record<string, unknown> = {}) => {
    try {
      const planned = plan(request("Hello", { project: "shop", ...extra }), { account: account(grants), workspace: two });
      return `${planned.source}:${planned.targetLocales.join(",")}`;
    } catch (error) {
      if (error instanceof TranslationRequestError) return error.code;
      throw error;
    }
  };
  const targets = (...locales: string[]) => ({ targetLocales: locales });

  it.each<[string, AccountGrant[], Record<string, unknown>, string]>([
    [
      "grants for two locales add up",
      [grant("shop", "*", "de-DE"), grant("shop", "*", "ja-JP")],
      targets("de-DE", "ja-JP"),
      "default:de-DE,ja-JP",
    ],
    ["one granted and one not refuses both", [grant("shop", "*", "de-DE")], targets("de-DE", "ja-JP"), "TARGET_NOT_AVAILABLE"],
    [
      "a locale of another source",
      [grant("shop", "default", "de-DE"), grant("shop", "mobile", "ja-JP")],
      { source: "mobile", ...targets("de-DE") },
      "TARGET_NOT_AVAILABLE",
    ],
    [
      "a locale of the same source",
      [grant("shop", "default", "de-DE"), grant("shop", "mobile", "ja-JP")],
      { source: "mobile", ...targets("ja-JP") },
      "mobile:ja-JP",
    ],
    [
      "the default source when several fit, and its locales",
      [grant("shop", "default", "de-DE"), grant("shop", "mobile", "ja-JP")],
      targets("de-DE"),
      "default:de-DE",
    ],
    [
      "the default source when several fit, not the locales of another",
      [grant("shop", "default", "de-DE"), grant("shop", "mobile", "ja-JP")],
      targets("ja-JP"),
      "TARGET_NOT_AVAILABLE",
    ],
    ["a locale of another project", [grant("www", "*", "de-DE"), grant("shop", "*", "ja-JP")], targets("de-DE"), "TARGET_NOT_AVAILABLE"],
    ["any project, one locale", [grant("*", "*", "ja-JP")], targets("ja-JP"), "default:ja-JP"],
    ["any project, another locale", [grant("*", "*", "ja-JP")], targets("de-DE"), "TARGET_NOT_AVAILABLE"],
    [
      "a locale only another permission covers",
      [grant("shop", "*", "*", ["glossary:read"]), grant("shop", "*", "de-DE")],
      targets("ja-JP"),
      "TARGET_NOT_AVAILABLE",
    ],
    [
      "a locale with several permissions",
      [grant("shop", "*", "de-DE", ["glossary:draft", "translate"])],
      targets("de-DE"),
      "default:de-DE",
    ],
    ["every locale, spelled in any case", [grant("shop", "*", "pt-BR")], targets("PT-br"), "default:pt-BR"],
    ["the All-locales layer alone, which no target belongs to", [grant("shop", "*", "global")], targets("de-DE"), "SOURCE_NOT_AVAILABLE"],
    [
      "the All-locales layer next to a locale",
      [grant("shop", "*", "global"), grant("shop", "*", "de-DE")],
      targets("de-DE"),
      "default:de-DE",
    ],
    ["the All-locales layer named as a target", [grant("shop", "*", "*")], targets("global"), "INVALID_REQUEST"],
  ])("%s", (_name, grants, extra, expected) => expect(reach(grants, extra)).toBe(expected));

  it("doesn't reveal a source to an account that can use none of its locales", () => {
    const quiet = workspace({ projects: { shop: project("shop", LOCALES), quiet: project("quiet", ["de-DE"]) } });
    for (const locale of ["ja-JP", "global"]) {
      const answers = ["quiet", "ghost"].map((name) =>
        refusal(request("Hello", { project: name, targetLocales: ["ja-JP"] }), {
          account: account([grant("*", "*", locale)]),
          workspace: quiet,
        }),
      );
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]?.code).toBe("SOURCE_NOT_AVAILABLE");
    }
  });

  it("lists every refused target, canonical, and no granted one", () => {
    const { message } = refusal(request("Hello", { targetLocales: ["sv-se", "de-DE", "pt-pt"] }), {
      account: account([grant("shop", "*", "de-DE")]),
    });
    expect(message).toBe("This service account can't translate this content source into sv-SE, pt-PT");
  });

  it("gives empty names and names of Object.prototype the one answer for a name that doesn't exist", () => {
    for (const named of [
      { project: "" },
      { source: "" },
      ...["__proto__", "toString", "hasOwnProperty"].flatMap((n) => [{ project: n }, { source: n }]),
    ])
      expect(code(request("Hello", named))).toBe("SOURCE_NOT_AVAILABLE");
  });
});

describe("the order of the checks", () => {
  const NO_SOURCE_LOCALE = { workspace: shop({}, { sourceLocale: undefined }) };
  const DE_ONLY = { account: account([grant("shop", "*", "de-DE")]) };
  const broken = "a: b: c";

  it.each<[string, unknown, Setup | undefined, string]>([
    ["an unknown option before any other shape problem", { content: "x", targetLocales: [], bogus: 1 }, undefined, "UNKNOWN_OPTION"],
    ["the shape before the source", request("x", { targetLocales: ["de_DE"], project: "ghost" }), undefined, "INVALID_REQUEST"],
    ["the model's limits before the source", request("x", { model: { maxTokens: 1 }, project: "ghost" }), undefined, "INVALID_REQUEST"],
    ["the source before the targets", request("x", { targetLocales: ["sv-SE"], project: "ghost" }), undefined, "SOURCE_NOT_AVAILABLE"],
    ["the targets before the source locale", request("x", { targetLocales: ["sv-SE"] }), NO_SOURCE_LOCALE, "TARGET_NOT_AVAILABLE"],
    [
      "not granted before the same locale, so nothing is learned about the source's",
      request("x", { targetLocales: ["en"] }),
      DE_ONLY,
      "TARGET_NOT_AVAILABLE",
    ],
    ["the source locale before the format", request({ a: "x" }), NO_SOURCE_LOCALE, "SOURCE_LOCALE_REQUIRED"],
    ["the same locale before the format", request({ a: "x" }, { targetLocales: ["en"] }), undefined, "SAME_LOCALE"],
    ["the format before fields and syntax", request({ a: "x" }, { fields: ["a..b"], messageSyntax: "icu" }), undefined, "FORMAT_REQUIRED"],
    [
      "the syntax before the fields",
      request({ a: "x" }, { format: "json", fields: ["a..b"], messageSyntax: "icu" }),
      undefined,
      "OPTION_NOT_ALLOWED",
    ],
    ["fields not allowed before the content", request({ a: "x" }, { format: "text", fields: ["a"] }), undefined, "OPTION_NOT_ALLOWED"],
    [
      "fields not allowed before the content, in a catalog",
      request("x", { format: "catalog", fields: [] }),
      undefined,
      "OPTION_NOT_ALLOWED",
    ],
    ["a bad field before the content", request(broken, { format: "yaml", fields: ["x..y"] }), undefined, "INVALID_FIELDS"],
    ["a reserved field before the content", request(broken, { format: "yaml", fields: ["constructor"] }), undefined, "INVALID_FIELDS"],
    ["a bad field before the kind of content", request("text", { format: "json", fields: ["x..y"] }), undefined, "INVALID_FIELDS"],
    ["missing fields before unreadable YAML", request(broken, { format: "yaml" }), undefined, "FIELDS_REQUIRED"],
    ["missing fields before the kind of content", request("text", { format: "json" }), undefined, "FIELDS_REQUIRED"],
    [
      "a field to a list before nothing else to translate",
      request({ a: [1] }, { format: "json", fields: ["a"] }),
      undefined,
      "INVALID_FIELDS",
    ],
  ])("%s", (_name, body, setup, expected) => expect(code(body, setup)).toBe(expected));
});

describe("saved settings for each format", () => {
  const outcome = (content: unknown, extra: Record<string, unknown>, settings: Partial<ContentSource>): string => {
    try {
      const read = plan(request(content, extra), { workspace: shop(settings) }).content;
      return `${read.format}:${read.texts.map(({ text }) => text).join("|")}`;
    } catch (error) {
      if (error instanceof TranslationRequestError) return error.code;
      throw error;
    }
  };
  const FRONT = "---\ntitle: Front\n---\n\nBody\n";

  it.each<[string, Partial<ContentSource>, unknown, Record<string, unknown>, string]>([
    ["saved YAML fields", { format: "yaml", fields: ["title"] }, "title: Hi\nbody: No", {}, "yaml:Hi"],
    ["the same format named", { format: "yaml", fields: ["title"] }, "title: Hi\nbody: No", { format: "yaml" }, "yaml:Hi"],
    ["the same format, fields replaced", { format: "yaml", fields: ["title"] }, "title: Hi\nbody: No", { fields: ["body"] }, "yaml:No"],
    [
      "the same format, fields emptied",
      { format: "yaml", fields: ["title"] },
      "title: Hi",
      { format: "yaml", fields: [] },
      "FIELDS_REQUIRED",
    ],
    [
      "another format, the fields aren't carried over",
      { format: "yaml", fields: ["title"] },
      'title = "Hi"',
      { format: "toml" },
      "FIELDS_REQUIRED",
    ],
    [
      "another format with its own fields",
      { format: "yaml", fields: ["title"] },
      'title = "Hi"\nb = "No"',
      { format: "toml", fields: ["b"] },
      "toml:No",
    ],
    ["saved TOML fields", { format: "toml", fields: ["**"] }, 'a = "Hi"\nb = 1', {}, "toml:Hi"],
    ["saved MDX fields", { format: "mdx", fields: ["title"] }, FRONT, {}, "mdx:Body|Front"],
    ["saved MDX, Markdown asked for", { format: "mdx", fields: ["title"] }, FRONT, { format: "markdown" }, "markdown:Body"],
    ["saved Markdown, MDX asked for", { format: "markdown", fields: ["title"] }, FRONT, { format: "mdx" }, "mdx:Body"],
    ["saved Markdown, Markdown named", { format: "markdown", fields: ["title"] }, FRONT, { format: "markdown" }, "markdown:Body|Front"],
    ["saved Markdown, fields emptied", { format: "markdown", fields: ["title"] }, FRONT, { fields: [] }, "markdown:Body"],
    ["saved text", { format: "text" }, "Hi", {}, "text:Hi"],
    ["saved text, content that isn't text", { format: "text" }, { a: "Hi" }, {}, "INVALID_CONTENT"],
    ["saved text, fields sent", { format: "text" }, "Hi", { fields: ["a"] }, "OPTION_NOT_ALLOWED"],
    ["saved catalog, text", { format: "catalog" }, "Hi", {}, "INVALID_CONTENT"],
    [
      "saved catalog, JSON asked for without fields",
      { format: "catalog", messageSyntax: "icu" },
      { a: "Hi" },
      { format: "json" },
      "FIELDS_REQUIRED",
    ],
    ["saved JSON, text asked for", { format: "json", fields: ["a"] }, "Hi", { format: "text" }, "text:Hi"],
    [
      "saved format, other options only",
      { format: "json", fields: ["a"] },
      { a: "Hi", b: "No" },
      { sourceLocale: "fr", cache: "bypass" },
      "json:Hi",
    ],
  ])("%s", (_name, settings, content, extra, expected) => expect(outcome(content, extra, settings)).toBe(expected));

  it("keeps the saved message syntax for the saved catalog format named, and drops it for another", () => {
    const icu = { workspace: shop({ format: "catalog", messageSyntax: "icu" }) };
    expect(plan(request({ a: "Hi" }, { format: "catalog" }), icu).content).toMatchObject({ messageSyntax: "icu" });
    expect(code(request({ a: "Hi" }, { format: "json", messageSyntax: "icu", fields: ["**"] }), icu)).toBe("OPTION_NOT_ALLOWED");
    expect(texts("Hi", { format: "text" }, icu)).toEqual(["Hi"]);
  });
});

describe("content that is easy to get wrong", () => {
  const writeBack = (content: unknown, extra: Record<string, unknown>): unknown => {
    const { texts, write } = plan(request(content, extra)).content;
    return write(new Map(texts.map(({ id, text }) => [id, `«${text}»`])));
  };

  it("refuses more content that has nothing to translate", () => {
    const all = { fields: ["**"] };
    const cases: [string, unknown, Record<string, unknown>][] = [
      ["text", "\uFEFF\u00a0", {}],
      ["catalog", { a: {} }, {}],
      ["json", [], all],
      ["json", { a: [], b: {} }, all],
      ["json", { a: {} }, { fields: ["a.**"] }],
      ["json", { a: "  " }, { fields: ["a"] }],
      ["yaml", "- 1\n- true\n- null\n", all],
      ["yaml", "# only a comment\n", all],
      ["toml", "", all],
      ["toml", "day = 2026-01-02\nat = 10:00:00\n", { fields: ["day", "at", "**"] }],
      ["markdown", "---\ntitle: Front\n---\n", {}],
      ["markdown", "---\ntitle: Front\n---\n", { fields: [] }],
      ["markdown", "---\ntitle: 3\nflag: true\nnone:\n---\n", { fields: ["title", "flag", "none"] }],
      ["mdx", "---\ntitle: Front\n---\n", { fields: ["missing"] }],
    ];
    for (const [format, content, extra] of cases) expect(code(request(content, { format, ...extra }))).toBe("NOTHING_TO_TRANSLATE");
  });

  it("refuses content that is only the wrong kind of value", () => {
    for (const content of [1, true, "Hi"]) expect(code(request(content, { format: "json", fields: ["**"] }))).toBe("INVALID_CONTENT");
    for (const content of [null, 1, "Hi"]) expect(code(request(content, { format: "catalog" }))).toBe("INVALID_CONTENT");
  });

  it("keeps a lone surrogate, Windows line breaks and a byte order mark, where they can be written back", () => {
    expect(texts({ a: "bad \ud800 x" }, { format: "json", fields: ["**"] })).toEqual(["bad \ud800 x"]);
    expect(messages({ a: "bad \ud800 x" })).toEqual([["a", "bad \ud800 x"]]);
    expect(texts("bad \ud800", {})).toEqual(["bad \ud800"]);
    expect(texts("Hi \ud800 there\n", { format: "markdown" })).toEqual(["Hi \ud800 there"]);
    expect(writeBack({ a: "bad \ud800 x" }, { format: "json", fields: ["**"] })).toEqual({ a: "«bad \ud800 x»" });
    expect(writeBack("\uFEFFa: Hi\r\nb: There\r\n", { format: "yaml", fields: ["**"] })).toMatch(/a: «Hi»\s+b: «There»/);
    expect(writeBack('\uFEFFa = "Hi"\r\nb = "There"\r\n', { format: "toml", fields: ["**"] })).toMatch(/a = "«Hi»"\s+b = "«There»"/);
    expect(writeBack("\uFEFFHi\r\nthere", {})).toBe("\uFEFF«Hi\r\nthere»");
    expect(code(request("\uFEFF", {}))).toBe("NOTHING_TO_TRANSLATE");
  });

  it("writes every selected text back to its own place", () => {
    const cases: [string, string, Record<string, unknown>, (string | RegExp)[]][] = [
      ["yaml", "- a\n- b: c\n", { fields: ["**"] }, ["- «a»", "b: «c»"]],
      ["yaml", "Hello", { fields: ["**"] }, ["«Hello»"]],
      ["yaml", "a: Hi\n\nb:\n  - There\n  - n: 1\n", { fields: ["a", "b.**"] }, ["a: «Hi»", "- «There»", "n: 1"]],
      ["yaml", "1: One\ntrue: Yes\n", { fields: ["**"] }, [/1"?: «One»/, /true"?: «Yes»/]],
      ["yaml", "base: &b {name: Base}\nchild:\n  <<: *b\n  extra: Ex\n", { fields: ["**"] }, ["name: «Base»", "extra: «Ex»", /<<: \*\w+/]],
      ["yaml", "base: &b {name: Base}\nchild:\n  <<: *b\n  extra: Ex\n", { fields: ["child.extra"] }, ["name: Base", "extra: «Ex»"]],
      [
        "toml",
        '[[items]]\nname = "A"\n[[items]]\nname = "B"\nn = 2\n',
        { fields: ["items.*.name"] },
        ['name = "«A»"', 'name = "«B»"', "n = 2"],
      ],
      ["toml", '[[items]]\nname = "A"\n[[items]]\nname = "B"\n', { fields: ["items[1].name"] }, ['name = "A"', 'name = "«B»"']],
      ["toml", 'items = [{name = "A"}, {name = "B"}]\n', { fields: ["items.*.name"] }, ['name = "«A»"', 'name = "«B»"']],
      ["toml", '"a.b" = "x"\n[t]\n"c d" = "y"\n', { fields: ["**"] }, ['"a.b" = "«x»"', '"c d" = "«y»"']],
      ["markdown", "---\ntitle: Front\nother: Keep\n---\n", { fields: ["title"] }, ["title: «Front»", "other: Keep"]],
      ["mdx", "---\ntitle: Front\n---\n", { fields: ["title"] }, ["title: «Front»"]],
      ["markdown", "# Hi\n\nPara\n", { fields: ["title"] }, ["# «Hi»", "«Para»"]],
      ["markdown", "\uFEFF---\ntitle: Front\n---\n\nBody\n", { fields: ["title"] }, ["title: «Front»\n---\n\n«Body»\n"]],
      ["mdx", "\uFEFFBody\n\nTwo\n", {}, ["«Body»\n\n«Two»\n"]],
      ["markdown", "---\ntitle: a: b\n---\n\nBody\n", {}, ["title: a: b", "«Body»"]],
      ["mdx", "---\ntitle: a: b\n---\n\nBody\n", {}, ["title: a: b", "«Body»"]],
      [
        "markdown",
        "---\r\ntitle: Front\r\n---\r\n\r\nBody\r\nmore\r\n\r\nTwo\r\n",
        { fields: ["title"] },
        ["title: «Front»", "«Body\r\nmore»", "«Two»"],
      ],
    ];
    for (const [format, content, extra, written] of cases) {
      const output = writeBack(content, { format, ...extra });
      for (const part of written)
        expect(output).toMatch(typeof part === "string" ? new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : part);
    }
  });

  it("writes JSON back with every text where it was, whatever its key looks like", () => {
    const content = {
      "a.b": "dotted",
      a: { b: "nested" },
      "": "empty",
      'q"r': "quote",
      "me@@home": "at",
      "x[0]": ["list", { n: 1, t: "deep" }, ["inner"]],
      "*": "star",
      keep: false,
    };
    const mark = (value: unknown): unknown =>
      typeof value === "string"
        ? `«${value}»`
        : Array.isArray(value)
          ? value.map(mark)
          : typeof value === "object" && value !== null
            ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mark(inner)]))
            : value;
    expect(writeBack(content, { format: "json", fields: ["**"] })).toEqual(mark(content));
    expect(writeBack(content, { format: "json", fields: ['["a.b"]', "a.b"] })).toEqual({
      ...content,
      "a.b": "«dotted»",
      a: { b: "«nested»" },
    });
  });

  it("reads reserved key names only where they would be selected", () => {
    const reserved: unknown = JSON.parse('{"cars":{"x":{"constructor":{"n":"Deep"},"title":"Hi"}},"__proto__":3,"b":"Bye"}');
    expect(texts(reserved, { format: "json", fields: ["cars.*.*"] })).toEqual(["Hi"]);
    expect(texts(reserved, { format: "json", fields: ["b", "cars.*.title"] })).toEqual(["Bye", "Hi"]);
    expect(texts(JSON.parse('{"__proto__":["", " "],"b":"Bye"}'), { format: "json", fields: ["**"] })).toEqual(["Bye"]);
    expect(texts("---\nconstructor: Ferrari\n---\n\nHi\n", { format: "markdown" })).toEqual(["Hi"]);

    const refused: [unknown, Record<string, unknown>, string][] = [
      [{ cars: { x: { constructor: SECRET } } }, { format: "json", fields: ["cars.*.*"] }, '"cars.x.constructor"'],
      ['[a]\nprototype = "x"\n', { format: "toml", fields: ["**"] }, '"a.prototype"'],
      ["a:\n  __proto__: x\n", { format: "yaml", fields: ["a.*"] }, '"a.__proto__"'],
      [{ ["k".repeat(500)]: { constructor: SECRET } }, { format: "json", fields: ["**"] }, `"${"k".repeat(60)}…"`],
    ];
    for (const [content, extra, key] of refused) {
      const { code, message } = refusal(request(content, extra));
      expect(code).toBe("INVALID_CONTENT");
      expect(message).toContain(key);
      expect(message.length).toBeLessThan(300);
      expect(message).not.toContain(SECRET);
    }
    expect(messages(JSON.parse('{"__proto__":{"a":"x"}}'))).toEqual([["__proto__.a", "x"]]);
  });

  it("cuts a long field wherever the message about it repeats it", () => {
    const long = `${"word ".repeat(100)}*`;
    for (const [format, field] of [
      ["json", `a..${long}`],
      ["yaml", `a.**.${long}`],
      ["markdown", `a.${long}`],
    ] as const) {
      const { code, message } = refusal(request({ a: "x" }, { format, fields: [field] }));
      expect(code).toBe("INVALID_FIELDS");
      expect(message).toMatch(/^fields\[0\]: /);
      expect(message).not.toContain("word ".repeat(20));
    }
    for (const field of [`["${"word ".repeat(60)}\\q"]`, `a[${"word ".repeat(60)}]`])
      expect(refusal(request({ a: "x" }, { format: "json", fields: [field] })).message.length).toBeLessThan(130);
  });

  it("finds a collision between a dotted key and nested groups at any depth", () => {
    for (const content of [
      { a: { b: { c: SECRET } }, "a.b": { c: "" } },
      { "a.b.c": SECRET, a: { "b.c": "x" } },
      { a: { "b.c": "x" }, "a.b": { c: SECRET } },
    ]) {
      const { code, message } = refusal(request(content, { format: "catalog" }));
      expect(code).toBe("INVALID_CONTENT");
      expect(message).toContain('"a.b.c"');
      expect(message).not.toContain(SECRET);
    }
    expect(messages({ a: {}, b: "x" })).toEqual([["b", "x"]]);
  });
});

describe("hints", () => {
  const hinted = (content: unknown, extra: Record<string, unknown>, hints: Record<string, string>): [string, string | undefined][] =>
    plan(request(content, { ...extra, context: { hints } })).content.texts.map(({ name, context }) => [name, context]);
  const all = { fields: ["**"] };

  it("belong to the text at their key or path, however the path is spelled", () => {
    expect(hinted({ a: { b: "One" }, "c.d": "Two" }, { format: "catalog" }, { "a.b": "x", "c.d": "y" })).toEqual([
      ["a.b", "x"],
      ["c.d", "y"],
    ]);
    expect(hinted({ "a.b": ["One"], a: { b: ["Two"] } }, { format: "json", ...all }, { "a.b.0": "x", '["a.b"][0]': "y" })).toEqual([
      ['["a.b"][0]', "y"],
      ["a.b[0]", "x"],
    ]);
    // Both paths of a YAML alias lead to one text.
    expect(hinted("a: &a {t: Hi}\nb: [*a]\n", { format: "yaml", ...all }, { "b[0].t": "x" })).toEqual([["a.t", "x"]]);
    expect(hinted("Hi", { format: "yaml", ...all }, { ".": "x" })).toEqual([[".", "x"]]);
    const front = "---\ntitle: Hi\n'tags[0]': Odd\ntags: ['', One]\n---\n\nBody\n";
    const fields = ["title", "tags", '["tags[0]"]'];
    expect(hinted(front, { format: "markdown", fields }, { title: "x", "tags.1": "y", '["tags[0]"]': "z" })).toEqual([
      ["body:0", undefined],
      ["title", "x"],
      ["tags[1]", "y"],
      ['["tags[0]"]', "z"],
    ]);
  });

  it("may be about a text that is blank, and are cut to one line", () => {
    expect(hinted({ a: "", b: "Hi" }, { format: "catalog" }, { a: "x", b: " one\r\n\u2028two\u0085 " })).toEqual([["b", "one two"]]);
    expect(hinted({ a: "", b: "Hi" }, { format: "json", ...all }, { a: "x" })).toEqual([["b", undefined]]);
  });

  it.each<[string, unknown, Record<string, unknown>, string]>([
    ["an unknown key", { a: "Hi" }, { format: "catalog" }, "b"],
    ["a group", { a: { b: "Hi" } }, { format: "catalog" }, "a"],
    ["a text that isn't selected", { a: "Hi", b: "No" }, { format: "json", fields: ["a"] }, "b"],
    ["a list", { a: ["Hi"] }, { format: "json", ...all }, "a"],
    ["a number", { a: "Hi", b: 1 }, { format: "json", ...all }, "b"],
    ["a wildcard", { a: "Hi" }, { format: "json", ...all }, "*"],
    ["a broken path", { a: "Hi" }, { format: "json", ...all }, "a..b"],
    ["a reserved name", { a: "Hi" }, { format: "json", ...all }, "constructor"],
    ["a place that isn't there", { a: "Hi" }, { format: "json", ...all }, "x.y.z"],
    ["the body of a document", "Hi", { format: "markdown" }, "body:0"],
    ["a front matter field that isn't selected", "---\ntitle: Hi\n---\n\nHi", { format: "mdx" }, "title"],
  ])("are refused for %s", (_name, content, extra, key) => {
    const { code, message } = refusal(request(content, { ...extra, context: { hints: { [key]: SECRET } } }));
    expect([code, message]).toEqual(["INVALID_HINTS", expect.stringContaining(`"${key}"`)]);
    expect(message).not.toContain(SECRET);
  });

  it("are refused twice for one text, and when they aren't text", () => {
    const twice = { format: "json", fields: ["**"], context: { hints: { "a[0]": "x", "a.0": "y" } } };
    expect(code(request({ a: ["Hi"] }, twice))).toBe("INVALID_HINTS");
    const { code: shape, message } = refusal(request({ a: "Hi" }, { format: "catalog", context: { hints: { ["k".repeat(200)]: 1 } } }));
    expect(shape).toBe("INVALID_REQUEST");
    expect(message.length).toBeLessThan(140);
  });
});

describe("whole numbers too large to keep", () => {
  const big = "9007199254740993";

  it.each([
    ["a value", `a: Hi\nlist: [1, {n: ${big}}]`, '"list[1].n"'],
    ["a negative value", `a: Hi\nn: -${big}`, '"n"'],
    ["a value in hexadecimal", "a: Hi\nn: 0xFFFFFFFFFFFFFFFF", '"n"'],
    ["a key", "a: Hi\nb:\n  12345678901234567890: x", '"b.12345678901234567000"'],
    ["a list of its own", `- Hi\n- ${big}`, '"[1]"'],
  ])("are refused as %s in YAML, naming where", (_name, content, where) => {
    const { code, message } = refusal(request(content, { format: "yaml", fields: ["**"] }));
    expect([code, message]).toEqual(["INVALID_CONTENT", expect.stringContaining(where)]);
    expect(message).toContain("Put it in quotes");
  });

  it("are refused in TOML and in front matter that is written anew, and nowhere else", () => {
    const { code: refused, message } = refusal(request(`a = "Hi"\nn = ${big}`, { format: "toml", fields: ["a"] }));
    expect([refused, message]).toEqual(["INVALID_CONTENT", expect.stringMatching(/\(line 2\).*must be in quotes/)]);
    const page = `---\ntitle: Hi\nid: ${big}\n---\n\nBody\n`;
    expect(code(request(page, { format: "markdown", fields: ["title"] }))).toBe("INVALID_CONTENT");
    expect(texts(page, { format: "markdown", fields: ["missing"] })).toEqual(["Body"]);
    const kept = `a: Hi\nn: 9007199254740991\ns: "${big}"\n"${big}": 1.5\nf: 0.1`;
    expect(texts(kept, { format: "yaml", fields: ["a"] })).toEqual(["Hi"]);
  });
});

describe("the check on the whole translated content", () => {
  const written = (content: unknown, extra: Record<string, unknown>, from: string, to: string): unknown => {
    const { texts: all, write } = plan(request(content, extra)).content;
    return write(new Map(all.flatMap(({ id, text }): [string, string][] => (text === from ? [[id, to]] : []))));
  };
  const page = "---\ntitle: Front\n---\n\n# Head\n\nText\n\n- one\n- two\n\n| a | b |\n|---|---|\n| c | d |\n";
  const markdown = { format: "markdown", fields: ["title"] };

  it.each([
    ["Head", "Tête\nde page"],
    ["Head", "Tête #"],
    ["Text", "Un\n\ndeux"],
    ["Text", "# Titre"],
    ["Text", "```\ncode"],
    ["Text", "[x]: https://x.y"],
    ["one", "- un"],
    ["c", "c | x"],
  ])("finds that %j became %j", (from, to) => expect(written(page, markdown, from, to)).toBeUndefined());

  it("keeps odd front matter, and content whose words change alone", () => {
    expect(written(page, markdown, "Front", "a: b\n---\n# c")).toContain("title: |-\n  a: b\n  ---\n  # c\n---\n\n# Head");
    expect(written(page, markdown, "one", "**un** `x`")).toBe(page.replace("one", "**un** `x`"));
  });

  // Each half reads as plain words alone; together they would be a link, a comment, a tag or an expression.
  const halves: [string, string, string][] = [
    ["markdown", "<!--", "-->"],
    ["markdown", "<", "img src=x onerror=alert(1)>"],
    ["markdown", "[", "](javascript:alert(1))"],
    ["markdown", "![", "](https://evil.test/a.png)"],
    ["markdown", "<https://", "evil.test>"],
    ["mdx", "{", "alert(1)}"],
    ["mdx", "{/*", "*/}"],
    ["mdx", "<Evil", " />"],
  ];

  it("never turns the halves of a link, tag or expression, in two neighbouring texts, into one", async () => {
    const found = { blocked: 0, accepted: 0, refused: 0 };
    for (const [format, open, close] of halves) {
      const content = plan(request(page, { ...markdown, format })).content;
      const check = checkMarkup(content);
      for (const [first, second] of [
        ["Head", "Text"],
        ["Text", "one"],
        ["one", "two"],
        ["c", "d"],
      ]) {
        const segments = [first, second].map((text) => content.texts.find((t) => t.text === text));
        if (!segments[0] || !segments[1]) throw new Error(`no text ${first} or ${second}`);
        const translations = [
          { segment: segments[0], translation: `Un ${open}` },
          { segment: segments[1], translation: `${close} deux` },
        ];
        if ((await check({ translations, sourceLocale: "en", targetLocale: "de-DE" })).length > 0) found.blocked++;
        else {
          const out = content.write(new Map(translations.map(({ segment, translation }) => [segment.id, translation])));
          if (out === undefined) found.refused++;
          else {
            found.accepted++;
            expect(JSON.stringify(markdownAdapter.parse(String(out), `x.${format}`))).not.toMatch(/"type":"(link|image|html|mdx\w*)"/);
          }
        }
      }
    }
    // Neither line of defence may be dead weight in this test.
    expect(found.blocked).toBeGreaterThan(0);
    expect(found.accepted).toBeGreaterThan(0);
  });

  it.each([
    ["# # Head", "# Head", "T\u00eate"],
    ["# 1. Start", "1. Start", "D\u00e9but"],
    ["| # hi |\n|---|", "# hi", "salut"],
    ["| - hi |\n|---|", "- hi", "salut"],
    ["| > hi |\n|---|", "> hi", "1. salut"],
    ["- export it", "export it", "exporte"],
  ])("takes a good translation of a text that only looks like a block: %j", async (page, text, translation) => {
    for (const format of ["markdown", "mdx"]) {
      const content = plan(request(`${page}\n`, { format })).content;
      const [segment] = content.texts;
      expect(segment?.text).toBe(text);
      if (!segment) continue;
      const checked = (words: string) =>
        checkMarkup(content)({ translations: [{ segment, translation: words }], sourceLocale: "en", targetLocale: "fr-FR" });
      expect(await checked(translation), format).toEqual([]);
      expect(content.write(new Map([[segment.id, translation]])), format).toBe(`${page.replace(text, translation)}\n`);
      expect(await checked(`${translation} <b>x</b>`), format).toHaveLength(1);
    }
  });

  it("refuses a document in which a text that is fine alone means something else", async () => {
    // In a list it becomes a checkbox.
    const content = plan(request("- Hello\n", { format: "markdown" })).content;
    const [segment] = content.texts;
    if (!segment) throw new Error("a text expected");
    const translation = "[ ] Hallo";
    const translations = [{ segment, translation }];
    expect(await checkMarkup(content)({ translations, sourceLocale: "en", targetLocale: "de-DE" })).toEqual([]);
    expect(content.write(new Map([[segment.id, translation]]))).toBeUndefined();
  });

  it("finds that a backslash at the end of a cell with no space after it joins it to the next", () => {
    const table = "|a|b|\n|-|-|\n|x|y|\n";
    expect(written(table, { format: "markdown" }, "x", "x\\")).toBeUndefined();
    expect(written(table, { format: "markdown" }, "x", "x\\\\")).toBe(table.replace("x", "x\\\\"));
  });

  it("keeps data whole, whatever the translation looks like", () => {
    const odd = "a: 'b'\n- \"c\" # d\n---\n";
    expect(written("x: Hi\ny: [1, null]\n", { format: "yaml", fields: ["x"] }, "Hi", odd)).toContain("y:\n  - 1\n  - null");
    expect(written('x = "Hi"\ny = [1]\n', { format: "toml", fields: ["x"] }, "Hi", odd)).toContain("y = [ 1 ]");
    const json: unknown = JSON.parse('{"__proto__":{"n":1},"x":"Hi","10":true}');
    expect(JSON.stringify(written(json, { format: "json", fields: ["x"] }, "Hi", odd))).toBe(
      `{"10":true,"__proto__":{"n":1},"x":${JSON.stringify(odd)}}`,
    );
    const catalog: unknown = JSON.parse('{"__proto__":{"x":"Hi"},"gone":{"y":"No"},"blank":""}');
    expect(JSON.stringify(written(catalog, { format: "catalog" }, "Hi", odd))).toBe(
      `{"__proto__":{"x":${JSON.stringify(odd)}},"blank":""}`,
    );
  });
});
