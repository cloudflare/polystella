import { describe, expect, it } from "vitest";
import { type Change, type Entity, type Release, entityRef, entityScope } from "../../src/index.js";
import { summarizeSources } from "../../tests/app-calculation.js";
import { BLOG_DE, GLOBAL, at, inflection, project, rule, term, workspace } from "../../tests/fixtures.js";
import { glossaryDiff, glossaryLineText } from "./describe";
import { deadGrant, grantSources } from "./sources";
import { outcome, releaseLanguages } from "./summary";

const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
];
const MOBILE_DE = at("blog", "de-DE", "mobile");
const published = workspace({
  projects: {
    blog: project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: SOURCES }),
    www: project("www", ["de-DE"], { name: "Website" }),
  },
  terms: [term("p-cart", BLOG_DE, "cart", "Warenkorb")],
});
const release = (project: string, source: string, number: number): Release => ({
  project,
  source,
  number,
  locales: ["de-DE"],
  dropped: [],
  note: "",
  by: "",
  at: "",
});
// Numbers count per source: the default source is at 4, mobile at 2.
const releases: Release[] = [release("blog", "default", 4), release("blog", "mobile", 2)];
const add = (after: Entity): Change => ({
  id: "c",
  ref: entityRef(after),
  scope: entityScope(after),
  before: null,
  after,
  by: "a",
  at: "t",
});

describe("summarizeSources", () => {
  it("gives a source-only edit that source's own next release", () => {
    const summary = summarizeSources(published, [add({ kind: "term", value: term("m", MOBILE_DE, "cart", "Korb") })], releases);
    expect(summary.unchanged).toEqual(["Website"]);
    expect(summary.rows.map((r) => [r.name, r.release, r.diffs.map((d) => d.locale), r.deleted])).toEqual([
      ["Bookshop · Help center", null, [], false],
      ["Bookshop · Mobile app", { number: 3, locales: ["de-DE"], dropped: [] }, ["de-DE"], false],
    ]);
  });

  it("shows a project edit reaching every source that inherits it, each with its own release number", () => {
    const summary = summarizeSources(published, [add({ kind: "term", value: term("p-box", BLOG_DE, "box", "Karton") })], releases);
    expect(summary.rows.map((r) => [r.source, r.release, r.diffs.map((d) => d.locale)])).toEqual([
      ["default", { number: 5, locales: ["de-DE"], dropped: [] }, ["de-DE"]],
      ["mobile", { number: 3, locales: ["de-DE"], dropped: [] }, ["de-DE"]],
    ]);
  });

  it("names a one-source project by itself and marks a deleted source", () => {
    const global = summarizeSources(published, [add({ kind: "readme", value: { scope: GLOBAL, body: "Hi" } })], releases);
    expect(global.rows.map((r) => [r.name, r.release])).toEqual([
      ["Bookshop · Help center", { number: 5, locales: [], dropped: [] }],
      ["Bookshop · Mobile app", { number: 3, locales: [], dropped: [] }],
      ["Website", { number: 1, locales: [], dropped: [] }],
    ]);
    const withoutMobile = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: SOURCES.slice(0, 1) });
    const deleted = summarizeSources(published, [add({ kind: "project", value: withoutMobile })], releases);
    expect(deleted.rows.map((r) => [r.name, r.deleted])).toEqual([
      ["Bookshop · Help center", false],
      ["Bookshop · Mobile app", true],
    ]);
  });
});

describe("releaseLanguages", () => {
  it("names the locales a release dropped, next to the ones it changed, and what else it can be when it did neither", () => {
    const history: Release[] = [
      { ...release("blog", "default", 1), locales: ["de-DE", "ja-JP"] },
      { ...release("blog", "default", 2), locales: [], dropped: ["ja-JP"] },
      { ...release("blog", "default", 3), locales: ["de-DE"], dropped: ["fr-FR", "pt-PT"] },
      { ...release("blog", "default", 4), locales: [] },
    ];
    expect(history.map((r) => releaseLanguages(history, r))).toEqual([
      ["de-DE → v1", "ja-JP → v1"],
      ["drops ja-JP"],
      ["de-DE → v2", "drops fr-FR, pt-PT"],
      ["None (README or source locale only)"],
    ]);
  });

  it("reads the same dropped locales the publish dialog shows", () => {
    const withoutJa = project("blog", ["de-DE"], { name: "Bookshop", sources: SOURCES });
    const [row] = summarizeSources(published, [add({ kind: "project", value: withoutJa })], releases).rows;
    expect(row?.release?.dropped).toEqual(["ja-JP"]);
  });
});

describe("inflection rules in the publish summary", () => {
  it("shows a rules change per source and locale where an entry with inflections on uses it, in plain words", () => {
    const inflected = workspace({ ...published, terms: [term("p-cart", BLOG_DE, "cart", "Warenkorb", { inflections: true })] });
    const summary = summarizeSources(
      inflected,
      [add({ kind: "inflection", value: inflection("de", { suffixes: [["", "e"]] }) })],
      releases,
    );
    expect(summary.unchanged).toEqual(["Website"]);
    expect(
      summary.rows.map((r) => [r.name, r.release, r.diffs.map((d) => [d.locale, glossaryDiff(d).map((l) => `${l.sign} ${l.text}`)])]),
    ).toEqual([
      ["Bookshop · Help center", { number: 5, locales: ["de-DE"], dropped: [] }, [["de-DE", ["+ German (de) suffix rule: add e"]]]],
      ["Bookshop · Mobile app", { number: 3, locales: ["de-DE"], dropped: [] }, [["de-DE", ["+ German (de) suffix rule: add e"]]]],
    ]);
  });
});

describe("outcome", () => {
  it("says which locales a release changes or drops, and what else it can be when neither", () => {
    const lines = (changes: Change[]) => summarizeSources(published, changes, releases).rows.map(outcome);
    const withoutJa = project("blog", ["de-DE"], { name: "Bookshop", sources: SOURCES });
    expect(lines([add({ kind: "project", value: withoutJa })])[0]).toBe("Gets release 5: drops ja-JP");
    const both = [add({ kind: "project", value: withoutJa }), add({ kind: "term", value: term("p-box", BLOG_DE, "box", "Karton") })];
    expect(lines(both)[0]).toBe("Gets release 5: de-DE change; drops ja-JP");
    expect(lines([add({ kind: "readme", value: { scope: GLOBAL, body: "Hi" } })])[0]).toBe("Gets release 5: README or source locale only");
    const spelling = rule("spelling", "spelling", at("shared", "en"), "Use British spelling.");
    expect(lines([add({ kind: "rule", value: spelling })])).toEqual([
      "Gets release 5: README or source locale only",
      "Gets release 3: README or source locale only",
      "Gets release 1: README or source locale only",
    ]);
    expect(lines([add({ kind: "term", value: term("m", MOBILE_DE, "cart", "Korb") })])).toEqual([
      "Unchanged",
      "Gets release 3: de-DE change",
    ]);
  });

  it("says a change to a source's settings alone makes no release, and leaves its siblings unchanged", () => {
    const [help, mobile] = SOURCES;
    if (!help || !mobile) throw new Error("no sources");
    const sources = [help, { ...mobile, format: "json" as const, fields: ["**"] }];
    const edited = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources });
    const summary = summarizeSources(published, [add({ kind: "project", value: edited })], releases);
    expect(summary.rows.map((r) => [r.source, r.release, outcome(r)])).toEqual([
      ["default", null, "Unchanged"],
      ["mobile", null, "Settings only, no new release"],
    ]);
    // With a new source locale the inherited translation leaves, which does release it.
    const french = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: [help, { ...mobile, sourceLocale: "fr-FR" }] });
    expect(summarizeSources(published, [add({ kind: "project", value: french })], releases).rows.map(outcome)).toEqual([
      "Unchanged",
      "Gets release 3: de-DE change",
    ]);
  });

  it("lists a new project source locale under each source that sets its own, and leaves the ones that follow it", () => {
    const sources = [
      { id: "default", name: "Help center" },
      { id: "guides", name: "Guides", sourceLocale: "fr-FR" },
      { id: "legal", name: "Legal", sourceLocale: "en-US" },
    ];
    const english = (sourceLocale: string) => project("blog", ["de-DE"], { name: "Bookshop", sourceLocale, sources });
    const ws = workspace({ projects: { blog: english("en-GB") }, terms: [term("p-cart", BLOG_DE, "cart", "Warenkorb")] });
    const move = (sourceLocale: string) => summarizeSources(ws, [add({ kind: "project", value: english(sourceLocale) })], releases);

    const french = move("fr-CA");
    expect(french.rows.map((r) => [r.source, outcome(r), r.settings])).toEqual([
      ["default", "Gets release 5: README or source locale only", false],
      ["guides", "Gets release 1: de-DE change", false],
      ["legal", "Gets release 1: de-DE change", false],
    ]);
    expect(french.rows.map((r) => r.diffs.map((d) => [d.removed.length, d.added.length]))).toEqual([[], [[0, 1]], [[1, 0]]]);
    // Another region of the same language moves no locale, but translations into the source locale follow it.
    expect(move("en-AU").rows.map((r) => outcome(r).replace(/\d/, "N"))).toEqual(
      sources.map(() => "Gets release N: README or source locale only"),
    );
  });

  it("gives each source its own dropped locales", () => {
    const mobile = { id: "mobile", name: "Mobile app", locales: ["de-DE"] };
    const wide = workspace({
      ...published,
      projects: {
        ...published.projects,
        blog: project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: [{ id: "default", name: "Help center" }, mobile] }),
      },
    });
    const trimmed = project("blog", ["de-DE", "ja-JP"], {
      name: "Bookshop",
      sources: [{ id: "default", name: "Help center", locales: ["de-DE"] }, mobile],
    });
    const rows = summarizeSources(wide, [add({ kind: "project", value: trimmed })], releases).rows;
    expect(rows.map((r) => [r.source, r.release?.number, r.release?.dropped])).toEqual([
      ["default", 5, ["ja-JP"]],
      ["mobile", undefined, undefined],
    ]);
  });
});

describe("summarizeSources with a deleted project", () => {
  it("marks every source of the project deleted", () => {
    const blog = published.projects.blog;
    if (!blog) throw new Error("no blog");
    const gone: Entity = { kind: "project", value: blog };
    const summary = summarizeSources(published, [{ ...add(gone), before: gone, after: null }], releases);
    expect(summary.rows.map((r) => [r.project, r.source, r.deleted])).toEqual([
      ["blog", "default", true],
      ["blog", "mobile", true],
    ]);
    expect(summary.unchanged).toEqual(["Website"]);
  });
});

describe("summarizeSources with sources that change no glossary line", () => {
  it("still lists a source the publish deletes or adds", () => {
    const empty = { ...published, terms: [] };
    const withoutMobile = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: SOURCES.slice(0, 1) });
    const deleted = summarizeSources(empty, [add({ kind: "project", value: withoutMobile })], releases);
    expect(deleted.unchanged).toEqual(["Website"]);
    expect(deleted.rows.map((r) => [r.source, r.deleted, r.diffs])).toEqual([
      ["default", false, []],
      ["mobile", true, []],
    ]);
    const withDocs = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: [...SOURCES, { id: "docs", name: "Docs" }] });
    const added = summarizeSources(empty, [add({ kind: "project", value: withDocs })], releases);
    expect(added.rows.map((r) => r.source)).toEqual(["default", "mobile", "docs"]);
    // A rename alone changes no source list and no glossary, so the project stays unchanged.
    const renamed = project("blog", ["de-DE", "ja-JP"], { name: "Books", sources: SOURCES });
    expect(summarizeSources(empty, [add({ kind: "project", value: renamed })], releases).unchanged).toEqual(["Books", "Website"]);
  });
});

describe("glossary lines", () => {
  it("reads like the entries people edit", () => {
    expect(glossaryLineText({ list: "doNotTranslate", entry: "Workers" })).toBe("Don't translate “Workers”");
    expect(glossaryLineText({ list: "doNotTranslate", entry: { term: "KV", ignoreCase: true } })).toBe(
      "Don't translate “KV” (ignore capitalisation)",
    );
    expect(glossaryLineText({ list: "preferredTranslations", source: "cart", entry: { translation: "Korb", inflections: true } })).toBe(
      "“cart” → “Korb” (other forms)",
    );
    // Every approved translation and every flag that differs from its default is shown, not just the first.
    expect(
      glossaryLineText({
        list: "preferredTranslations",
        source: "cart",
        entry: { translation: ["Korb", "Warenkorb"], ignoreCase: true, inflections: true, warnOnly: false },
      }),
    ).toBe("“cart” → “Korb / Warenkorb” (ignore capitalisation, other forms, retries)");
    expect(glossaryLineText({ list: "doNotTranslate", entry: { term: "KV", warnOnly: true } })).toBe("Don't translate “KV” (warn only)");
    expect(glossaryLineText({ list: "styleRules", entry: { category: "tone", instruction: "Short.", when: { pattern: "^A" } } })).toBe(
      "[tone] Short. (when text matches /^A/)",
    );
    expect(glossaryLineText({ list: "inflectionRules", rule: { language: "pt", suffix: ["ão", "ões"] } })).toBe(
      "Portuguese (pt) suffix rule: ão → ões",
    );
    expect(glossaryLineText({ list: "inflectionRules", rule: { language: "es", suffix: ["", "s"] } })).toBe(
      "Spanish (es) suffix rule: add s",
    );
    expect(glossaryLineText({ list: "inflectionRules", rule: { language: "en", words: ["child", "children"] } })).toBe(
      "English (en) whole-word rule: child, children",
    );
    expect(
      glossaryDiff({
        project: "blog",
        source: "mobile",
        locale: "de-DE",
        removed: [{ list: "preferredTranslations", source: "cart", entry: "Warenkorb" }],
        added: [{ list: "styleRules", entry: { category: "tone", instruction: "Short.", when: { terms: ["a", "b"] } } }],
      }),
    ).toEqual([
      { sign: "-", text: "“cart” → “Warenkorb”" },
      { sign: "+", text: "[tone] Short. (when text contains a, b)" },
    ]);
  });
});

describe("grant helpers", () => {
  it("offers sources only for one project, and spots grants left over from deleted sources", () => {
    expect(grantSources(published.projects, "blog").map((s) => s.id)).toEqual(["default", "mobile"]);
    expect(grantSources(published.projects, "*")).toEqual([]);
    expect(grantSources(published.projects, "shared")).toEqual([]);
    expect(grantSources(published.projects, "ghost")).toEqual([]);
    const retired = [{ project: "blog", source: "old" }];
    expect(deadGrant({ project: "blog", source: "old", locale: "*" }, retired)).toBe("Deleted source: covers nothing");
    expect(deadGrant({ project: "www", source: "old", locale: "*" }, retired)).toBeNull();
    expect(deadGrant({ project: "blog", source: "*", locale: "*" }, retired)).toBeNull();
    const deletedBlog = [{ project: "blog", source: "default" }];
    expect(deadGrant({ project: "blog", source: "*", locale: "*" }, deletedBlog)).toBe("Deleted project: covers nothing");
    expect(deadGrant({ project: "*", source: "*", locale: "*" }, deletedBlog)).toBeNull();
    const legacy = { project: "blog", locale: "*" } as unknown as Parameters<typeof deadGrant>[0];
    expect(deadGrant(legacy, [])).toBe("No valid source: covers nothing");
    expect(deadGrant({ project: "blog", source: "all", locale: "*" }, [])).toBe("No valid source: covers nothing");
    // A one-source project still offers its source, since a grant for it is narrower than source "*".
    expect(grantSources(published.projects, "www").map((s) => s.id)).toEqual(["default"]);
  });
});
