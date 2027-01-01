import { parseGlossaryBundle, selectGlossaryForText } from "@cloudflare/polystella-core";
import { hashGlossary, loadGlossaries } from "@cloudflare/polystella-core/cli/glossary";
import { describe, expect, it, vi } from "vitest";

import {
  ALL_SOURCES,
  type Change,
  type ContentSource,
  type Entity,
  type Release,
  applyChanges,
  buildBundle,
  buildDefaultLocales,
  changedSources,
  latestRelease,
  localeGlossary,
  localeVersion,
  nextReleases,
  planReleases,
  previewChanges,
  releaseLabel,
  sourceLabel,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, change, dnt, inflection, marker, rule, project, term, workspace } from "./fixtures.js";

const publish = (before: ReturnType<typeof workspace>, changes: Change[]) => planReleases(before, applyChanges(before, changes), changes);

describe("planReleases", () => {
  it("sends a global change to every project and locale", () => {
    const plans = publish(workspace(), [change(null, { kind: "rule", value: rule("r", "r", GLOBAL, "x") })]);
    expect(plans).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
      { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
  });

  it("skips projects that switched the list off, and moves no locale a project override hides", () => {
    const base = workspace({
      projects: {
        blog: project("blog", ["de-DE"]),
        www: project("www", ["de-DE"], { useShared: { rules: true, dnt: false, terms: true } }),
      },
      markers: [marker("b1", BLOG_DE, "dnt", "Workers", "off")],
    });
    // Blog's German hides the entry, but translations into its source locale use it.
    expect(publish(base, [change(null, { kind: "dnt", value: dnt("g1", GLOBAL, "Workers") })])).toEqual([
      { project: "blog", source: "default", locales: [], dropped: [] },
    ]);
  });

  it("releases README-only changes without moving any language", () => {
    const plans = publish(workspace(), [change(null, { kind: "readme", value: { scope: SHARED_DE, body: "Hi" } })]);
    expect(plans).toEqual([
      { project: "blog", source: "default", locales: [], dropped: [] },
      { project: "www", source: "default", locales: [], dropped: [] },
    ]);
  });

  describe("for what only translation requests use", () => {
    const ENGLISH = at("shared", "en-GB");
    const blog = project("blog", ["de-DE", "ja-JP"], { sourceLocale: "en-GB" });
    const before = workspace({
      projects: { blog, www: project("www", ["de-DE"], { sourceLocale: "fr-FR" }) },
      dnt: [dnt("d", ENGLISH, "Worker", { inflections: true })],
      terms: [term("t", BLOG_DE, "cart", "Warenkorb")],
      inflections: [inflection("en", { suffixes: [["", "s"]] })],
    });
    const meta = { note: "", by: "inger", at: "" };
    const first = nextReleases([], [{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] }], meta);
    const moved = [{ project: "blog", source: "default", locales: [], dropped: [] }];
    const spelling = change(null, { kind: "rule", value: rule("s", "spelling", ENGLISH, "Use British spelling.") });
    const region = change({ kind: "project", value: blog }, { kind: "project", value: { ...blog, sourceLocale: "en-AU" } });
    const words = change(
      { kind: "inflection", value: inflection("en", { suffixes: [["", "s"]] }) },
      { kind: "inflection", value: inflection("en", { suffixes: [["", "es"]] }) },
    );

    it.each([
      ["a rule for the source locale", spelling],
      ["a new source locale", region],
      ["an inflection rule an entry for the source locale uses", words],
    ])("releases %s, and keeps every locale's version and glossary", (_, edit) => {
      const plans = publish(before, [edit]);
      expect(plans).toEqual(moved);
      const releases = [...first, ...nextReleases(first, plans, meta)];
      const after = applyChanges(before, [edit]);
      const [old, now] = [buildBundle(before, releases, "blog", "default", 1), buildBundle(after, releases, "blog", "default", 2)];
      expect(now.release).toBe(2);
      expect(JSON.stringify(now.locales)).toBe(JSON.stringify(old.locales));
      expect(now.locales["de-DE"]?.version).toBe("1");
    });

    it("releases a source's own source locale for that source alone, with the new locale in its second file", () => {
      const sources = (guides: string) => [
        { id: "default", name: "Default" },
        { id: "guides", name: "Guides", sourceLocale: guides },
      ];
      const written = (guides: string) => project("blog", ["de-DE", "ja-JP"], { sourceLocale: "en-GB", sources: sources(guides) });
      const [own, edited] = [written("fr-FR"), written("it-IT")];
      const [old, now] = [workspace({ projects: { blog: own } }), workspace({ projects: { blog: edited } })];
      const edit = change({ kind: "project", value: own }, { kind: "project", value: edited });
      expect(publish(old, [edit])).toEqual([{ project: "blog", source: "guides", locales: [], dropped: [] }]);
      const releases = nextReleases([], [{ project: "blog", source: "guides", locales: ["de-DE", "ja-JP"], dropped: [] }], meta);
      const next = [...releases, ...nextReleases(releases, publish(old, [edit]), meta)];
      expect(JSON.stringify(buildBundle(now, next, "blog", "guides", 2).locales)).toBe(
        JSON.stringify(buildBundle(old, next, "blog", "guides", 1).locales),
      );
      expect(buildDefaultLocales(old, "blog", "guides", 1).sourceLocale).toBe("fr-FR");
      expect(buildDefaultLocales(now, "blog", "guides", 2)).toMatchObject({ sourceLocale: "it-IT" });
      expect(Object.keys(buildDefaultLocales(now, "blog", "guides", 2).locales).sort()).toEqual(["en-GB", "it-IT"]);
      // The other source is still written in the project's language.
      expect(buildDefaultLocales(now, "blog", "default", 2).sourceLocale).toBe("en-GB");
    });

    it("releases nothing for an edit elsewhere, or a preferred translation into the source locale", () => {
      const elsewhere = change(null, { kind: "term", value: term("w", at("www", "de-DE"), "panier", "Korb") });
      expect(publish(before, [elsewhere])).toEqual([{ project: "www", source: "default", locales: ["de-DE"], dropped: [] }]);
      expect(publish(before, [change(null, { kind: "term", value: term("e", ENGLISH, "basket", "trolley") })])).toEqual([]);
      expect(publish(before, [change(null, { kind: "rule", value: rule("p", "p", at("shared", "pt-BR"), "Hi") })])).toEqual([]);
    });
  });

  it("counts a locale the project just added", () => {
    const before = workspace({ projects: { blog: project("blog", ["de-DE"]) } });
    const plans = publish(before, [
      change({ kind: "project", value: project("blog", ["de-DE"]) }, { kind: "project", value: project("blog", ["de-DE", "ja-JP"]) }),
    ]);
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"], dropped: [] }]);
  });
});

describe("versions and bundles", () => {
  const releases: Release[] = [
    {
      project: "blog",
      source: "default",
      number: 1,
      locales: ["de-DE", "ja-JP"],
      dropped: [],
      note: "Initial import",
      by: "inger",
      at: "",
    },
    { project: "blog", source: "default", number: 2, locales: [], dropped: [], note: "README", by: "inger", at: "" },
    { project: "blog", source: "default", number: 3, locales: ["de-DE"], dropped: [], note: "", by: "roberta", at: "" },
    { project: "www", source: "default", number: 1, locales: ["de-DE"], dropped: [], note: "", by: "inger", at: "" },
  ];

  it("counts each language's own releases per source", () => {
    expect(localeVersion(releases, "blog", "default", "de-DE")).toBe(2);
    expect(localeVersion(releases, "blog", "default", "ja-JP")).toBe(1);
    expect(localeVersion(releases, "blog", "default", "de-DE", 2)).toBe(1);
    expect(
      nextReleases(releases, [{ project: "blog", source: "default", locales: ["ja-JP"], dropped: [] }], { note: "n", by: "b", at: "t" })[0]
        ?.number,
    ).toBe(4);
  });

  it("builds one bundle with every project locale", () => {
    const ws = workspace({
      rules: [
        rule("r1", "voice", GLOBAL, "Be friendly."),
        rule("r2", "plans", BLOG, "Keep plan names.", { send: "contains", terms: ["Pro"] }),
        rule("r3", "numbers", SHARED_DE, "Decimal comma.", { send: "matches", pattern: "\\d" }),
      ],
      dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", GLOBAL, "API", { ignoreCase: true }), dnt("d3", GLOBAL, "data center")],
      terms: [term("t1", SHARED_DE, "data center", "Rechenzentrum")],
    });
    const bundle = buildBundle(ws, releases, "blog", "default", 3);
    expect(Object.keys(bundle.locales)).toEqual(["de-DE", "ja-JP"]);
    expect(bundle.locales["de-DE"]).toEqual({
      version: "2",
      doNotTranslate: ["Workers", { term: "API", ignoreCase: true }],
      preferredTranslations: { "data center": "Rechenzentrum" },
      styleRules: [
        { category: "voice", instruction: "Be friendly." },
        { category: "plans", instruction: "Keep plan names.", when: { terms: ["Pro"] } },
        { category: "numbers", instruction: "Decimal comma.", when: { pattern: "\\d" } },
      ],
    });
    expect(bundle.locales["ja-JP"]?.version).toBe("1");
    expect(bundle.locales["ja-JP"]?.doNotTranslate).toContain("data center");

    // PolyStella builds load this exact shape, so it must pass their parser unchanged.
    const parsed = parseGlossaryBundle(JSON.parse(JSON.stringify(bundle)), "bundle");
    expect(parsed.project).toBe("blog");
    expect(parsed.release).toBe(3);
    const { doNotTranslate = [], ...rest } = bundle.locales["de-DE"] ?? {};
    // The parser sorts Do not translate entries; nothing else changes.
    expect(parsed.locales["de-DE"]).toEqual({ ...rest, notes: "", doNotTranslate: expect.arrayContaining(doNotTranslate) });
    expect(parsed.locales["de-DE"]?.doNotTranslate).toHaveLength(doNotTranslate.length);
  });
});

describe("content sources in their bundles", () => {
  const sources = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
  ];
  const twoSources = (extra: Partial<ReturnType<typeof workspace>> = {}) =>
    workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources }), www: project("www", ["de-DE"], { sources }) },
      rules: [rule("g", "voice", GLOBAL, "Be friendly.")],
      ...extra,
    });

  it("serves the default source's view: its own layers count, other sources' don't", () => {
    const ws = twoSources({
      terms: [
        term("project", BLOG_DE, "basket", "Warenkorb"),
        term("mobile", at("blog", "de-DE", "mobile"), "basket", "Korb"),
        term("help", at("blog", "de-DE", "default"), "checkout", "Kasse"),
      ],
    });
    const bundle = buildBundle(ws, [], "blog", "default", 1);
    expect(Object.keys(bundle.locales)).toEqual(["de-DE", "ja-JP"]);
    expect(bundle.locales["de-DE"]?.preferredTranslations).toEqual({
      basket: "Warenkorb",
      checkout: "Kasse",
    });
    expect(bundle).toMatchObject({ project: "blog", source: "default" });
  });

  it("carries the default source's locales when it narrows them", () => {
    const narrowed = [{ id: "default", name: "Default", locales: ["ja-JP"] }];
    const ws = workspace({ projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: narrowed }) } });
    expect(Object.keys(buildBundle(ws, [], "blog", "default", 1).locales)).toEqual(["ja-JP"]);
  });

  it("applies a source's DNT off markers and preferred translations to that source only", () => {
    const ws = twoSources({
      dnt: [dnt("d", BLOG, "Workers"), dnt("k", BLOG, "Pages")],
      markers: [marker("rm", at("blog", "de-DE", "mobile"), "dnt", "Workers", "off")],
      terms: [term("t", at("blog", "de-DE", "default"), "Pages", "Seiten")],
    });
    const view = (source: string) => {
      const g = localeGlossary(ws, "blog", "de-DE", source);
      return [g.doNotTranslate.map((e) => (typeof e === "string" ? e : e.term)).sort(), Object.keys(g.preferredTranslations)];
    };
    expect(view("mobile")).toEqual([["Pages"], []]);
    // A preferred translation beats the same word's DNT entry, but only in the source that has it.
    expect(view("default")).toEqual([["Workers"], ["Pages"]]);
    expect(Object.keys(buildBundle(ws, [], "blog", "default", 1).locales["de-DE"]?.preferredTranslations ?? {})).toEqual(["Pages"]);
  });

  it("gives a one-source project the same bundle as its project-wide view", () => {
    const ws = workspace({
      rules: [rule("g", "voice", GLOBAL, "Be friendly."), rule("b", "voice", BLOG, "Be casual.")],
      dnt: [dnt("d", GLOBAL, "Workers")],
      markers: [marker("rm", BLOG_DE, "dnt", "Workers", "off")],
      terms: [term("t", BLOG_DE, "edge", "Rand")],
    });
    for (const locale of ["de-DE", "ja-JP"]) {
      expect(buildBundle(ws, [], "blog", "default", 1).locales[locale]).toEqual({
        version: "0",
        ...localeGlossary(ws, "blog", locale, ALL_SOURCES),
      });
    }
  });

  it("releases only the source whose output an edit changes", () => {
    const base = twoSources();
    const mobileRule: Entity = { kind: "rule", value: rule("m", "voice", at("blog", "de-DE", "mobile"), "Be brief.") };
    expect(publish(base, [change(null, mobileRule)])).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] }]);
    const helpRule: Entity = { kind: "rule", value: rule("h", "voice", at("blog", "global", "default"), "Explain.") };
    expect(publish(base, [change(null, helpRule)])).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
    ]);
    const mobileReadme: Entity = { kind: "readme", value: { scope: at("blog", "global", "mobile"), body: "Notes" } };
    expect(publish(base, [change(null, mobileReadme)])).toEqual([{ project: "blog", source: "mobile", locales: [], dropped: [] }]);
  });

  it("changedSources reports each source whose output changes, with its locales", () => {
    const base = twoSources();
    const changed = (entity: Entity) => changedSources(base, applyChanges(base, [change(null, entity)]));
    expect(changed({ kind: "rule", value: rule("m", "voice", at("blog", "de-DE", "mobile"), "Be brief.") })).toEqual([
      { project: "blog", source: "mobile", locales: ["de-DE"] },
    ]);
    expect(changed({ kind: "rule", value: rule("p", "voice", BLOG, "Be casual.") })).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"] },
      { project: "blog", source: "mobile", locales: ["de-DE"] },
    ]);
    const casual = applyChanges(base, [change(null, { kind: "rule", value: rule("p", "voice", BLOG, "Be casual.") })]);
    expect(changedSources(base, casual, "mobile")).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE"] }]);
    // A locale the source starts using counts as changed.
    const wider = [
      { id: "default", name: "Help center" },
      { id: "mobile", name: "Mobile app", locales: ["de-DE", "ja-JP"] },
    ];
    expect(changed({ kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: wider }) })).toEqual([
      { project: "blog", source: "mobile", locales: ["ja-JP"] },
    ]);
    // So do a locale it stops using and a deleted source; the default source's release is unaffected.
    const wide = workspace({ ...base, projects: { ...base.projects, blog: project("blog", ["de-DE", "ja-JP"], { sources: wider }) } });
    const narrowed = applyChanges(wide, [change(null, { kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources }) })]);
    expect(changedSources(wide, narrowed)).toEqual([{ project: "blog", source: "mobile", locales: ["ja-JP"] }]);
    const deleted = applyChanges(wide, [
      change(null, { kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources: [{ id: "default", name: "Help center" }] }) }),
    ]);
    expect(changedSources(wide, deleted)).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE", "ja-JP"] }]);
    expect(planReleases(wide, deleted, [])).toEqual([]);
  });

  it("numbers releases and counts locale versions per source", () => {
    const meta = { note: "", by: "inger", at: "" };
    const first = nextReleases(
      [],
      [
        { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
        { project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] },
      ],
      meta,
    );
    const second = nextReleases(first, [{ project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] }], meta);
    const all = [...first, ...second];
    expect(second.map((r) => [r.source, r.number])).toEqual([["mobile", 2]]);
    expect(latestRelease(all, "blog", "default")).toBe(1);
    expect(latestRelease(all, "blog", "mobile")).toBe(2);
    expect(latestRelease(all, "www", "mobile")).toBe(0);
    expect(localeVersion(all, "blog", "mobile", "de-DE")).toBe(2);
    expect(localeVersion(all, "blog", "default", "de-DE")).toBe(1);
    expect(localeVersion(all, "blog", "mobile", "de-DE", 1)).toBe(1);
  });

  it("builds each source's bundle with its own locales, versions and glossary", () => {
    const ws = twoSources({ terms: [term("m", at("blog", "de-DE", "mobile"), "basket", "Korb")] });
    const releases = [
      { project: "blog", source: "default", number: 1, locales: ["de-DE", "ja-JP"], dropped: [], note: "", by: "", at: "" },
      { project: "blog", source: "mobile", number: 1, locales: ["de-DE"], dropped: [], note: "", by: "", at: "" },
      { project: "blog", source: "mobile", number: 2, locales: ["de-DE"], dropped: [], note: "", by: "", at: "" },
    ];
    const mobile = buildBundle(ws, releases, "blog", "mobile", 2);
    expect(mobile).toMatchObject({ project: "blog", source: "mobile", release: 2 });
    expect(Object.keys(mobile.locales)).toEqual(["de-DE"]);
    expect(mobile.locales["de-DE"]?.version).toBe("2");
    expect(mobile.locales["de-DE"]?.preferredTranslations).toEqual({
      basket: "Korb",
    });
    expect(buildBundle(ws, releases, "blog", "default", 1).locales["de-DE"]?.version).toBe("1");
    expect(buildBundle(ws, releases, "blog", "nope", 1).locales).toEqual({});
  });

  it("releases a source whose README changes, and every source for a project or shared README", () => {
    const base = twoSources();
    const readme = (scope: typeof BLOG) => publish(base, [change(null, { kind: "readme", value: { scope, body: "Hi" } })]);
    expect(readme(BLOG)).toEqual([
      { project: "blog", source: "default", locales: [], dropped: [] },
      { project: "blog", source: "mobile", locales: [], dropped: [] },
    ]);
    expect(readme(at("blog", "global", "default"))).toEqual([{ project: "blog", source: "default", locales: [], dropped: [] }]);
    // A locale the source doesn't use releases nothing there.
    expect(readme(at("blog", "ja-JP", "mobile"))).toEqual([]);
  });

  it("keeps two projects with the same source ids and names apart", () => {
    const base = twoSources();
    const wwwDefault: Entity = { kind: "rule", value: rule("w", "voice", at("www", "de-DE", "default"), "Be brief.") };
    expect(publish(base, [change(null, wwwDefault)])).toEqual([{ project: "www", source: "default", locales: ["de-DE"], dropped: [] }]);
    const after = applyChanges(base, [change(null, wwwDefault)]);
    expect(buildBundle(after, [], "blog", "default", 1)).toEqual(buildBundle(base, [], "blog", "default", 1));
  });
});

describe("bundle loaded by PolyStella's glossary loader", () => {
  const BLOG_JA = { project: "blog", source: "all", locale: "ja-JP" };
  const url = "https://constellation.example.com/api/v1/glossaries/blog/default";
  const meta = { note: "", by: "inger", at: "" };

  const loadFromBundle = async (ws: ReturnType<typeof workspace>, releases: Release[], projectRelease: number) => {
    const body = JSON.stringify(buildBundle(ws, releases, "blog", "default", projectRelease));
    const fetchFixture = vi.fn(async () => new Response(body));
    const info = vi.fn();
    const loaded = await loadGlossaries({
      config: { locales: ["de-DE", "ja-JP"], glossary: { bundle: { url } } },
      fetch: fetchFixture,
      logger: { info, warn: vi.fn() },
    });
    expect(fetchFixture).toHaveBeenCalledOnce();
    return { loaded, info };
  };

  const glossaryOf = ({ loaded }: Awaited<ReturnType<typeof loadFromBundle>>, locale: string) => {
    const entry = loaded.get(locale);
    if (!entry) throw new Error(`no glossary loaded for ${locale}`);
    return entry;
  };

  it("keeps an untouched locale's version and hash when only another locale is released", async () => {
    const before = workspace({
      rules: [rule("r1", "voice", GLOBAL, "Be friendly.")],
      dnt: [dnt("d1", GLOBAL, "Workers")],
      terms: [term("t1", SHARED_DE, "edge", "Rand"), term("t2", BLOG_JA, "edge", "エッジ")],
    });
    const first = nextReleases([], [{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] }], meta);
    const initial = await loadFromBundle(before, first, 1);
    expect([...initial.loaded.keys()]).toEqual(["de-DE", "ja-JP"]);
    expect(initial.info).toHaveBeenCalledWith(expect.stringContaining("blog/default@1"));
    expect(["de-DE", "ja-JP"].map((l) => glossaryOf(initial, l).version)).toEqual(["1", "1"]);

    const changes = [change(null, { kind: "term", value: term("t3", BLOG_JA, "zone", "ゾーン") })];
    const after = applyChanges(before, changes);
    const plans = planReleases(before, after, changes);
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"], dropped: [] }]);
    const second = await loadFromBundle(after, [...first, ...nextReleases(first, plans, meta)], 2);

    expect(second.info).toHaveBeenCalledWith(expect.stringContaining("blog/default@2"));
    expect(glossaryOf(second, "de-DE")).toEqual(glossaryOf(initial, "de-DE"));
    expect(glossaryOf(second, "de-DE").version).toBe("1");
    expect(hashGlossary(glossaryOf(second, "de-DE"))).toBe(hashGlossary(glossaryOf(initial, "de-DE")));
    expect(glossaryOf(second, "ja-JP").version).toBe("2");
    expect(glossaryOf(second, "ja-JP").preferredTranslations).toEqual({
      edge: "エッジ",
      zone: "ゾーン",
    });
    expect(hashGlossary(glossaryOf(second, "ja-JP"))).not.toBe(hashGlossary(glossaryOf(initial, "ja-JP")));
  });
});

describe("a non-default source's bundle loaded by PolyStella's glossary loader", () => {
  it("parses with its project and source and loads only the source's locales", async () => {
    const ws = workspace({
      projects: {
        blog: project("blog", ["de-DE", "ja-JP"], {
          sources: [
            { id: "default", name: "Help center" },
            { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
          ],
        }),
      },
      terms: [term("m", at("blog", "de-DE", "mobile"), "basket", "Korb")],
    });
    const releases = nextReleases([], [{ project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] }], {
      note: "",
      by: "",
      at: "",
    });
    const body = JSON.stringify(buildBundle(ws, releases, "blog", "mobile", 1));
    expect(parseGlossaryBundle(JSON.parse(body), "bundle")).toMatchObject({ project: "blog", source: "mobile", release: 1 });
    const loaded = await loadGlossaries({
      config: { locales: ["de-DE", "ja-JP"], glossary: { bundle: { url: "https://c.example.com/api/v1/glossaries/blog/mobile" } } },
      fetch: vi.fn(async () => new Response(body)),
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    expect([...loaded.keys()]).toEqual(["de-DE"]);
    expect(loaded.get("de-DE")?.preferredTranslations).toEqual({ basket: "Korb" });
  });
});

describe("planReleases edge cases", () => {
  const SHARED_JA = { project: "shared", source: "all", locale: "ja-JP" };
  const meta = { note: "", by: "inger", at: "" };
  const ruleEntity = (r: ReturnType<typeof rule>): Entity => ({ kind: "rule", value: r });

  it("releases nothing for a project whose override hides an edit", () => {
    const voice = rule("g", "voice", GLOBAL, "Be friendly.");
    const before = workspace({ rules: [voice, rule("b", "voice", BLOG, "Be casual.")] });
    const plans = publish(before, [change(ruleEntity(voice), ruleEntity({ ...voice, instruction: "Be warm." }))]);
    expect(plans).toEqual([{ project: "www", source: "default", locales: ["de-DE"], dropped: [] }]);
  });

  it("hides a Do not translate entry behind terminology only in the locales that have the term", () => {
    const before = workspace({ terms: [term("t", SHARED_DE, "workers", "Worker", { ignoreCase: true })] });
    const plans = publish(before, [change(null, { kind: "dnt", value: dnt("d", GLOBAL, "Workers") })]);
    expect(plans).toEqual([
      { project: "blog", source: "default", locales: ["ja-JP"], dropped: [] },
      { project: "www", source: "default", locales: [], dropped: [] },
    ]);
  });

  it("sends a shared-locale change only to projects that use that locale", () => {
    const added = (scope: typeof SHARED_DE) =>
      publish(workspace(), [change(null, { kind: "term", value: term("t", scope, "edge", "Rand") })]);
    expect(added(SHARED_DE)).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
      { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    expect(added(SHARED_JA)).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"], dropped: [] }]);
    expect(added({ project: "shared", source: "all", locale: "fr-FR" })).toEqual([]);
    expect(added(BLOG_DE)).toEqual([{ project: "blog", source: "default", locales: ["de-DE"], dropped: [] }]);
  });

  it("moves every locale of a project when it turns a shared list off, and none when the list was empty", () => {
    const blog = project("blog", ["de-DE", "ja-JP"]);
    const off = (list: "rules" | "dnt") => ({ ...blog, useShared: { ...blog.useShared, [list]: false } });
    const switchOff = (ws: ReturnType<typeof workspace>, list: "rules" | "dnt") =>
      publish(ws, [change({ kind: "project", value: blog }, { kind: "project", value: off(list) })]);

    const before = workspace({ dnt: [dnt("d", GLOBAL, "Workers")] });
    const plans = switchOff(before, "dnt");
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] }]);
    expect(switchOff(before, "rules")).toEqual([]);

    const first = nextReleases([], [{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] }], meta);
    const second = nextReleases(first, plans, meta);
    const all = [...first, ...second];
    expect(["de-DE", "ja-JP"].map((l) => localeVersion(all, "blog", "default", l))).toEqual([2, 2]);
  });

  it("treats a reordered rule or Do not translate list as a change, but not reordered terminology", () => {
    const a = rule("a", "a", GLOBAL, "A");
    const b = rule("b", "b", GLOBAL, "B");
    const before = workspace({ rules: [a, b], dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", GLOBAL, "Pages")] });
    const everywhere = [
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
      { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
    ];
    expect(planReleases(before, { ...before, rules: [b, a] }, [])).toEqual(everywhere);
    expect(planReleases(before, { ...before, dnt: [...before.dnt].reverse() }, [])).toEqual(everywhere);

    const terms = [term("t1", SHARED_DE, "a", "x"), term("t2", SHARED_DE, "b", "y")];
    const withTerms = workspace({ terms });
    expect(planReleases(withTerms, { ...withTerms, terms: [...terms].reverse() }, [])).toEqual([]);
  });

  it("gives a brand-new project every locale, even when nothing is inherited, and a project without locales nothing", () => {
    const before = workspace();
    const docs = project("docs", ["de-DE", "fr-FR"]);
    expect(publish(before, [change(null, { kind: "project", value: docs })])).toEqual([
      { project: "docs", source: "default", locales: ["de-DE", "fr-FR"], dropped: [] },
    ]);
    expect(publish(before, [change(null, { kind: "project", value: project("empty", []) })])).toEqual([]);
  });

  it("releases a new source without locales only when the locale it is written in has rules", () => {
    const added = change(null, { kind: "project", value: project("script", [], { sourceLocale: "en-GB" }) });
    const first = [{ project: "script", source: "default", locales: [], dropped: [] }];
    const own = workspace({ rules: [rule("spelling", "spelling", at("shared", "en-GB"), "Use British spelling.")] });
    expect(publish(own, [added])).toEqual(first);
    expect(publish(workspace({ dnt: [dnt("chat", GLOBAL, "Chat")] }), [added])).toEqual(first);
    // Rules for another locale, and preferred translations, which are written from this language, give it nothing.
    const other = workspace({
      rules: [rule("tone", "tone", SHARED_DE, "Be formal.")],
      terms: [term("t", at("shared", "en-GB"), "Cart", "Basket")],
    });
    expect(publish(other, [added])).toEqual([]);
  });

  it("releases nothing for a project that was deleted", () => {
    const before = workspace();
    expect(publish(before, [change({ kind: "project", value: project("www", ["de-DE"]) }, null)])).toEqual([]);
  });

  it("only releases READMEs to projects that use the README's locale or project", () => {
    const readme = (scope: typeof BLOG_DE): Entity => ({ kind: "readme", value: { scope, body: "Hi" } });
    expect(publish(workspace(), [change(null, readme({ project: "shared", source: "all", locale: "ja-JP" }))])).toEqual([
      { project: "blog", source: "default", locales: [], dropped: [] },
    ]);
    expect(publish(workspace(), [change(null, readme({ project: "www", source: "all", locale: "ja-JP" }))])).toEqual([]);
    expect(publish(workspace(), [change(null, readme(BLOG))])).toEqual([{ project: "blog", source: "default", locales: [], dropped: [] }]);
    const existing = workspace({ readmes: [{ scope: BLOG_DE, body: "Hi" }] });
    expect(publish(existing, [change(readme(BLOG_DE), null)])).toEqual([{ project: "blog", source: "default", locales: [], dropped: [] }]);
  });

  it("combines a README change with a glossary change in one plan", () => {
    const changes = [
      change(null, { kind: "readme", value: { scope: BLOG, body: "Hi" } }),
      change(null, { kind: "term", value: term("t", BLOG_DE, "edge", "Rand") }),
    ];
    expect(publish(workspace(), changes)).toEqual([{ project: "blog", source: "default", locales: ["de-DE"], dropped: [] }]);
  });
});

describe("localeVersion edge cases", () => {
  const releases: Release[] = [
    { project: "blog", source: "default", number: 1, locales: ["de-DE"], dropped: [], note: "", by: "", at: "" },
    { project: "www", source: "default", number: 1, locales: ["de-DE"], dropped: [], note: "", by: "", at: "" },
    { project: "blog", source: "default", number: 2, locales: ["de-DE"], dropped: [], note: "", by: "", at: "" },
  ];

  it("is 0 for an unknown project, an unused locale or release 0, and ignores other projects", () => {
    expect(localeVersion(releases, "nope", "default", "de-DE")).toBe(0);
    expect(localeVersion(releases, "blog", "default", "ja-JP")).toBe(0);
    expect(localeVersion(releases, "blog", "default", "de-DE", 0)).toBe(0);
    expect(localeVersion(releases, "www", "default", "de-DE")).toBe(1);
    expect(localeVersion(releases, "blog", "default", "de-DE", 1)).toBe(1);
  });

  it("sends PolyStella's flags only where they differ from its defaults, and one translation as a plain string", () => {
    const ws = workspace({
      dnt: [
        dnt("d1", GLOBAL, "Worker", { ignoreCase: true, inflections: true }),
        dnt("d2", GLOBAL, "Pages", { ignoreCase: false, inflections: false }),
        dnt("d3", GLOBAL, "API", { warnOnly: true }),
        dnt("d4", GLOBAL, "KV"),
        dnt("d5", GLOBAL, "Queue", { inflections: true, warnOnly: true }),
        dnt("d6", GLOBAL, "Cron", { inflections: true, warnOnly: false }),
      ],
      terms: [
        term("t1", SHARED_DE, "zone", "Zone", { ignoreCase: true }),
        term("t2", SHARED_DE, "edge", "Edge", { inflections: true }),
        term("t3", SHARED_DE, "Bot", "Bot", { warnOnly: true }),
        term("t4", SHARED_DE, "Cache", "Cache", { warnOnly: false }),
        term("t5", SHARED_DE, "page", "Seite", { otherTranslations: ["Webseite", "Seite"], ignoreCase: true }),
      ],
    });
    const glossary = buildBundle(ws, releases, "blog", "default", 3).locales["de-DE"];
    expect(glossary?.doNotTranslate).toEqual([
      { term: "Worker", ignoreCase: true, inflections: true },
      "Pages",
      { term: "API", warnOnly: true },
      "KV",
      { term: "Queue", inflections: true },
      { term: "Cron", inflections: true, warnOnly: false },
    ]);
    expect(glossary?.preferredTranslations).toEqual({
      zone: { translation: "Zone", ignoreCase: true },
      edge: { translation: "Edge", inflections: true },
      Bot: { translation: "Bot", warnOnly: true },
      Cache: "Cache",
      page: { translation: ["Seite", "Webseite"], ignoreCase: true },
    });
  });

  it("emits an array only for several different translations, first one first", () => {
    const glossary = (extra: ReturnType<typeof term>["otherTranslations"]) =>
      buildBundle(workspace({ terms: [term("t", SHARED_DE, "zone", "Zone", { otherTranslations: extra })] }), [], "blog", "default", 1)
        .locales["de-DE"]?.preferredTranslations;
    expect(glossary(undefined)).toEqual({ zone: "Zone" });
    expect(glossary([])).toEqual({ zone: "Zone" });
    expect(glossary(["Zone"])).toEqual({ zone: "Zone" });
    expect(glossary(["Gebiet", "Gebiet", "Zone"])).toEqual({ zone: { translation: ["Zone", "Gebiet"] } });
  });

  it("is read by PolyStella's bundle parser with every flag and array intact", () => {
    const ws = workspace({
      dnt: [
        dnt("d1", GLOBAL, "Worker", { ignoreCase: true, inflections: true }),
        dnt("d2", GLOBAL, "API"),
        dnt("d3", GLOBAL, "KV", { warnOnly: true }),
      ],
      terms: [
        term("t1", SHARED_DE, "zone", "Zone", { otherTranslations: ["Gebiet"], ignoreCase: true }),
        term("t2", SHARED_DE, "edge", "Rand", { inflections: true, warnOnly: false }),
        term("t3", SHARED_DE, "bot", "Bot"),
      ],
    });
    const sent = JSON.parse(JSON.stringify(buildBundle(ws, releases, "blog", "default", 3)));
    const parsed = parseGlossaryBundle(sent, "bundle").locales["de-DE"];
    expect(parsed?.doNotTranslate).toEqual(expect.arrayContaining(sent.locales["de-DE"].doNotTranslate));
    expect(parsed?.doNotTranslate).toHaveLength(3);
    expect(parsed?.preferredTranslations).toEqual(sent.locales["de-DE"].preferredTranslations);
    expect(parsed?.preferredTranslations.zone).toEqual({ translation: ["Zone", "Gebiet"], ignoreCase: true });
  });
});

describe("matching flags in releases", () => {
  const everywhere = [
    { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
    { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
  ];
  const german = [
    { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
    { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
  ];
  const edit = (before: Entity, after: Entity) =>
    publish(
      workspace({
        ...(before.kind === "dnt" ? { dnt: [before.value] } : {}),
        ...(before.kind === "term" ? { terms: [before.value] } : {}),
      }),
      [change(before, after)],
    );
  const dntEntity = (extra = {}): Entity => ({ kind: "dnt", value: dnt("d", GLOBAL, "Worker", extra) });
  const termEntity = (extra = {}): Entity => ({ kind: "term", value: term("t", SHARED_DE, "zone", "Zone", extra) });

  it("bumps a locale when a flag moves off its default, and not when it is set to the default", () => {
    expect(edit(dntEntity(), dntEntity({ inflections: true }))).toEqual(everywhere);
    expect(edit(dntEntity(), dntEntity({ inflections: false }))).toEqual([]);
    expect(edit(dntEntity({ inflections: true }), dntEntity())).toEqual(everywhere);
    expect(edit(termEntity(), termEntity({ ignoreCase: true }))).toEqual(german);
    expect(edit(termEntity(), termEntity({ ignoreCase: false }))).toEqual([]);
    expect(edit(termEntity(), termEntity({ warnOnly: false }))).toEqual([]);
    expect(edit(termEntity(), termEntity({ warnOnly: true }))).toEqual(german);
    // warnOnly follows inflections, so spelling out the default changes nothing even then.
    expect(edit(termEntity({ inflections: true }), termEntity({ inflections: true, warnOnly: true }))).toEqual([]);
    expect(edit(termEntity({ inflections: true }), termEntity({ inflections: true, warnOnly: false }))).toEqual(german);
  });

  it("bumps a locale when a translation is added", () => {
    expect(edit(termEntity(), termEntity({ otherTranslations: ["Gebiet"] }))).toEqual(german);
    expect(edit(termEntity(), termEntity({ otherTranslations: ["Zone"] }))).toEqual([]);
  });

  it("gives a layered term its own flags, never the lower layer's", () => {
    const glossary = (terms: ReturnType<typeof term>[]) =>
      buildBundle(workspace({ terms }), [], "blog", "default", 1).locales["de-DE"]?.preferredTranslations;
    expect(glossary([term("a", SHARED_DE, "zone", "Zone", { inflections: true }), term("b", BLOG_DE, "zone", "Zone")])).toEqual({
      zone: "Zone",
    });
    expect(glossary([term("a", SHARED_DE, "zone", "Zone"), term("b", BLOG_DE, "zone", "Zone", { ignoreCase: true })])).toEqual({
      zone: { translation: "Zone", ignoreCase: true },
    });
    expect(
      glossary([
        term("a", SHARED_DE, "zone", "Zone", { otherTranslations: ["Gebiet"] }),
        term("b", BLOG_DE, "zone", "Zona", { inflections: true }),
      ]),
    ).toEqual({ zone: { translation: "Zona", inflections: true } });
  });

  it("an off marker hides an inherited Do not translate entry whatever its flags", () => {
    const ws = workspace({
      dnt: [dnt("g", GLOBAL, "Worker", { inflections: true, warnOnly: false })],
      markers: [marker("r", BLOG, "dnt", "Worker", "off")],
    });
    expect(buildBundle(ws, [], "blog", "default", 1).locales["de-DE"]?.doNotTranslate).toEqual([]);
  });

  it("matches in PolyStella the way the flags say, from the bundle as it is sent", () => {
    const ws = workspace({
      dnt: [
        dnt("d1", GLOBAL, "Worker", { inflections: true }),
        dnt("d2", GLOBAL, "Page"),
        dnt("d3", GLOBAL, "Queue", { ignoreCase: true }),
        dnt("d4", GLOBAL, "API"),
      ],
      terms: [term("t1", SHARED_DE, "zone", "Zone", { ignoreCase: true }), term("t2", SHARED_DE, "edge", "Rand", { inflections: true })],
    });
    const sent = JSON.parse(JSON.stringify(buildBundle(ws, [], "blog", "default", 1)));
    const glossary = parseGlossaryBundle(sent, "bundle").locales["de-DE"];
    if (!glossary) throw new Error("no glossary");
    const picked = (text: string, sourceLocale?: string) => {
      const { glossary: g } = selectGlossaryForText(glossary, text, { sourceLocale });
      return [...g.doNotTranslate.map((e) => (typeof e === "string" ? e : e.term)), ...Object.keys(g.preferredTranslations)].sort();
    };
    expect(picked("Workers, Pages, Queues, zones and edges", "en")).toEqual(["Worker", "edge"]);
    expect(picked("Worker, Page, Queue, zone and edge", "en")).toEqual(["Page", "Queue", "Worker", "edge", "zone"]);
    expect(picked("QUEUE, ZONE, page, with the api", "en")).toEqual(["Queue", "zone"]);
    expect(picked("The API", "en")).toEqual(["API"]);
    // Without a source language there are no inflection rules, so other forms never match.
    expect(picked("Workers and edges", undefined)).toEqual([]);
  });

  it("a marker's Ignore capitalisation changes the release only when it changes which entries it hides", () => {
    const off = (extra = {}): Entity => ({ kind: "marker", value: marker("r", BLOG, "dnt", "worker", "off", extra) });
    const withEntry = (flags = {}) =>
      workspace({ dnt: [dnt("a", GLOBAL, "Worker", flags)], markers: [marker("r", BLOG, "dnt", "worker", "off")] });
    expect(publish(withEntry(), [change(off(), off({ ignoreCase: true }))])).not.toEqual([]);
    expect(publish(withEntry({ ignoreCase: true }), [change(off(), off({ ignoreCase: true }))])).toEqual([]);
  });

  it("bumps only on a changed list of other translations, not on repeats or the main translation again", () => {
    const termEntity = (extra = {}): Entity => ({ kind: "term", value: term("t", SHARED_DE, "zone", "Zone", extra) });
    const edit = (before: object, after: object) =>
      publish(workspace({ terms: [termEntity(before).value as ReturnType<typeof term>] }), [change(termEntity(before), termEntity(after))]);
    expect(edit({ otherTranslations: ["Gebiet"] }, { otherTranslations: ["Gebiet", "Gebiet"] })).toEqual([]);
    expect(edit({ otherTranslations: ["Gebiet"] }, { otherTranslations: ["Zone", "Gebiet"] })).toEqual([]);
    expect(edit({ otherTranslations: ["Gebiet"] }, { otherTranslations: ["Bereich"] })).not.toEqual([]);
    expect(edit({ otherTranslations: ["Gebiet"] }, {})).not.toEqual([]);
    expect(edit({ otherTranslations: ["Gebiet", "Bereich"] }, { otherTranslations: ["Bereich", "Gebiet"] })).not.toEqual([]);
  });

  it("drops a flag that equals its default in the bundle, whichever way inflections leans", () => {
    const flags = (extra: object) =>
      buildBundle(workspace({ dnt: [dnt("d", GLOBAL, "Worker", extra)] }), [], "blog", "default", 1).locales["de-DE"]?.doNotTranslate;
    expect(flags({ ignoreCase: false, inflections: false, warnOnly: false })).toEqual(["Worker"]);
    expect(flags({ inflections: true, warnOnly: true })).toEqual([{ term: "Worker", inflections: true }]);
    expect(flags({ inflections: false, warnOnly: true })).toEqual([{ term: "Worker", warnOnly: true }]);
  });
});

describe("source-level release edge cases", () => {
  const DEFAULT = { id: "default", name: "Help center" };
  const MOBILE = { id: "mobile", name: "Mobile app" };
  const meta = { note: "", by: "", at: "" };
  const release = (source: string, number: number, locales: string[]) => ({
    project: "blog",
    source,
    number,
    locales,
    dropped: [],
    ...meta,
  });

  it("plans a new source with the locales it uses, and nothing for the sources that stay the same", () => {
    const before = workspace({ projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: [DEFAULT] }) } });
    const plans = (sources: ContentSource[]) => {
      const entity: Entity = { kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources }) };
      return publish(before, [change({ kind: "project", value: before.projects.blog! }, entity)]);
    };
    expect(plans([DEFAULT, MOBILE])).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE", "ja-JP"], dropped: [] }]);
    expect(plans([DEFAULT, { ...MOBILE, locales: ["ja-JP"] }])).toEqual([
      { project: "blog", source: "mobile", locales: ["ja-JP"], dropped: [] },
    ]);
  });

  it("releases a narrowing source without moving a version, and a widening one only for the new locale", () => {
    const wide = workspace({ projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: [DEFAULT, MOBILE] }) } });
    const narrow = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] }) },
    });
    expect(planReleases(wide, narrow, [])).toEqual([{ project: "blog", source: "mobile", locales: [], dropped: ["ja-JP"] }]);
    expect(planReleases(narrow, wide, [])).toEqual([{ project: "blog", source: "mobile", locales: ["ja-JP"], dropped: [] }]);
  });

  it("moves a locale only in the sources a project-level edit reaches, not in one whose own layer hides it", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE"], { sources: [DEFAULT, MOBILE] }) },
      rules: [rule("m", "voice", at("blog", "de-DE", "mobile"), "Be brief.")],
    });
    const edit: Entity = { kind: "rule", value: rule("p", "voice", BLOG, "Be casual.") };
    expect(publish(base, [change(null, edit)])).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
      { project: "blog", source: "mobile", locales: [], dropped: [] },
    ]);
  });

  it("plans nothing for a deleted project, whatever its sources", () => {
    const before = workspace({ projects: { blog: project("blog", ["de-DE"], { sources: [DEFAULT, MOBILE] }) } });
    const gone = change({ kind: "project", value: before.projects.blog! }, null);
    expect(publish(before, [gone])).toEqual([]);
    expect(changedSources(before, applyChanges(before, [gone])).map((c) => c.source)).toEqual(["default", "mobile"]);
  });

  it("keeps versions and numbers apart with interleaved sources, and counts only up to the pinned release", () => {
    const all = [
      release("default", 1, ["de-DE"]),
      release("mobile", 1, ["de-DE"]),
      release("default", 2, []),
      release("mobile", 2, ["ja-JP"]),
      release("default", 3, ["de-DE"]),
    ];
    expect(latestRelease(all, "blog", "default")).toBe(3);
    expect(latestRelease(all, "blog", "mobile")).toBe(2);
    expect(localeVersion(all, "blog", "default", "de-DE")).toBe(2);
    expect(localeVersion(all, "blog", "default", "de-DE", 2)).toBe(1);
    expect(localeVersion(all, "blog", "mobile", "de-DE")).toBe(1);
    expect(localeVersion(all, "blog", "mobile", "ja-JP", 1)).toBe(0);
    expect(nextReleases(all, [{ project: "blog", source: "mobile", locales: [], dropped: [] }], meta).map((r) => r.number)).toEqual([3]);
  });

  it("labels a release by project alone for one source, and with the source name for several", () => {
    const one = project("blog", ["de-DE"], { name: "Blog", sources: [DEFAULT] });
    const many = project("www", ["de-DE"], { name: "Www", sources: [DEFAULT, MOBILE] });
    const ws = workspace({ projects: { blog: one, www: many } });
    expect(sourceLabel(one, "default")).toBe("Blog");
    expect(sourceLabel(many, "mobile")).toBe("Www · Mobile app");
    expect(sourceLabel(many, "ghost")).toBe("Www · ghost");
    // A deleted source in a project left with one source keeps its own name.
    expect(sourceLabel(one, "mobile")).toBe("Blog · mobile");
    expect(releaseLabel(ws, { project: "blog", source: "default", number: 4 })).toBe("Blog 4");
    expect(releaseLabel(ws, { project: "www", source: "default", number: 2 })).toBe("Www · Help center 2");
    expect(releaseLabel(ws, { project: "gone", source: "mobile", number: 1 })).toBe("gone/mobile 1");
  });
});

describe("flag and translation edits across sources", () => {
  const sources = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app" },
  ];
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const projectTerm = term("p", BLOG_DE, "zone", "Zone");
  const mobileTerm = term("m", MOBILE_DE, "zone", "Zone");
  const dntInMobile = dnt("d", MOBILE_DE, "Worker");
  const base = workspace({
    projects: { blog: project("blog", ["de-DE"], { sources }) },
    terms: [projectTerm, mobileTerm],
    dnt: [dntInMobile],
  });
  const edit = (before: Entity, after: Entity) => publish(base, [change(before, after)]);
  const termEdit = (value: typeof projectTerm, extra: object): [Entity, Entity] => [
    { kind: "term", value },
    { kind: "term", value: { ...value, ...extra } },
  ];

  it("releases only the sources whose output a flag or a second translation changes", () => {
    // The project's term is hidden in mobile by mobile's own term for the same text.
    expect(edit(...termEdit(projectTerm, { ignoreCase: true }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    expect(edit(...termEdit(mobileTerm, { otherTranslations: ["Gebiet"] }))).toEqual([
      { project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] },
    ]);
    expect(edit(...termEdit(mobileTerm, { warnOnly: true }))).toEqual([
      { project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] },
    ]);
    const flagged = { kind: "dnt", value: { ...dntInMobile, inflections: true } } as const;
    expect(edit({ kind: "dnt", value: dntInMobile }, flagged)).toEqual([
      { project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] },
    ]);
  });

  it("releases no source when the edit spells out the default or repeats a translation", () => {
    expect(edit(...termEdit(projectTerm, { ignoreCase: false }))).toEqual([]);
    expect(edit(...termEdit(mobileTerm, { otherTranslations: ["Zone"] }))).toEqual([]);
    expect(edit(...termEdit(projectTerm, { warnOnly: false }))).toEqual([]);
  });

  it("sends each source's flags and several translations in a bundle Core's reader parses", () => {
    const ws = applyChanges(base, [
      change(...termEdit(projectTerm, { ignoreCase: true, otherTranslations: ["Bereich"] })),
      change(...termEdit(mobileTerm, { inflections: true })),
    ]);
    const releases = nextReleases(
      [],
      [
        { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
        { project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] },
      ],
      { note: "", by: "", at: "" },
    );
    const bundleOf = (source: string) =>
      parseGlossaryBundle(JSON.parse(JSON.stringify(buildBundle(ws, releases, "blog", source, 1))), "bundle");
    expect(bundleOf("default").locales["de-DE"]?.preferredTranslations.zone).toEqual({
      translation: ["Zone", "Bereich"],
      ignoreCase: true,
    });
    expect(bundleOf("mobile")).toMatchObject({ source: "mobile" });
    expect(bundleOf("mobile").locales["de-DE"]?.preferredTranslations.zone).toEqual({ translation: "Zone", inflections: true });
  });
});

describe("inflection rules in releases and bundles", () => {
  const sources = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
  ];
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const rules = [
    inflection("en", { words: [["child", "children"]] }),
    inflection("de", { suffixes: [["", "er"]] }),
    inflection("ja", { suffixes: [] }),
    inflection("es", { suffixes: [["", "s"]] }),
    inflection("fr", { suffixes: [["", "x"]] }),
  ];
  const base = workspace({
    projects: {
      blog: project("blog", ["de-DE", "ja-JP", "pt-BR"], { sources }),
      www: project("www", ["de-DE"], { sourceLocale: "es-MX" }),
    },
    terms: [
      term("de", BLOG_DE, "child", "Kind", { inflections: true }),
      // Mobile's own entry for the same text, with inflections off, hides the project's.
      term("mobile", MOBILE_DE, "child", "Kind"),
      term("ja", at("blog", "ja-JP"), "child", "子供"),
      term("pt", at("blog", "pt-BR"), "child", "criança", { inflections: true }),
      term("www", at("www", "de-DE"), "niño", "Kind", { inflections: true }),
    ],
    inflections: rules,
  });
  const ruleOf = (language: string) => {
    const found = rules.find((r) => r.language === language);
    if (!found) throw new Error(language);
    return found;
  };
  const editRules = (language: string, extra: object) =>
    publish(base, [
      change({ kind: "inflection", value: ruleOf(language) }, { kind: "inflection", value: { ...ruleOf(language), ...extra } }),
    ]);

  it("moves only the locales with an inflected entry whose source or own language the change is about", () => {
    expect(editRules("de", { suffixes: [["", "n"]] })).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
      { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    expect(editRules("en", { words: [["child", "children", "childs"]] })).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "pt-BR"], dropped: [] },
    ]);
    expect(editRules("es", { suffixes: [] })).toEqual([{ project: "www", source: "default", locales: ["de-DE"], dropped: [] }]);
    // ja-JP's only entry has inflections off, and no project writes in French.
    expect(editRules("ja", { suffixes: [["", "たち"]] })).toEqual([]);
    expect(editRules("fr", { suffixes: undefined })).toEqual([]);
  });

  it("treats a new language, a deleted one and a list set to none as changes, and a list back to built-in too", () => {
    const pt = inflection("pt", { words: [["criança", "crianças"]] });
    expect(publish(base, [change(null, { kind: "inflection", value: pt })])).toEqual([
      { project: "blog", source: "default", locales: ["pt-BR"], dropped: [] },
    ]);
    expect(publish(base, [change({ kind: "inflection", value: ruleOf("de") }, null)])).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
      { project: "www", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    expect(editRules("en", { suffixes: [] })).toEqual([{ project: "blog", source: "default", locales: ["de-DE", "pt-BR"], dropped: [] }]);
    expect(editRules("en", { words: undefined })).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "pt-BR"], dropped: [] },
    ]);
  });

  it("moves the inflected locales when a project's source locale picks other rules, and nothing when the language stays", () => {
    const blog = base.projects.blog;
    if (!blog) throw new Error("blog");
    const moveTo = (sourceLocale: string | undefined) =>
      publish(base, [change({ kind: "project", value: blog }, { kind: "project", value: { ...blog, sourceLocale } })]);
    const mobile = { project: "blog", source: "mobile", locales: [], dropped: [] };
    expect(moveTo("es-ES")).toEqual([{ project: "blog", source: "default", locales: ["de-DE", "pt-BR"], dropped: [] }, mobile]);
    expect(moveTo("en-GB")).toEqual([{ project: "blog", source: "default", locales: [], dropped: [] }, mobile]);
    expect(moveTo(undefined)).toEqual([{ project: "blog", source: "default", locales: ["de-DE", "pt-BR"], dropped: [] }, mobile]);
  });

  it("ships each source the rules of its locales' languages and its project's source language, sorted, and no others", () => {
    const bundle = (ws: typeof base, projectId: string, source = "default") => buildBundle(ws, [], projectId, source, 1);
    expect(Object.keys(bundle(base, "blog").inflectionRules ?? {})).toEqual(["de", "en", "ja"]);
    expect(bundle(base, "blog", "mobile").inflectionRules).toEqual({
      de: { suffixes: [["", "er"]] },
      en: { words: [["child", "children"]] },
    });
    expect(Object.keys(bundle(base, "www").inflectionRules ?? {})).toEqual(["de", "es"]);
    // A project saved before source locales existed ships its locales' languages; the host may write in any of them.
    const noSource = { ...base, projects: { blog: project("blog", ["de-DE"], { sourceLocale: undefined }) } };
    expect(Object.keys(bundle(noSource, "blog").inflectionRules ?? {})).toEqual(["de"]);
    expect(bundle({ ...base, inflections: [] }, "blog")).not.toHaveProperty("inflectionRules");
  });

  it("is read by PolyStella's bundle parser, and a reader that ignores the rules loads the same glossaries", async () => {
    const releases = nextReleases([], [{ project: "blog", source: "default", locales: ["de-DE", "ja-JP", "pt-BR"], dropped: [] }], {
      note: "",
      by: "",
      at: "",
    });
    const sent = JSON.parse(JSON.stringify(buildBundle(base, releases, "blog", "default", 1)));
    const parsed = parseGlossaryBundle(sent, "bundle");
    expect(parsed.inflectionRules).toEqual({
      de: { suffixes: [["", "er"]] },
      en: { words: [["child", "children"]] },
      ja: { suffixes: [] },
    });
    const { inflectionRules: _rules, ...withoutRules } = sent;
    expect(parseGlossaryBundle(withoutRules, "bundle").locales).toEqual(parsed.locales);
    // The rules sit beside the locales, never inside one, so an older reader's glossaries and hashes are unchanged.
    expect(Object.keys(sent)).toEqual(["project", "source", "release", "inflectionRules", "locales"]);
    const load = async (body: object) =>
      loadGlossaries({
        config: { locales: ["de-DE", "pt-BR"], glossary: { bundle: { url: "https://c.example.com/api/v1/glossaries/blog/default" } } },
        fetch: vi.fn(async () => Response.json(body)),
        logger: { info: vi.fn(), warn: vi.fn() },
      });
    const [withRules, without] = await Promise.all([load(sent), load(withoutRules)]);
    for (const locale of ["de-DE", "pt-BR"]) {
      const a = withRules.get(locale);
      const b = without.get(locale);
      if (!a || !b) throw new Error(locale);
      expect(hashGlossary(a)).toBe(hashGlossary(b));
    }
    // And PolyStella matches with them: "children" finds "child" only through the English whole-word rule.
    const de = parsed.locales["de-DE"];
    if (!de) throw new Error("de-DE");
    const match = (inflectionRules?: typeof parsed.inflectionRules) =>
      Object.keys(selectGlossaryForText(de, "the children", { sourceLocale: "en-US", inflectionRules }).glossary.preferredTranslations);
    expect(match(parsed.inflectionRules)).toEqual(["child"]);
    expect(match({ en: { words: [] } })).toEqual([]);
  });
});

describe("inflection rules in releases and bundles: edge cases", () => {
  const SOURCES = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
  ];
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const de = inflection("de", { suffixes: [["", "er"]] });
  const ja = inflection("ja", { suffixes: [["", "たち"]] });
  const en = inflection("en", { words: [["child", "children"]] });
  const pt = inflection("pt", { suffixes: [["", "s"]] });
  const edit = (ws: ReturnType<typeof workspace>, rules: ReturnType<typeof inflection>[], extra: object = {}) =>
    rules.map((r): Change => change({ kind: "inflection", value: r }, { kind: "inflection", value: { ...r, ...extra } }));

  it("lists a locale once when a rules change and a glossary edit reach it together, and unions the locales", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"]) },
      terms: [term("de", BLOG_DE, "child", "Kind", { inflections: true })],
      inflections: [de, ja],
    });
    const glossaryEdit = change(null, { kind: "term", value: term("n", BLOG_DE, "toy", "Spielzeug") });
    expect(publish(base, [...edit(base, [de], { suffixes: [["", "n"]] }), glossaryEdit])).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    const jaEdit = change(null, { kind: "term", value: term("j", at("blog", "ja-JP"), "toy", "おもちゃ") });
    expect(publish(base, [...edit(base, [de], { suffixes: [["", "n"]] }), jaEdit])).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
    ]);
  });

  it("counts a Do not translate entry's inflections, so its locales move with the rules", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"]) },
      dnt: [dnt("d", GLOBAL, "Worker", { inflections: true })],
      inflections: [de, ja, en],
    });
    expect(publish(base, edit(base, [de], { suffixes: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    expect(publish(base, edit(base, [ja], { suffixes: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["ja-JP"], dropped: [] },
    ]);
    expect(publish(base, edit(base, [en], { words: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"], dropped: [] },
    ]);
    const off = { ...base, dnt: [dnt("d", GLOBAL, "Worker", { inflections: false })] };
    expect(publish(off, edit(off, [de, ja, en], { suffixes: [], words: [] }))).toEqual([]);
  });

  it("follows an off marker per source: a source whose layers bring the entry back still moves with the rules", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) },
      dnt: [dnt("d", GLOBAL, "Worker", { inflections: true })],
      markers: [marker("off", BLOG_DE, "dnt", "Worker", "off"), marker("on", MOBILE_DE, "dnt", "Worker", "on")],
      inflections: [de, ja, en],
    });
    // Default turns de-DE's entry off; mobile's own marker turns it back on.
    expect(publish(base, edit(base, [de], { suffixes: [] }))).toEqual([
      { project: "blog", source: "mobile", locales: ["de-DE"], dropped: [] },
    ]);
    expect(publish(base, edit(base, [ja], { suffixes: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["ja-JP"], dropped: [] },
    ]);
  });

  it("moves nothing for a language only a beaten entry uses", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE"]) },
      dnt: [dnt("d", GLOBAL, "Worker", { inflections: true }), dnt("o", BLOG, "Worker")],
      // The project's own entry for the same text, inflections off, wins over the shared one.
      inflections: [de, en],
    });
    expect(publish(base, edit(base, [de, en], { suffixes: [], words: [] }))).toEqual([]);
  });

  it("counts every language the bundle ships as a possible source language when the project has no source locale", () => {
    const base = workspace({
      projects: { blog: project("blog", ["en-GB", "de-DE"], { sourceLocale: undefined }) },
      terms: [term("de", BLOG_DE, "child", "Kind", { inflections: true })],
      inflections: [de, en],
    });
    // en-GB makes the bundle ship English rules, which a host writing in English uses to match German entries too.
    expect(publish(base, edit(base, [en], { words: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    expect(publish(base, edit(base, [de], { suffixes: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"], dropped: [] },
    ]);
    const germanOnly = { ...base, projects: { blog: project("blog", ["de-DE"], { sourceLocale: undefined }) } };
    expect(publish(germanOnly, edit(germanOnly, [en], { words: [] }))).toEqual([]);
  });

  it("moves no locale when a project first sets a source locale whose language has only built-in rules", () => {
    const stored = project("blog", ["de-DE"], { sourceLocale: undefined });
    const base = workspace({
      projects: { blog: stored },
      terms: [term("de", BLOG_DE, "child", "Kind", { inflections: true })],
      inflections: [de],
    });
    const setSource = [change({ kind: "project", value: stored }, { kind: "project", value: { ...stored, sourceLocale: "en-US" } })];
    expect(publish(base, setSource)).toEqual([{ project: "blog", source: "default", locales: [], dropped: [] }]);
    expect(previewChanges(base, setSource)).toEqual([]);
    // Stored English rules start to ship with it, so that moves the inflected locale.
    const withEnglish = { ...base, inflections: [de, en] };
    expect(publish(withEnglish, setSource)).toEqual([{ project: "blog", source: "default", locales: ["de-DE"], dropped: [] }]);
  });

  it("moves nothing when rules are only reordered", () => {
    const pairs: [string, string][] = [
      ["", "s"],
      ["z", "ces"],
    ];
    const groups = [
      ["child", "children"],
      ["man", "men"],
    ];
    const ordered = inflection("en", { suffixes: pairs, words: groups });
    const base = workspace({ terms: [term("de", BLOG_DE, "child", "Kind", { inflections: true })], inflections: [ordered] });
    const reordered = { ...ordered, suffixes: [...pairs].reverse(), words: [...groups].reverse() };
    const changes = [change({ kind: "inflection", value: ordered }, { kind: "inflection", value: reordered })];
    expect(publish(base, changes)).toEqual([]);
    expect(previewChanges(base, changes)).toEqual([]);
    const repeated = {
      ...ordered,
      suffixes: [...pairs, ["", "s"] as [string, string]],
      words: [
        ["children", "child", "child"],
        ["man", "men"],
      ],
    };
    const repeats = [change({ kind: "inflection", value: ordered }, { kind: "inflection", value: repeated })];
    expect(publish(base, repeats)).toEqual([]);
    expect(previewChanges(base, repeats)).toEqual([]);
  });

  it("moves nothing when a list spells out PolyStella's built-in one", () => {
    const base = workspace({ terms: [term("de", BLOG_DE, "child", "Kind", { inflections: true })] });
    const builtIn = inflection("en", {
      suffixes: [
        ["", "s"],
        ["", "es"],
        ["y", "ies"],
      ],
    });
    expect(publish(base, [change(null, { kind: "inflection", value: builtIn })])).toEqual([]);
  });

  it("treats pt-BR and pt-PT as one language: one rule set in the bundle, and only the locale with an entry moves", () => {
    const base = workspace({
      projects: { blog: project("blog", ["pt-BR", "pt-PT"]) },
      terms: [term("p", at("blog", "pt-PT"), "child", "criança", { inflections: true })],
      inflections: [pt, en],
    });
    expect(publish(base, edit(base, [pt], { suffixes: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["pt-PT"], dropped: [] },
    ]);
    const both = {
      ...base,
      terms: [...base.terms, term("q", at("blog", "pt-BR"), "child", "criança", { inflections: true })],
    };
    expect(publish(both, edit(both, [pt], { suffixes: [] }))).toEqual([
      { project: "blog", source: "default", locales: ["pt-BR", "pt-PT"], dropped: [] },
    ]);
    expect(Object.keys(buildBundle(both, [], "blog", "default", 1).inflectionRules ?? {})).toEqual(["en", "pt"]);
  });

  it("ships no rules, and still lists the source's locales, once a source is deleted or narrowed", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }) },
      terms: [term("de", BLOG_DE, "child", "Kind", { inflections: true })],
      inflections: [de, en],
    });
    const blog = base.projects.blog;
    if (!blog) throw new Error("blog");
    const withoutMobile = { ...blog, sources: [{ id: "default", name: "Help center" }] };
    const dropped = applyChanges(base, [change({ kind: "project", value: blog }, { kind: "project", value: withoutMobile })]);
    expect(buildBundle(dropped, [], "blog", "mobile", 1)).toEqual({ project: "blog", source: "mobile", release: 1, locales: {} });
    expect(Object.keys(buildBundle(base, [], "blog", "mobile", 1).inflectionRules ?? {})).toEqual(["de", "en"]);
    expect(changedSources(base, dropped)).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE"] }]);
    // Narrowing mobile to ja-JP drops German rules; only the source language's remain (there are none for Japanese).
    const narrowed = { ...blog, sources: [SOURCES[0]!, { ...SOURCES[1]!, locales: ["ja-JP"] }] };
    const after = applyChanges(base, [change({ kind: "project", value: blog }, { kind: "project", value: narrowed })]);
    expect(Object.keys(buildBundle(after, [], "blog", "mobile", 1).inflectionRules ?? {})).toEqual(["en"]);
  });
});
