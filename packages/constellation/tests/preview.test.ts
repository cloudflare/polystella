import { describe, expect, it, vi } from "vitest";

import { type Change, type Entity, entityRef, entityScope, previewChanges, previewDigest } from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, dnt, marker, project, rule, term, workspace } from "./fixtures.js";

const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
];
const MOBILE_DE = at("blog", "de-DE", "mobile");

const published = workspace({
  projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }), www: project("www", ["de-DE"]) },
  terms: [term("p-cart", BLOG_DE, "cart", "Warenkorb"), term("m-cart", MOBILE_DE, "cart", "Korb")],
});

const add = (after: Entity): Change => ({
  id: "c",
  ref: entityRef(after),
  scope: entityScope(after),
  before: null,
  after,
  by: "a",
  at: "t",
});
const drop = (before: Entity): Change => ({
  id: "c",
  ref: entityRef(before),
  scope: entityScope(before),
  before,
  after: null,
  by: "a",
  at: "t",
});

describe("previewChanges", () => {
  it("shows a project edit only in the sources that don't override it", () => {
    const diffs = previewChanges(published, [add({ kind: "term", value: term("p-cart", BLOG_DE, "cart", "Einkaufswagen") })]);
    expect(diffs.map((d) => `${d.project}:${d.source}:${d.locale}`)).toEqual(["blog:default:de-DE"]);
    expect(diffs[0]?.removed).toMatchObject([{ list: "preferredTranslations", source: "cart", entry: { translation: "Warenkorb" } }]);
    expect(diffs[0]?.added).toMatchObject([{ list: "preferredTranslations", source: "cart", entry: { translation: "Einkaufswagen" } }]);
  });

  it("shows a shared edit in every source and project that uses the locale", () => {
    const diffs = previewChanges(published, [add({ kind: "dnt", value: dnt("d", SHARED_DE, "Workers") })]);
    expect(diffs.map((d) => `${d.project}:${d.source}:${d.locale}`)).toEqual([
      "blog:default:de-DE",
      "blog:mobile:de-DE",
      "www:default:de-DE",
    ]);
    expect(diffs[0]).toMatchObject({ removed: [], added: [{ list: "doNotTranslate", entry: { term: "Workers", ignoreCase: true } }] });
  });

  it("shows an off marker hiding an inherited entry, so its digest differs from no change", async () => {
    const withShared = { ...published, dnt: [dnt("d", SHARED_DE, "Workers")] };
    const off = [add({ kind: "marker", value: marker("m", BLOG, "dnt", "Workers", "off") })];
    const diffs = previewChanges(withShared, off);
    expect(diffs.map((d) => `${d.project}:${d.source}:${d.locale}`)).toEqual(["blog:default:de-DE", "blog:mobile:de-DE"]);
    expect(diffs[0]).toMatchObject({ added: [], removed: [{ list: "doNotTranslate", entry: { term: "Workers" } }] });
    expect(await previewDigest(withShared, off)).not.toBe(await previewDigest(withShared, []));
  });

  it("lists a global rule once per source locale", () => {
    const diffs = previewChanges(published, [add({ kind: "rule", value: rule("r", "voice", GLOBAL, "Be brief.") })]);
    expect(diffs).toHaveLength(4);
    expect(diffs[0]?.added).toEqual([{ list: "styleRules", entry: { category: "voice", instruction: "Be brief." } }]);
  });

  it("shows a deleted source losing everything, and lists nothing for changes outside glossaries", () => {
    const withoutMobile = project("blog", ["de-DE", "ja-JP"], { sources: SOURCES.slice(0, 1) });
    expect(previewChanges(published, [add({ kind: "project", value: withoutMobile })])).toMatchObject([
      { project: "blog", source: "mobile", locale: "de-DE", added: [], removed: [{ entry: { translation: "Korb" } }] },
    ]);
    expect(previewChanges(published, [drop({ kind: "readme", value: { scope: GLOBAL, body: "x" } })])).toEqual([]);
  });

  it("shows a new source, a new locale and a deleted project gaining or losing lines", () => {
    const added = project("blog", ["de-DE", "ja-JP"], { sources: [...SOURCES, { id: "docs", name: "Docs" }] });
    const ws = {
      ...published,
      terms: [...published.terms, term("p-box", BLOG_DE, "box", "Karton"), term("w-box", at("www", "de-DE"), "box", "Kiste")],
    };
    expect(previewChanges(ws, [add({ kind: "project", value: added })]).map((d) => `${d.source}:${d.locale}`)).toEqual(["docs:de-DE"]);
    const moreLocales = project("blog", ["de-DE", "ja-JP", "fr-FR"], { sources: SOURCES });
    const withRule = { ...ws, rules: [rule("r", "voice", at("blog", "fr-FR"), "Be brief.")] };
    expect(previewChanges(withRule, [add({ kind: "project", value: moreLocales })]).map((d) => `${d.source}:${d.locale}`)).toEqual([
      "default:fr-FR",
    ]);
    const www = published.projects.www;
    if (!www) throw new Error("no www");
    expect(previewChanges(ws, [drop({ kind: "project", value: www })])).toMatchObject([
      { project: "www", source: "default", locale: "de-DE", added: [], removed: [{ entry: { translation: "Kiste" } }] },
    ]);
  });

  it("fingerprints the preview, so the same outcome matches and a moved inherited value doesn't", async () => {
    const base = { ...published, terms: [...published.terms, term("p-box", BLOG_DE, "box", "Karton")] };
    const edit = [add({ kind: "term", value: term("m-box", MOBILE_DE, "box", "Kiste") })];
    const digest = await previewDigest(base, edit);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const unrelated = { ...base, terms: [...base.terms, term("s", at("shared", "ja-JP"), "x", "y")] };
    expect(await previewDigest(unrelated, edit)).toBe(digest);
    const moved = { ...base, terms: base.terms.map((t) => (t.id === "p-box" ? { ...t, translation: "Schachtel" } : t)) };
    expect(await previewDigest(moved, edit)).not.toBe(digest);
  });

  it("fingerprints the same in every language's sort order", async () => {
    const edit = [
      add({ kind: "term", value: term("a", BLOG_DE, "checkout", "Kasse") }),
      add({ kind: "term", value: term("b", BLOG_DE, "dashboard", "Übersicht") }),
      add({ kind: "dnt", value: dnt("c", SHARED_DE, "Hub") }),
    ];
    const digest = await previewDigest(published, edit);
    const reversed = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, other: string) {
      return this < other ? 1 : this > other ? -1 : 0;
    });
    try {
      expect(previewChanges(published, edit).map((d) => d.project)).toEqual(["www", "blog", "blog"]);
      expect(await previewDigest(published, edit)).toBe(digest);
    } finally {
      reversed.mockRestore();
    }
  });
});
