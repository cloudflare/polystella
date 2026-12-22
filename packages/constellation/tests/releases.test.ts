import { parseGlossaryBundle, selectGlossaryForText } from "@cloudflare/polystella-core";
import { hashGlossary, loadGlossaries } from "@cloudflare/polystella-core/cli/glossary";
import { describe, expect, it, vi } from "vitest";

import {
  ALL_SOURCES,
  type Change,
  type Entity,
  type Release,
  applyChanges,
  buildBundle,
  changedSources,
  localeGlossary,
  localeVersion,
  nextReleases,
  planReleases,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, change, dnt, marker, rule, project, term, workspace } from "./fixtures.js";

const publish = (before: ReturnType<typeof workspace>, changes: Change[]) => planReleases(before, applyChanges(before, changes), changes);

describe("planReleases", () => {
  it("sends a global change to every project and locale", () => {
    const plans = publish(workspace(), [change(null, { kind: "rule", value: rule("r", "r", GLOBAL, "x") })]);
    expect(plans).toEqual([
      { project: "blog", locales: ["de-DE", "ja-JP"] },
      { project: "www", locales: ["de-DE"] },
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
      { project: "blog", locales: [] },
      { project: "www", locales: [] },
    ]);
  });

  it("counts a locale the project just added", () => {
    const before = workspace({ projects: { blog: project("blog", ["de-DE"]) } });
    const plans = publish(before, [
      change({ kind: "project", value: project("blog", ["de-DE"]) }, { kind: "project", value: project("blog", ["de-DE", "ja-JP"]) }),
    ]);
    expect(plans).toEqual([{ project: "blog", locales: ["ja-JP"] }]);
  });
});

describe("versions and bundles", () => {
  const releases: Release[] = [
    { project: "blog", number: 1, locales: ["de-DE", "ja-JP"], note: "Initial import", by: "inger", at: "" },
    { project: "blog", number: 2, locales: [], note: "README", by: "inger", at: "" },
    { project: "blog", number: 3, locales: ["de-DE"], note: "", by: "roberta", at: "" },
    { project: "www", number: 1, locales: ["de-DE"], note: "", by: "inger", at: "" },
  ];

  it("counts each language's own releases per project", () => {
    expect(localeVersion(releases, "blog", "de-DE")).toBe(2);
    expect(localeVersion(releases, "blog", "ja-JP")).toBe(1);
    expect(localeVersion(releases, "blog", "de-DE", 2)).toBe(1);
    expect(nextReleases(releases, [{ project: "blog", locales: ["ja-JP"] }], { note: "n", by: "b", at: "t" })[0]?.number).toBe(4);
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
    const bundle = buildBundle(ws, releases, "blog", 3);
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

describe("content sources in the project bundle", () => {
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
    const bundle = buildBundle(ws, [], "blog", 1);
    expect(Object.keys(bundle.locales)).toEqual(["de-DE", "ja-JP"]);
    expect(bundle.locales["de-DE"]?.preferredTranslations).toEqual({
      basket: "Warenkorb",
      checkout: "Kasse",
    });
    expect(bundle).not.toHaveProperty("source");
  });

  it("carries the default source's locales when it narrows them", () => {
    const narrowed = [{ id: "default", name: "Default", locales: ["ja-JP"] }];
    const ws = workspace({ projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: narrowed }) } });
    expect(Object.keys(buildBundle(ws, [], "blog", 1).locales)).toEqual(["ja-JP"]);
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
    expect(Object.keys(buildBundle(ws, [], "blog", 1).locales["de-DE"]?.preferredTranslations ?? {})).toEqual(["Pages"]);
  });

  it("gives a one-source project the same bundle as its project-wide view", () => {
    const ws = workspace({
      rules: [rule("g", "voice", GLOBAL, "Be friendly."), rule("b", "voice", BLOG, "Be casual.")],
      dnt: [dnt("d", GLOBAL, "Workers")],
      markers: [marker("rm", BLOG_DE, "dnt", "Workers", "off")],
      terms: [term("t", BLOG_DE, "edge", "Rand")],
    });
    for (const locale of ["de-DE", "ja-JP"]) {
      expect(buildBundle(ws, [], "blog", 1).locales[locale]).toEqual({ version: "0", ...localeGlossary(ws, "blog", locale, ALL_SOURCES) });
    }
  });

  it("releases nothing for edits that only a non-default source sees", () => {
    const base = twoSources();
    const mobileRule: Entity = { kind: "rule", value: rule("m", "voice", at("blog", "de-DE", "mobile"), "Be brief.") };
    expect(publish(base, [change(null, mobileRule)])).toEqual([]);
    const helpRule: Entity = { kind: "rule", value: rule("h", "voice", at("blog", "global", "default"), "Explain.") };
    expect(publish(base, [change(null, helpRule)])).toEqual([{ project: "blog", locales: ["de-DE", "ja-JP"] }]);
    const mobileReadme: Entity = { kind: "readme", value: { scope: at("blog", "global", "mobile"), body: "Notes" } };
    expect(publish(base, [change(null, mobileReadme)])).toEqual([]);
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

  it("keeps two projects with the same source ids and names apart", () => {
    const base = twoSources();
    const wwwDefault: Entity = { kind: "rule", value: rule("w", "voice", at("www", "de-DE", "default"), "Be brief.") };
    expect(publish(base, [change(null, wwwDefault)])).toEqual([{ project: "www", locales: ["de-DE"] }]);
    const after = applyChanges(base, [change(null, wwwDefault)]);
    expect(buildBundle(after, [], "blog", 1)).toEqual(buildBundle(base, [], "blog", 1));
  });
});

describe("bundle loaded by PolyStella's glossary loader", () => {
  const BLOG_JA = { project: "blog", source: "all", locale: "ja-JP" };
  const url = "https://constellation.example.com/glossaries/blog.json";
  const meta = { note: "", by: "inger", at: "" };

  const loadFromBundle = async (ws: ReturnType<typeof workspace>, releases: Release[], projectRelease: number) => {
    const body = JSON.stringify(buildBundle(ws, releases, "blog", projectRelease));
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
    const first = nextReleases([], [{ project: "blog", locales: ["de-DE", "ja-JP"] }], meta);
    const initial = await loadFromBundle(before, first, 1);
    expect([...initial.loaded.keys()]).toEqual(["de-DE", "ja-JP"]);
    expect(initial.info).toHaveBeenCalledWith(expect.stringContaining("blog@1"));
    expect(["de-DE", "ja-JP"].map((l) => glossaryOf(initial, l).version)).toEqual(["1", "1"]);

    const changes = [change(null, { kind: "term", value: term("t3", BLOG_JA, "zone", "ゾーン") })];
    const after = applyChanges(before, changes);
    const plans = planReleases(before, after, changes);
    expect(plans).toEqual([{ project: "blog", locales: ["ja-JP"] }]);
    const second = await loadFromBundle(after, [...first, ...nextReleases(first, plans, meta)], 2);

    expect(second.info).toHaveBeenCalledWith(expect.stringContaining("blog@2"));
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

describe("planReleases edge cases", () => {
  const SHARED_JA = { project: "shared", source: "all", locale: "ja-JP" };
  const meta = { note: "", by: "inger", at: "" };
  const ruleEntity = (r: ReturnType<typeof rule>): Entity => ({ kind: "rule", value: r });

  it("releases nothing for a project whose override hides an edit", () => {
    const voice = rule("g", "voice", GLOBAL, "Be friendly.");
    const before = workspace({ rules: [voice, rule("b", "voice", BLOG, "Be casual.")] });
    const plans = publish(before, [change(ruleEntity(voice), ruleEntity({ ...voice, instruction: "Be warm." }))]);
    expect(plans).toEqual([{ project: "www", locales: ["de-DE"] }]);
  });

  it("hides a Do not translate entry behind terminology only in the locales that have the term", () => {
    const before = workspace({ terms: [term("t", SHARED_DE, "workers", "Worker", { ignoreCase: true })] });
    const plans = publish(before, [change(null, { kind: "dnt", value: dnt("d", GLOBAL, "Workers") })]);
    expect(plans).toEqual([{ project: "blog", locales: ["ja-JP"] }]);
  });

  it("sends a shared-locale change only to projects that use that locale", () => {
    const added = (scope: typeof SHARED_DE) =>
      publish(workspace(), [change(null, { kind: "term", value: term("t", scope, "edge", "Rand") })]);
    expect(added(SHARED_DE)).toEqual([
      { project: "blog", locales: ["de-DE"] },
      { project: "www", locales: ["de-DE"] },
    ]);
    expect(added(SHARED_JA)).toEqual([{ project: "blog", locales: ["ja-JP"] }]);
    expect(added({ project: "shared", source: "all", locale: "fr-FR" })).toEqual([]);
    expect(added(BLOG_DE)).toEqual([{ project: "blog", locales: ["de-DE"] }]);
  });

  it("moves every locale of a project when it turns a shared list off, and none when the list was empty", () => {
    const blog = project("blog", ["de-DE", "ja-JP"]);
    const off = (list: "rules" | "dnt") => ({ ...blog, useShared: { ...blog.useShared, [list]: false } });
    const switchOff = (ws: ReturnType<typeof workspace>, list: "rules" | "dnt") =>
      publish(ws, [change({ kind: "project", value: blog }, { kind: "project", value: off(list) })]);

    const before = workspace({ dnt: [dnt("d", GLOBAL, "Workers")] });
    const plans = switchOff(before, "dnt");
    expect(plans).toEqual([{ project: "blog", locales: ["de-DE", "ja-JP"] }]);
    expect(switchOff(before, "rules")).toEqual([]);

    const first = nextReleases([], [{ project: "blog", locales: ["de-DE", "ja-JP"] }], meta);
    const second = nextReleases(first, plans, meta);
    const all = [...first, ...second];
    expect(["de-DE", "ja-JP"].map((l) => localeVersion(all, "blog", l))).toEqual([2, 2]);
  });

  it("treats a reordered rule or Do not translate list as a change, but not reordered terminology", () => {
    const a = rule("a", "a", GLOBAL, "A");
    const b = rule("b", "b", GLOBAL, "B");
    const before = workspace({ rules: [a, b], dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", GLOBAL, "Pages")] });
    const everywhere = [
      { project: "blog", locales: ["de-DE", "ja-JP"] },
      { project: "www", locales: ["de-DE"] },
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
    expect(publish(before, [change(null, { kind: "project", value: docs })])).toEqual([{ project: "docs", locales: ["de-DE", "fr-FR"] }]);
    expect(publish(before, [change(null, { kind: "project", value: project("empty", []) })])).toEqual([]);
  });

  it("releases nothing for a project that was deleted", () => {
    const before = workspace();
    expect(publish(before, [change({ kind: "project", value: project("www", ["de-DE"]) }, null)])).toEqual([]);
  });

  it("only releases READMEs to projects that use the README's locale or project", () => {
    const readme = (scope: typeof BLOG_DE): Entity => ({ kind: "readme", value: { scope, body: "Hi" } });
    expect(publish(workspace(), [change(null, readme({ project: "shared", source: "all", locale: "ja-JP" }))])).toEqual([
      { project: "blog", locales: [] },
    ]);
    expect(publish(workspace(), [change(null, readme({ project: "www", source: "all", locale: "ja-JP" }))])).toEqual([]);
    expect(publish(workspace(), [change(null, readme(BLOG))])).toEqual([{ project: "blog", locales: [] }]);
    const existing = workspace({ readmes: [{ scope: BLOG_DE, body: "Hi" }] });
    expect(publish(existing, [change(readme(BLOG_DE), null)])).toEqual([{ project: "blog", locales: [] }]);
  });

  it("combines a README change with a glossary change in one plan", () => {
    const changes = [
      change(null, { kind: "readme", value: { scope: BLOG, body: "Hi" } }),
      change(null, { kind: "term", value: term("t", BLOG_DE, "edge", "Rand") }),
    ];
    expect(publish(workspace(), changes)).toEqual([{ project: "blog", locales: ["de-DE"] }]);
  });
});

describe("localeVersion edge cases", () => {
  const releases: Release[] = [
    { project: "blog", number: 1, locales: ["de-DE"], note: "", by: "", at: "" },
    { project: "www", number: 1, locales: ["de-DE"], note: "", by: "", at: "" },
    { project: "blog", number: 2, locales: ["de-DE"], note: "", by: "", at: "" },
  ];

  it("is 0 for an unknown project, an unused locale or release 0, and ignores other projects", () => {
    expect(localeVersion(releases, "nope", "de-DE")).toBe(0);
    expect(localeVersion(releases, "blog", "ja-JP")).toBe(0);
    expect(localeVersion(releases, "blog", "de-DE", 0)).toBe(0);
    expect(localeVersion(releases, "www", "de-DE")).toBe(1);
    expect(localeVersion(releases, "blog", "de-DE", 1)).toBe(1);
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
    const glossary = buildBundle(ws, releases, "blog", 3).locales["de-DE"];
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
      buildBundle(workspace({ terms: [term("t", SHARED_DE, "zone", "Zone", { otherTranslations: extra })] }), [], "blog", 1).locales[
        "de-DE"
      ]?.preferredTranslations;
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
    const sent = JSON.parse(JSON.stringify(buildBundle(ws, releases, "blog", 3)));
    const parsed = parseGlossaryBundle(sent, "bundle").locales["de-DE"];
    expect(parsed?.doNotTranslate).toEqual(expect.arrayContaining(sent.locales["de-DE"].doNotTranslate));
    expect(parsed?.doNotTranslate).toHaveLength(3);
    expect(parsed?.preferredTranslations).toEqual(sent.locales["de-DE"].preferredTranslations);
    expect(parsed?.preferredTranslations.zone).toEqual({ translation: ["Zone", "Gebiet"], ignoreCase: true });
  });
});

describe("matching flags in releases", () => {
  const everywhere = [
    { project: "blog", locales: ["de-DE", "ja-JP"] },
    { project: "www", locales: ["de-DE"] },
  ];
  const german = [
    { project: "blog", locales: ["de-DE"] },
    { project: "www", locales: ["de-DE"] },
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
      buildBundle(workspace({ terms }), [], "blog", 1).locales["de-DE"]?.preferredTranslations;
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
    expect(buildBundle(ws, [], "blog", 1).locales["de-DE"]?.doNotTranslate).toEqual([]);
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
    const sent = JSON.parse(JSON.stringify(buildBundle(ws, [], "blog", 1)));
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
      buildBundle(workspace({ dnt: [dnt("d", GLOBAL, "Worker", extra)] }), [], "blog", 1).locales["de-DE"]?.doNotTranslate;
    expect(flags({ ignoreCase: false, inflections: false, warnOnly: false })).toEqual(["Worker"]);
    expect(flags({ inflections: true, warnOnly: true })).toEqual([{ term: "Worker", inflections: true }]);
    expect(flags({ inflections: false, warnOnly: true })).toEqual([{ term: "Worker", warnOnly: true }]);
  });
});
