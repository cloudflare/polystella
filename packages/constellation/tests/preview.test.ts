import { describe, expect, it, vi } from "vitest";

import {
  type ApprovalRequest,
  type Change,
  type Entity,
  deletionImpact,
  entityRef,
  entityScope,
  previewChanges,
  previewDigest,
} from "../src/index.js";
import { digestLines, digestOf } from "../src/digest.js";
import {
  BLOG,
  BLOG_DE,
  GLOBAL,
  SHARED_DE,
  at,
  change,
  dnt,
  inflection,
  marker,
  project,
  rule,
  summaryOf,
  term,
  workspace,
} from "./fixtures.js";

const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
];
const REQUEST: ApprovalRequest = {
  id: "r",
  by: "ada@example.com",
  at: "2026-12-01",
  note: "",
  changes: [],
  status: "pending",
  settledBy: null,
  settledAt: null,
  comment: "",
  preview: "",
};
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
    expect(diffs[0]?.removed).toMatchObject([{ list: "preferredTranslations", source: "cart", entry: "Warenkorb" }]);
    expect(diffs[0]?.added).toMatchObject([{ list: "preferredTranslations", source: "cart", entry: "Einkaufswagen" }]);
  });

  it("shows a shared edit in every source and project that uses the locale", () => {
    const diffs = previewChanges(published, [add({ kind: "dnt", value: dnt("d", SHARED_DE, "Workers") })]);
    expect(diffs.map((d) => `${d.project}:${d.source}:${d.locale}`)).toEqual([
      "blog:default:de-DE",
      "blog:mobile:de-DE",
      "www:default:de-DE",
    ]);
    expect(diffs[0]).toMatchObject({ removed: [], added: [{ list: "doNotTranslate", entry: "Workers" }] });
  });

  it("shows an off marker hiding an inherited entry, so its digest differs from no change", async () => {
    const withShared = { ...published, dnt: [dnt("d", SHARED_DE, "Workers")] };
    const off = [add({ kind: "marker", value: marker("m", BLOG, "dnt", "Workers", "off") })];
    const diffs = previewChanges(withShared, off);
    expect(diffs.map((d) => `${d.project}:${d.source}:${d.locale}`)).toEqual(["blog:default:de-DE", "blog:mobile:de-DE"]);
    expect(diffs[0]).toMatchObject({ added: [], removed: [{ list: "doNotTranslate", entry: "Workers" }] });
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
      { project: "blog", source: "mobile", locale: "de-DE", added: [], removed: [{ entry: "Korb" }] },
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
      { project: "www", source: "default", locale: "de-DE", added: [], removed: [{ entry: "Kiste" }] },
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

  it("shows a changed flag or approved translation, not only a changed first translation", () => {
    const before = { ...published, terms: [term("p-cart", BLOG_DE, "cart", "Warenkorb", { otherTranslations: ["Korb"] })] };
    const edit = (value: Partial<ReturnType<typeof term>>) => [add({ kind: "term", value: { ...before.terms[0]!, ...value } })];
    const lines = (value: Partial<ReturnType<typeof term>>) => {
      const [diff] = previewChanges(before, edit(value));
      return [diff?.removed, diff?.added];
    };
    expect(lines({ otherTranslations: ["Wagen"] })).toEqual([
      [{ list: "preferredTranslations", source: "cart", entry: { translation: ["Warenkorb", "Korb"] } }],
      [{ list: "preferredTranslations", source: "cart", entry: { translation: ["Warenkorb", "Wagen"] } }],
    ]);
    expect(lines({ ignoreCase: true })?.[1]).toEqual([
      { list: "preferredTranslations", source: "cart", entry: { translation: ["Warenkorb", "Korb"], ignoreCase: true } },
    ]);
    // Without stored rules, English's built-in ones apply either way, so they add no lines.
    expect(lines({ inflections: true })?.[1]).toEqual([
      { list: "preferredTranslations", source: "cart", entry: { translation: ["Warenkorb", "Korb"], inflections: true } },
    ]);
    expect(lines({ warnOnly: true })?.[1]).toEqual([
      { list: "preferredTranslations", source: "cart", entry: { translation: ["Warenkorb", "Korb"], warnOnly: true } },
    ]);
    const flagged = [add({ kind: "dnt", value: dnt("d", SHARED_DE, "Workers", { ignoreCase: true, inflections: true, warnOnly: false }) })];
    expect(previewChanges(published, flagged)[0]?.added[0]).toEqual({
      list: "doNotTranslate",
      entry: { term: "Workers", ignoreCase: true, inflections: true, warnOnly: false },
    });
  });

  it("fingerprints a changed flag or second translation, but not key order or a flag spelled out at its default", async () => {
    const base = { ...published, terms: [term("p-cart", BLOG_DE, "cart", "Warenkorb", { otherTranslations: ["Korb"] })] };
    const digestOf = (value: Partial<ReturnType<typeof term>>) =>
      previewDigest(base, [add({ kind: "term", value: { ...base.terms[0]!, ...value } })]);
    const same = await previewDigest(base, []);
    expect(await digestOf({ ignoreCase: true })).not.toBe(same);
    expect(await digestOf({ ignoreCase: true })).not.toBe(await digestOf({ inflections: true }));
    expect(await digestOf({ warnOnly: true })).not.toBe(await digestOf({ inflections: true }));
    expect(await digestOf({ otherTranslations: ["Wagen"] })).not.toBe(await digestOf({ otherTranslations: ["Korb"] }));
    const reordered = { id: "p-cart", scope: BLOG_DE, otherTranslations: ["Korb"], translation: "Warenkorb", source: "cart" };
    expect(await previewDigest(base, [add({ kind: "term", value: { ...reordered, inflections: true, ignoreCase: true } })])).toBe(
      await digestOf({ ignoreCase: true, inflections: true }),
    );
    expect(await digestOf({ ignoreCase: false, inflections: false, warnOnly: false })).toBe(await digestOf({}));
  });

  it("lists and fingerprints the same in every language's sort order", async () => {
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
      expect(previewChanges(published, edit).map((d) => d.project)).toEqual(["blog", "blog", "www"]);
      expect(await previewDigest(published, edit)).toBe(digest);
      // A publish works the views out one project after another, so their order can't matter either.
      expect(await digestOf(digestLines(previewChanges(published, edit)).reverse(), null)).toBe(digest);
    } finally {
      reversed.mockRestore();
    }
  });
  describe("inflection rules", () => {
    const de = inflection("de", { suffixes: [["", "er"]] });
    const en = inflection("en", { words: [["child", "children"]] });
    const ja = inflection("ja", { suffixes: [["", "たち"]] });
    const withRules = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"]) },
      terms: [term("t", BLOG_DE, "child", "Kind", { inflections: true }), term("j", at("blog", "ja-JP"), "child", "子供")],
      inflections: [de, en, ja],
    });
    const editRule = (rule: ReturnType<typeof inflection>, extra: object): Change[] => [
      {
        id: "c",
        ref: entityRef({ kind: "inflection", value: rule }),
        scope: entityScope({ kind: "inflection", value: rule }),
        before: { kind: "inflection", value: rule },
        after: { kind: "inflection", value: { ...rule, ...extra } },
        by: "a",
        at: "t",
      },
    ];

    it("shows the rule lines of an inflected locale only, as removed and added lines", () => {
      expect(previewChanges(withRules, editRule(de, { suffixes: [["", "n"]] }))).toEqual([
        {
          project: "blog",
          source: "default",
          locale: "de-DE",
          removed: [{ list: "inflectionRules", rule: { language: "de", suffix: ["", "er"] } }],
          added: [{ list: "inflectionRules", rule: { language: "de", suffix: ["", "n"] } }],
        },
      ]);
      // ja-JP's only entry has inflections off, so its rules are never used.
      expect(previewChanges(withRules, editRule(ja, { suffixes: [] }))).toEqual([]);
    });

    it("shows an emptied list's rules as removed, a replaced built-in list by what it drops, and the lines an entry gains", () => {
      expect(previewChanges(withRules, editRule(en, { words: [] }))[0]).toMatchObject({
        removed: [{ list: "inflectionRules", rule: { language: "en", words: ["child", "children"] } }],
        added: [],
      });
      expect(previewChanges(withRules, editRule(en, { suffixes: [["", "s"]] }))[0]).toMatchObject({
        removed: [
          { list: "inflectionRules", rule: { language: "en", suffix: ["", "es"] } },
          { list: "inflectionRules", rule: { language: "en", suffix: ["y", "ies"] } },
        ],
        added: [],
      });
      // Spelling out the built-in list changes nothing.
      expect(
        previewChanges(
          withRules,
          editRule(en, {
            suffixes: [
              ["", "s"],
              ["", "es"],
              ["y", "ies"],
            ],
          }),
        ),
      ).toEqual([]);
      const [diff] = previewChanges(withRules, [
        add({ kind: "term", value: term("j", at("blog", "ja-JP"), "child", "子供", { inflections: true }) }),
      ]);
      expect(diff).toMatchObject({ locale: "ja-JP", removed: [{ list: "preferredTranslations", source: "child", entry: "子供" }] });
      expect(diff?.added).toEqual([
        { list: "preferredTranslations", source: "child", entry: { translation: "子供", inflections: true } },
        { list: "inflectionRules", rule: { language: "en", suffix: ["", "es"] } },
        { list: "inflectionRules", rule: { language: "en", suffix: ["", "s"] } },
        { list: "inflectionRules", rule: { language: "en", suffix: ["y", "ies"] } },
        { list: "inflectionRules", rule: { language: "en", words: ["child", "children"] } },
        { list: "inflectionRules", rule: { language: "ja", suffix: ["", "たち"] } },
      ]);
    });

    it("fingerprints a used rule's change, and not an unused language's, or a rule line in another order", async () => {
      const digest = async (rule: ReturnType<typeof inflection>, extra: object) => previewDigest(withRules, editRule(rule, extra));
      expect(await digest(de, { suffixes: [["", "n"]] })).toMatch(/^[0-9a-f]{64}$/);
      expect(await digest(de, { suffixes: [["", "n"]] })).toBe(await digest(de, { suffixes: [["", "n"]] }));
      expect(await digest(de, { suffixes: [["", "n"]] })).not.toBe(await digest(de, { suffixes: [["", "en"]] }));
      expect(await digest(de, { suffixes: [["", "n"]] })).not.toBe(await previewDigest(withRules, []));
      // Japanese is only used by an entry with inflections off, so editing its rules leaves the approval valid.
      expect(await digest(ja, { suffixes: [] })).toBe(await previewDigest(withRules, []));
      expect(await digest(ja, { suffixes: [] })).toBe(await digest(ja, { suffixes: [["", "ら"]] }));
    });

    it("shows no rule lines for a project without a source locale, beyond its locale's own language", () => {
      const noSource = { ...withRules, projects: { blog: project("blog", ["de-DE"], { sourceLocale: undefined }) } };
      expect(previewChanges(noSource, editRule(en, { words: [] }))).toEqual([]);
      expect(previewChanges(noSource, editRule(de, { suffixes: [] }))).toHaveLength(1);
    });

    it("loses the rule lines with a deleted locale", () => {
      const blog = withRules.projects.blog!;
      const narrowed = { ...blog, locales: ["ja-JP"], sources: [{ id: "default", name: "Default" }] };
      const [diff] = previewChanges(withRules, [
        {
          id: "c",
          ref: entityRef({ kind: "project", value: blog }),
          scope: entityScope({ kind: "project", value: blog }),
          before: { kind: "project", value: blog },
          after: { kind: "project", value: narrowed },
          by: "a",
          at: "t",
        },
      ]);
      expect(diff).toMatchObject({ locale: "de-DE", added: [] });
      expect(diff?.removed).toContainEqual({ list: "inflectionRules", rule: { language: "de", suffix: ["", "er"] } });
    });
  });
});

describe("fingerprints of waiting requests", () => {
  const shared = rule("s", "voice", GLOBAL, "Be warm.");
  const german = inflection("de", { suffixes: [["", "en"]] });
  const blog = project("blog", ["de-DE", "ja-JP"], { sources: SOURCES });
  const stored = workspace({
    projects: { blog, www: project("www", ["de-DE"]), "2024": project("2024", ["ja-JP"]) },
    rules: [shared, rule("b", "voice", BLOG, "Be brief."), rule("l", "length", GLOBAL, "Short sentences.")],
    dnt: [dnt("d", GLOBAL, "Acme"), dnt("m", MOBILE_DE, "Pro", { ignoreCase: true })],
    terms: [
      term("t", BLOG_DE, "cart", "Warenkorb", { inflections: true }),
      term("k", MOBILE_DE, "cart", "Korb"),
      term("w", at("www", "de-DE"), "box", "Kiste", { otherTranslations: ["Karton"] }),
    ],
    markers: [marker("o", BLOG_DE, "dnt", "Acme", "off")],
    inflections: [german],
  });
  const narrowed = [
    change({ kind: "project", value: blog }, { kind: "project", value: { ...blog, locales: ["ja-JP"], sources: SOURCES.slice(0, 1) } }),
  ];
  const waiting = change(null, { kind: "term", value: term("n", MOBILE_DE, "order", "Bestellung") });
  const state = {
    workspace: stored,
    drafts: [waiting],
    requests: [summaryOf({ ...REQUEST, changes: [waiting] })],
    reviews: [{ ref: "term:k", reason: "changed" as const, at: "2026-12-01" }],
    sourceDelivery: [{ project: "blog", source: "default", pin: 3, fetchedAt: null, fetchedRelease: null }],
    people: [{ email: "ada@example.com", name: "Ada", grants: [{ project: "blog", source: "mobile", locale: "*" }] }],
    serviceAccounts: [],
    modelSettings: [{ scope: MOBILE_DE, settings: { maxTokens: 512 }, revision: 4 }],
  };

  // Recorded on 28 December 2026. Another value asks everyone with a waiting request to confirm it again, so never renew these.
  it.each([
    [
      "a shared rule",
      [change({ kind: "rule", value: shared }, { kind: "rule", value: { ...shared, instruction: "Be kind." } })],
      "77e09124b0f1659f2dd677a1c3a9ee79aa62a5b53a73030a675ce6c69522a821",
    ],
    [
      "inflection rules",
      [change({ kind: "inflection", value: german }, { kind: "inflection", value: { ...german, suffixes: [["", "n"]] } })],
      "f75135c8762f5d3f8738ffe62128fa7c5ba2ae5ce7a5fcbc51e014f6a228f164",
    ],
    [
      "entries of two projects",
      [waiting, change({ kind: "term", value: stored.terms[2]! }, null)],
      "d25967f6b93cbb1df32b50daadab1cd12cdff814c02d48b146b8dced1de93692",
    ],
    ["a removed locale and source", narrowed, "9440c1da50dc2036115d6a176ea5ab7abfaf458ba477300f87c484d758e676c2"],
    ["nothing", [], "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"],
  ])("never change: %s", async (_what, changes, digest) => {
    expect(await previewDigest(stored, changes, deletionImpact(state, changes))).toBe(digest);
  });
});
