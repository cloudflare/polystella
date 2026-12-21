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
  changedSources,
  latestRelease,
  localeGlossary,
  localeVersion,
  nextReleases,
  planReleases,
  releaseLabel,
  sourceLabel,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, change, dnt, marker, rule, project, term, workspace } from "./fixtures.js";

const publish = (before: ReturnType<typeof workspace>, changes: Change[]) => planReleases(before, applyChanges(before, changes), changes);

describe("planReleases", () => {
  it("sends a global change to every project and locale", () => {
    const plans = publish(workspace(), [change(null, { kind: "rule", value: rule("r", "r", GLOBAL, "x") })]);
    expect(plans).toEqual([
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"] },
      { project: "www", source: "default", locales: ["de-DE"] },
    ]);
  });

  it("skips projects that switched the list off and locales a project override hides", () => {
    const base = workspace({
      projects: {
        blog: project("blog", ["de-DE"]),
        www: project("www", ["de-DE"], { useShared: { rules: true, dnt: false, terms: true } }),
      },
      markers: [marker("b1", BLOG_DE, "dnt", "Workers", "off")],
    });
    expect(publish(base, [change(null, { kind: "dnt", value: dnt("g1", GLOBAL, "Workers") })])).toEqual([]);
  });

  it("releases README-only changes without moving any language", () => {
    const plans = publish(workspace(), [change(null, { kind: "readme", value: { scope: SHARED_DE, body: "Hi" } })]);
    expect(plans).toEqual([
      { project: "blog", source: "default", locales: [] },
      { project: "www", source: "default", locales: [] },
    ]);
  });

  it("counts a locale the project just added", () => {
    const before = workspace({ projects: { blog: project("blog", ["de-DE"]) } });
    const plans = publish(before, [
      change({ kind: "project", value: project("blog", ["de-DE"]) }, { kind: "project", value: project("blog", ["de-DE", "ja-JP"]) }),
    ]);
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"] }]);
  });
});

describe("versions and bundles", () => {
  const releases: Release[] = [
    { project: "blog", source: "default", number: 1, locales: ["de-DE", "ja-JP"], note: "Initial import", by: "inger", at: "" },
    { project: "blog", source: "default", number: 2, locales: [], note: "README", by: "inger", at: "" },
    { project: "blog", source: "default", number: 3, locales: ["de-DE"], note: "", by: "roberta", at: "" },
    { project: "www", source: "default", number: 1, locales: ["de-DE"], note: "", by: "inger", at: "" },
  ];

  it("counts each language's own releases per source", () => {
    expect(localeVersion(releases, "blog", "default", "de-DE")).toBe(2);
    expect(localeVersion(releases, "blog", "default", "ja-JP")).toBe(1);
    expect(localeVersion(releases, "blog", "default", "de-DE", 2)).toBe(1);
    expect(
      nextReleases(releases, [{ project: "blog", source: "default", locales: ["ja-JP"] }], { note: "n", by: "b", at: "t" })[0]?.number,
    ).toBe(4);
  });

  it("builds one bundle with every project locale", () => {
    const ws = workspace({
      rules: [
        rule("r1", "voice", GLOBAL, "Be friendly."),
        rule("r2", "plans", BLOG, "Keep plan names.", { send: "contains", terms: ["Pro"] }),
        rule("r3", "numbers", SHARED_DE, "Decimal comma.", { send: "matches", pattern: "\\d" }),
      ],
      dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", GLOBAL, "API", { matchCase: true }), dnt("d3", GLOBAL, "data center")],
      terms: [term("t1", SHARED_DE, "data center", "Rechenzentrum")],
    });
    const bundle = buildBundle(ws, releases, "blog", "default", 3);
    expect(Object.keys(bundle.locales)).toEqual(["de-DE", "ja-JP"]);
    expect(bundle.locales["de-DE"]).toEqual({
      version: "2",
      doNotTranslate: [{ term: "Workers", ignoreCase: true }, "API"],
      preferredTranslations: { "data center": { translation: "Rechenzentrum", ignoreCase: true, inflections: true } },
      styleRules: [
        { category: "voice", instruction: "Be friendly." },
        { category: "plans", instruction: "Keep plan names.", when: { terms: ["Pro"] } },
        { category: "numbers", instruction: "Decimal comma.", when: { pattern: "\\d" } },
      ],
    });
    expect(bundle.locales["ja-JP"]?.version).toBe("1");
    expect(bundle.locales["ja-JP"]?.doNotTranslate).toContainEqual({ term: "data center", ignoreCase: true });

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
      basket: { translation: "Warenkorb", ignoreCase: true, inflections: true },
      checkout: { translation: "Kasse", ignoreCase: true, inflections: true },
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
    expect(publish(base, [change(null, mobileRule)])).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE"] }]);
    const helpRule: Entity = { kind: "rule", value: rule("h", "voice", at("blog", "global", "default"), "Explain.") };
    expect(publish(base, [change(null, helpRule)])).toEqual([{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"] }]);
    const mobileReadme: Entity = { kind: "readme", value: { scope: at("blog", "global", "mobile"), body: "Notes" } };
    expect(publish(base, [change(null, mobileReadme)])).toEqual([{ project: "blog", source: "mobile", locales: [] }]);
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
        { project: "blog", source: "default", locales: ["de-DE", "ja-JP"] },
        { project: "blog", source: "mobile", locales: ["de-DE"] },
      ],
      meta,
    );
    const second = nextReleases(first, [{ project: "blog", source: "mobile", locales: ["de-DE"] }], meta);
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
      { project: "blog", source: "default", number: 1, locales: ["de-DE", "ja-JP"], note: "", by: "", at: "" },
      { project: "blog", source: "mobile", number: 1, locales: ["de-DE"], note: "", by: "", at: "" },
      { project: "blog", source: "mobile", number: 2, locales: ["de-DE"], note: "", by: "", at: "" },
    ];
    const mobile = buildBundle(ws, releases, "blog", "mobile", 2);
    expect(mobile).toMatchObject({ project: "blog", source: "mobile", release: 2 });
    expect(Object.keys(mobile.locales)).toEqual(["de-DE"]);
    expect(mobile.locales["de-DE"]?.version).toBe("2");
    expect(mobile.locales["de-DE"]?.preferredTranslations).toEqual({
      basket: { translation: "Korb", ignoreCase: true, inflections: true },
    });
    expect(buildBundle(ws, releases, "blog", "default", 1).locales["de-DE"]?.version).toBe("1");
    expect(buildBundle(ws, releases, "blog", "nope", 1).locales).toEqual({});
  });

  it("releases a source whose README changes, and every source for a project or shared README", () => {
    const base = twoSources();
    const readme = (scope: typeof BLOG) => publish(base, [change(null, { kind: "readme", value: { scope, body: "Hi" } })]);
    expect(readme(BLOG)).toEqual([
      { project: "blog", source: "default", locales: [] },
      { project: "blog", source: "mobile", locales: [] },
    ]);
    expect(readme(at("blog", "global", "default"))).toEqual([{ project: "blog", source: "default", locales: [] }]);
    // A locale the source doesn't use releases nothing there.
    expect(readme(at("blog", "ja-JP", "mobile"))).toEqual([]);
  });

  it("keeps two projects with the same source ids and names apart", () => {
    const base = twoSources();
    const wwwDefault: Entity = { kind: "rule", value: rule("w", "voice", at("www", "de-DE", "default"), "Be brief.") };
    expect(publish(base, [change(null, wwwDefault)])).toEqual([{ project: "www", source: "default", locales: ["de-DE"] }]);
    const after = applyChanges(base, [change(null, wwwDefault)]);
    expect(buildBundle(after, [], "blog", "default", 1)).toEqual(buildBundle(base, [], "blog", "default", 1));
  });
});

describe("bundle loaded by PolyStella's glossary loader", () => {
  const BLOG_JA = { project: "blog", source: "all", locale: "ja-JP" };
  const url = "https://constellation.example.com/glossaries/blog/default.json";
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
    const first = nextReleases([], [{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"] }], meta);
    const initial = await loadFromBundle(before, first, 1);
    expect([...initial.loaded.keys()]).toEqual(["de-DE", "ja-JP"]);
    expect(initial.info).toHaveBeenCalledWith(expect.stringContaining("blog@1"));
    expect(["de-DE", "ja-JP"].map((l) => glossaryOf(initial, l).version)).toEqual(["1", "1"]);

    const changes = [change(null, { kind: "term", value: term("t3", BLOG_JA, "zone", "ゾーン") })];
    const after = applyChanges(before, changes);
    const plans = planReleases(before, after, changes);
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"] }]);
    const second = await loadFromBundle(after, [...first, ...nextReleases(first, plans, meta)], 2);

    expect(second.info).toHaveBeenCalledWith(expect.stringContaining("blog@2"));
    expect(glossaryOf(second, "de-DE")).toEqual(glossaryOf(initial, "de-DE"));
    expect(glossaryOf(second, "de-DE").version).toBe("1");
    expect(hashGlossary(glossaryOf(second, "de-DE"))).toBe(hashGlossary(glossaryOf(initial, "de-DE")));
    expect(glossaryOf(second, "ja-JP").version).toBe("2");
    expect(glossaryOf(second, "ja-JP").preferredTranslations).toEqual({
      edge: { translation: "エッジ", ignoreCase: true, inflections: true },
      zone: { translation: "ゾーン", ignoreCase: true, inflections: true },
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
    const releases = nextReleases([], [{ project: "blog", source: "mobile", locales: ["de-DE"] }], { note: "", by: "", at: "" });
    const body = JSON.stringify(buildBundle(ws, releases, "blog", "mobile", 1));
    expect(parseGlossaryBundle(JSON.parse(body), "bundle")).toMatchObject({ project: "blog", source: "mobile", release: 1 });
    const loaded = await loadGlossaries({
      config: { locales: ["de-DE", "ja-JP"], glossary: { bundle: { url: "https://c.example.com/glossaries/blog/mobile.json" } } },
      fetch: vi.fn(async () => new Response(body)),
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    expect([...loaded.keys()]).toEqual(["de-DE"]);
    expect(loaded.get("de-DE")?.preferredTranslations).toEqual({ basket: { translation: "Korb", ignoreCase: true, inflections: true } });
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
    expect(plans).toEqual([{ project: "www", source: "default", locales: ["de-DE"] }]);
  });

  it("hides a Do not translate entry behind terminology only in the locales that have the term", () => {
    const before = workspace({ terms: [term("t", SHARED_DE, "workers", "Worker")] });
    const plans = publish(before, [change(null, { kind: "dnt", value: dnt("d", GLOBAL, "Workers") })]);
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"] }]);
  });

  it("sends a shared-locale change only to projects that use that locale", () => {
    const added = (scope: typeof SHARED_DE) =>
      publish(workspace(), [change(null, { kind: "term", value: term("t", scope, "edge", "Rand") })]);
    expect(added(SHARED_DE)).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"] },
      { project: "www", source: "default", locales: ["de-DE"] },
    ]);
    expect(added(SHARED_JA)).toEqual([{ project: "blog", source: "default", locales: ["ja-JP"] }]);
    expect(added({ project: "shared", source: "all", locale: "fr-FR" })).toEqual([]);
    expect(added(BLOG_DE)).toEqual([{ project: "blog", source: "default", locales: ["de-DE"] }]);
  });

  it("moves every locale of a project when it turns a shared list off, and none when the list was empty", () => {
    const blog = project("blog", ["de-DE", "ja-JP"]);
    const off = (list: "rules" | "dnt") => ({ ...blog, useShared: { ...blog.useShared, [list]: false } });
    const switchOff = (ws: ReturnType<typeof workspace>, list: "rules" | "dnt") =>
      publish(ws, [change({ kind: "project", value: blog }, { kind: "project", value: off(list) })]);

    const before = workspace({ dnt: [dnt("d", GLOBAL, "Workers")] });
    const plans = switchOff(before, "dnt");
    expect(plans).toEqual([{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"] }]);
    expect(switchOff(before, "rules")).toEqual([]);

    const first = nextReleases([], [{ project: "blog", source: "default", locales: ["de-DE", "ja-JP"] }], meta);
    const second = nextReleases(first, plans, meta);
    const all = [...first, ...second];
    expect(["de-DE", "ja-JP"].map((l) => localeVersion(all, "blog", "default", l))).toEqual([2, 2]);
  });

  it("treats a reordered rule or Do not translate list as a change, but not reordered terminology", () => {
    const a = rule("a", "a", GLOBAL, "A");
    const b = rule("b", "b", GLOBAL, "B");
    const before = workspace({ rules: [a, b], dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", GLOBAL, "Pages")] });
    const everywhere = [
      { project: "blog", source: "default", locales: ["de-DE", "ja-JP"] },
      { project: "www", source: "default", locales: ["de-DE"] },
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
      { project: "docs", source: "default", locales: ["de-DE", "fr-FR"] },
    ]);
    expect(publish(before, [change(null, { kind: "project", value: project("empty", []) })])).toEqual([]);
  });

  it("releases nothing for a project that was deleted", () => {
    const before = workspace();
    expect(publish(before, [change({ kind: "project", value: project("www", ["de-DE"]) }, null)])).toEqual([]);
  });

  it("only releases READMEs to projects that use the README's locale or project", () => {
    const readme = (scope: typeof BLOG_DE): Entity => ({ kind: "readme", value: { scope, body: "Hi" } });
    expect(publish(workspace(), [change(null, readme({ project: "shared", source: "all", locale: "ja-JP" }))])).toEqual([
      { project: "blog", source: "default", locales: [] },
    ]);
    expect(publish(workspace(), [change(null, readme({ project: "www", source: "all", locale: "ja-JP" }))])).toEqual([]);
    expect(publish(workspace(), [change(null, readme(BLOG))])).toEqual([{ project: "blog", source: "default", locales: [] }]);
    const existing = workspace({ readmes: [{ scope: BLOG_DE, body: "Hi" }] });
    expect(publish(existing, [change(readme(BLOG_DE), null)])).toEqual([{ project: "blog", source: "default", locales: [] }]);
  });

  it("combines a README change with a glossary change in one plan", () => {
    const changes = [
      change(null, { kind: "readme", value: { scope: BLOG, body: "Hi" } }),
      change(null, { kind: "term", value: term("t", BLOG_DE, "edge", "Rand") }),
    ];
    expect(publish(workspace(), changes)).toEqual([{ project: "blog", source: "default", locales: ["de-DE"] }]);
  });
});

describe("localeVersion edge cases", () => {
  const releases: Release[] = [
    { project: "blog", source: "default", number: 1, locales: ["de-DE"], note: "", by: "", at: "" },
    { project: "www", source: "default", number: 1, locales: ["de-DE"], note: "", by: "", at: "" },
    { project: "blog", source: "default", number: 2, locales: ["de-DE"], note: "", by: "", at: "" },
  ];

  it("is 0 for an unknown project, an unused locale or release 0, and ignores other projects", () => {
    expect(localeVersion(releases, "nope", "default", "de-DE")).toBe(0);
    expect(localeVersion(releases, "blog", "default", "ja-JP")).toBe(0);
    expect(localeVersion(releases, "blog", "default", "de-DE", 0)).toBe(0);
    expect(localeVersion(releases, "www", "default", "de-DE")).toBe(1);
    expect(localeVersion(releases, "blog", "default", "de-DE", 1)).toBe(1);
  });

  it("maps match case and plurals to PolyStella's ignoreCase and inflections, sending only non-default flags", () => {
    const ws = workspace({
      dnt: [
        dnt("d1", GLOBAL, "Worker", { plurals: true }),
        dnt("d2", GLOBAL, "Pages", { plurals: false }),
        dnt("d3", GLOBAL, "API", { matchCase: true, plurals: true }),
        dnt("d4", GLOBAL, "KV", { matchCase: true }),
      ],
      terms: [
        term("t1", SHARED_DE, "zone", "Zone", { plurals: false }),
        term("t2", SHARED_DE, "edge", "Edge", { plurals: true }),
        term("t3", SHARED_DE, "Bot", "Bot", { matchCase: true }),
        term("t4", SHARED_DE, "Cache", "Cache", { matchCase: true, plurals: false }),
      ],
    });
    const glossary = buildBundle(ws, releases, "blog", "default", 3).locales["de-DE"];
    expect(glossary?.doNotTranslate).toEqual([
      { term: "Worker", ignoreCase: true, inflections: true },
      { term: "Pages", ignoreCase: true },
      { term: "API", inflections: true },
      "KV",
    ]);
    expect(glossary?.preferredTranslations).toEqual({
      zone: { translation: "Zone", ignoreCase: true },
      edge: { translation: "Edge", ignoreCase: true, inflections: true },
      Bot: { translation: "Bot", inflections: true },
      Cache: "Cache",
    });
    const parsed = parseGlossaryBundle(JSON.parse(JSON.stringify({ locales: { "de-DE": glossary } })), "bundle").locales["de-DE"];
    expect(parsed?.preferredTranslations).toEqual(glossary?.preferredTranslations);
    expect(parsed?.doNotTranslate).toEqual(expect.arrayContaining(glossary?.doNotTranslate ?? []));
  });
});

describe("plurals and match case in releases", () => {
  const everywhere = [
    { project: "blog", source: "default", locales: ["de-DE", "ja-JP"] },
    { project: "www", source: "default", locales: ["de-DE"] },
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

  it("bumps a locale when plurals moves off its default, and not when it is set to the default", () => {
    expect(edit(dntEntity(), dntEntity({ plurals: true }))).toEqual(everywhere);
    expect(edit(dntEntity(), dntEntity({ plurals: false }))).toEqual([]);
    expect(edit(dntEntity({ plurals: true }), dntEntity())).toEqual(everywhere);
    expect(edit(termEntity(), termEntity({ plurals: false }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"] },
      { project: "www", source: "default", locales: ["de-DE"] },
    ]);
    expect(edit(termEntity(), termEntity({ plurals: true }))).toEqual([]);
  });

  it("bumps a locale when match case is turned on for a term", () => {
    expect(edit(termEntity(), termEntity({ matchCase: true }))).toEqual([
      { project: "blog", source: "default", locales: ["de-DE"] },
      { project: "www", source: "default", locales: ["de-DE"] },
    ]);
  });

  it("gives a layered term its own plurals, never the lower layer's", () => {
    const glossary = (terms: ReturnType<typeof term>[]) =>
      buildBundle(workspace({ terms }), [], "blog", "default", 1).locales["de-DE"]?.preferredTranslations;
    expect(glossary([term("a", SHARED_DE, "zone", "Zone", { plurals: false }), term("b", BLOG_DE, "zone", "Zone")])).toEqual({
      zone: { translation: "Zone", ignoreCase: true, inflections: true },
    });
    expect(glossary([term("a", SHARED_DE, "zone", "Zone"), term("b", BLOG_DE, "zone", "Zone", { plurals: false })])).toEqual({
      zone: { translation: "Zone", ignoreCase: true },
    });
    expect(
      glossary([
        term("a", SHARED_DE, "zone", "Zone", { matchCase: true, plurals: false }),
        term("b", BLOG_DE, "zone", "Zona", { matchCase: true }),
      ]),
    ).toEqual({
      zone: { translation: "Zona", inflections: true },
    });
  });

  it("an off marker hides an inherited Do not translate entry whatever its flags", () => {
    const ws = workspace({
      dnt: [dnt("g", GLOBAL, "Worker", { plurals: true, matchCase: true })],
      markers: [marker("r", BLOG, "dnt", "worker", "off")],
    });
    expect(buildBundle(ws, [], "blog", "default", 1).locales["de-DE"]?.doNotTranslate).toEqual([]);
  });

  it("keeps today's case and plural matching in PolyStella, from the bundle as it is sent", () => {
    const ws = workspace({
      dnt: [
        dnt("d1", GLOBAL, "Worker", { plurals: true }),
        dnt("d2", GLOBAL, "Page"),
        dnt("d3", GLOBAL, "Queue", { plurals: false }),
        dnt("d4", GLOBAL, "API", { matchCase: true }),
      ],
      terms: [term("t1", SHARED_DE, "zone", "Zone", { plurals: false }), term("t2", SHARED_DE, "edge", "Rand")],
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
    expect(picked("WORKERS, page, Zone and Edges, with the api", "en")).toEqual(["Page", "Worker", "edge", "zone"]);
    expect(picked("The API", "en")).toEqual(["API"]);
    // Without a source language there are no plural rules, so plurals never match.
    expect(picked("Workers and edges", undefined)).toEqual([]);
  });
});

describe("source-level release edge cases", () => {
  const DEFAULT = { id: "default", name: "Help center" };
  const MOBILE = { id: "mobile", name: "Mobile app" };
  const meta = { note: "", by: "", at: "" };
  const release = (source: string, number: number, locales: string[]) => ({ project: "blog", source, number, locales, ...meta });

  it("plans a new source with the locales it uses, and nothing for the sources that stay the same", () => {
    const before = workspace({ projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: [DEFAULT] }) } });
    const plans = (sources: ContentSource[]) => {
      const entity: Entity = { kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources }) };
      return publish(before, [change({ kind: "project", value: before.projects.blog! }, entity)]);
    };
    expect(plans([DEFAULT, MOBILE])).toEqual([{ project: "blog", source: "mobile", locales: ["de-DE", "ja-JP"] }]);
    expect(plans([DEFAULT, { ...MOBILE, locales: ["ja-JP"] }])).toEqual([{ project: "blog", source: "mobile", locales: ["ja-JP"] }]);
  });

  it("releases a narrowing source without moving a version, and a widening one only for the new locale", () => {
    const wide = workspace({ projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: [DEFAULT, MOBILE] }) } });
    const narrow = workspace({
      projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: [DEFAULT, { ...MOBILE, locales: ["de-DE"] }] }) },
    });
    expect(planReleases(wide, narrow, [])).toEqual([{ project: "blog", source: "mobile", locales: [] }]);
    expect(planReleases(narrow, wide, [])).toEqual([{ project: "blog", source: "mobile", locales: ["ja-JP"] }]);
  });

  it("moves only the sources a project-level edit reaches, not one whose own layer hides it", () => {
    const base = workspace({
      projects: { blog: project("blog", ["de-DE"], { sources: [DEFAULT, MOBILE] }) },
      rules: [rule("m", "voice", at("blog", "de-DE", "mobile"), "Be brief.")],
    });
    const edit: Entity = { kind: "rule", value: rule("p", "voice", BLOG, "Be casual.") };
    expect(publish(base, [change(null, edit)])).toEqual([{ project: "blog", source: "default", locales: ["de-DE"] }]);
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
    expect(nextReleases(all, [{ project: "blog", source: "mobile", locales: [] }], meta).map((r) => r.number)).toEqual([3]);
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
