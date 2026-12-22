import { validateGlossary } from "@cloudflare/polystella-core";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { buildBundle, polystellaYaml } from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, dnt, rule, term, workspace } from "./fixtures.js";

const ws = workspace({
  rules: [
    rule("r1", "voice", GLOBAL, 'Be friendly.\n\n- Say "you"\n- No: jargon #1'),
    rule("r2", "plans", BLOG, "Keep plan names.", { send: "contains", terms: ["Pro", "true"] }),
  ],
  dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", GLOBAL, "null", { ignoreCase: true })],
  terms: [term("t1", SHARED_DE, "yes", "ja"), term("t2", BLOG_DE, "data center", "Rechenzentrum", { warning: "Not RZ" })],
});
const releases = [{ project: "blog", source: "default", number: 4, locales: ["de-DE", "ja-JP"], dropped: [], note: "", by: "", at: "" }];

describe("polystellaYaml", () => {
  it("writes YAML that parses back to the exact glossary, YAML keywords included", () => {
    const file = polystellaYaml.export?.({ workspace: ws, releases, project: "blog", locale: "de-DE" });
    expect(file?.name).toBe("blog-de-DE.yaml");
    expect(parse(file?.content ?? "")).toEqual(buildBundle(ws, releases, "blog", "default", 4).locales["de-DE"]);
    expect(file?.content.startsWith("# blog release 4, de-DE\n")).toBe(true);
  });

  it("exports the highest release of the requested project only, whatever the order", () => {
    const release = (project: string, number: number) => ({
      project,
      source: "default",
      number,
      locales: ["de-DE"],
      dropped: [],
      note: "",
      by: "",
      at: "",
    });
    const many = [release("blog", 2), release("www", 9), release("blog", 5), release("blog", 1)];
    const file = polystellaYaml.export?.({ workspace: ws, releases: many, project: "blog", locale: "de-DE" });
    expect(file?.content.startsWith("# blog release 5, de-DE\n")).toBe(true);
  });

  it("writes PolyStella's flags and several translations, and core accepts them", () => {
    const flagged = workspace({
      dnt: [
        dnt("d1", GLOBAL, "Worker", { ignoreCase: true, inflections: true }),
        dnt("d2", GLOBAL, "API", { warnOnly: true }),
        dnt("d3", GLOBAL, "Pages"),
      ],
      terms: [
        term("t1", SHARED_DE, "zone", "Zone", { ignoreCase: true }),
        term("t2", SHARED_DE, "Bot", "Bot", { inflections: true, warnOnly: false }),
        term("t3", SHARED_DE, "edge", "Rand", { otherTranslations: ["Kante", "Rand"] }),
      ],
    });
    const file = polystellaYaml.export?.({ workspace: flagged, releases, project: "blog", locale: "de-DE" });
    const parsed = parse(file?.content ?? "");
    expect(parsed.doNotTranslate).toEqual([
      { term: "Worker", ignoreCase: true, inflections: true },
      { term: "API", warnOnly: true },
      "Pages",
    ]);
    expect(parsed.preferredTranslations).toEqual({
      zone: { translation: "Zone", ignoreCase: true },
      Bot: { translation: "Bot", inflections: true, warnOnly: false },
      edge: { translation: ["Rand", "Kante"] },
    });
    const glossary = validateGlossary(parsed, "export");
    expect(glossary.doNotTranslate).toEqual(expect.arrayContaining(parsed.doNotTranslate));
    expect(glossary.preferredTranslations).toEqual(parsed.preferredTranslations);
  });

  it("writes empty lists inline", () => {
    const file = polystellaYaml.export?.({ workspace: workspace(), releases: [], project: "www", locale: "de-DE" });
    expect(parse(file?.content ?? "")).toEqual({ version: "0", doNotTranslate: [], preferredTranslations: {}, styleRules: [] });
  });
});

describe("polystellaYaml with YAML-special text", () => {
  const nasty: Record<string, string> = {
    "leading dash": "- not a list item",
    "colon space": "key: value",
    "trailing colon": "ends with:",
    hash: "# not a comment",
    "inline hash": "a #b",
    "single quote": "it's",
    "double quote": 'say "hi"',
    "both quotes": `'"`,
    newlines: "line one\nline two\n\nline four\n",
    "carriage return": "a\r\nb",
    tab: "a\tb",
    unicode: "Größe — 日本語 ✓",
    emoji: "👍🏽 family 👨‍👩‍👧",
    "line separator": "a\u2028b\u2029c",
    "next line": "a\u0085b",
    backslashes: "C:\\path\\to\\ \\n \\u0041",
    "yaml tokens": "&anchor *alias !tag |  > %dir ? { [ ] } , @ `",
    "document markers": "---\n...",
    keywords: "yes",
    null: "null",
    numbers: "0x1F",
    octal: "0o17",
    float: "1e3",
    "leading space": "  padded  ",
    empty: "",
    control: "a\u0001b",
    bom: "\uFEFFbom",
    delete: "a\u007fb",
    "c1 control": "a\u0090b",
    "no-break space": "a\u00a0b",
  };

  const render = (value: string) => {
    const ws = workspace({
      rules: [
        rule("r1", "voice", GLOBAL, value, { category: value }),
        rule("r2", "plans", BLOG, "x", { send: "contains", terms: [value, "ok"] }),
        rule("r3", "nums", BLOG, "y", { send: "matches", pattern: value }),
      ],
      dnt: [dnt("d1", GLOBAL, `${value}x`), dnt("d2", GLOBAL, `${value}y`, { ignoreCase: true })],
      terms: [term("t1", BLOG_DE, `${value}z`, value)],
    });
    const file = polystellaYaml.export?.({ workspace: ws, releases: [], project: "blog", locale: "de-DE" });
    return { ws, content: file?.content ?? "" };
  };

  for (const [name, value] of Object.entries(nasty)) {
    it(`round-trips ${name}`, () => {
      const { ws: w, content } = render(value);
      expect(parse(content)).toEqual(buildBundle(w, [], "blog", "default", 0).locales["de-DE"]);
    });
  }

  it("round-trips keys that look like YAML syntax", () => {
    const sources = ["- x", "a: b", "#c", '"q"', "yes", "null", "~", "? k", "{a}", "[a]", "a\nb", "é", "x".repeat(500)];
    const ws = workspace({ terms: sources.map((s, i) => term(`t${i}`, BLOG_DE, s, `v${i}`)) });
    const file = polystellaYaml.export?.({ workspace: ws, releases: [], project: "blog", locale: "de-DE" });
    expect(parse(file?.content ?? "")).toEqual(buildBundle(ws, [], "blog", "default", 0).locales["de-DE"]);
  });

  it("round-trips a lone surrogate", () => {
    const { ws: w, content } = render("a\ud800b");
    expect(parse(content)).toEqual(buildBundle(w, [], "blog", "default", 0).locales["de-DE"]);
  });

  it("escapes characters strict YAML parsers refuse or read as line breaks", () => {
    for (const value of ["a\u007fb", "a\u0090b", "a\u0085b", "a\u2028b", "a\uffffb"]) {
      expect(render(value).content).not.toMatch(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/);
    }
  });

  it("keeps the comment header on one line", () => {
    const { content } = render("x");
    expect(content.split("\n")[0]).toBe("# blog release 0, de-DE");
  });

  it("refuses to export a project or locale the bundle doesn't have", () => {
    expect(() => polystellaYaml.export?.({ workspace: workspace(), releases: [], project: "www", locale: "ja-JP" })).toThrow(
      /www doesn't use ja-JP/,
    );
    expect(() => polystellaYaml.export?.({ workspace: workspace(), releases: [], project: "nope", locale: "de-DE" })).toThrow(/nope/);
  });
});
