import { describe, expect, it } from "vitest";

import {
  ALL_SOURCES,
  type Change,
  type ContentSource,
  type Project,
  type Workspace,
  applyChanges,
  buildBundle,
  effectiveTerms,
  hasOtherLanguage,
  localeGlossary,
  planReleases,
  previewChanges,
  raisedReviews,
  sourceLocaleOf,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, change, dnt, inflection, marker, project, rule, term, workspace } from "./fixtures.js";

const HELP: ContentSource = { id: "default", name: "Help center" };
const FRENCH: ContentSource = { id: "guides", name: "Guides", sourceLocale: "fr-FR" };
const GUIDES_DE = at("blog", "de-DE", "guides");
const blog = (extra: Partial<Project> = {}) => project("blog", ["de-DE"], { sourceLocale: "en-GB", sources: [HELP, FRENCH], ...extra });

const base = workspace({
  projects: { blog: blog() },
  rules: [rule("tone", "tone", GLOBAL, "Be brief.")],
  dnt: [dnt("chat", GLOBAL, "Chat"), dnt("acme", BLOG, "Acme")],
  terms: [
    term("shared", SHARED_DE, "Chat", "Unterhaltung"),
    term("project", BLOG_DE, "Basket", "Warenkorb"),
    term("own", GUIDES_DE, "panier", "Warenkorb", { inflections: true }),
  ],
  inflections: [inflection("en", { words: [["child", "children"]] }), inflection("fr", { suffixes: [["", "s"]] })],
});
const preferred = (ws: Workspace, source: string) => Object.keys(localeGlossary(ws, "blog", "de-DE", source).preferredTranslations);
const reasons = (ws: Workspace) =>
  effectiveTerms(ws.terms, GUIDES_DE, ws.projects, ws.markers, { includeOff: true }).map(({ term: t, offBy }) => [
    t.id,
    typeof offBy === "object" ? offBy.id : offBy,
  ]);
const saveProject = (ws: Workspace, after: Project): Change[] => [
  change({ kind: "project", value: ws.projects.blog! }, { kind: "project", value: after }),
];

describe("sourceLocaleOf", () => {
  it("takes the source's own locale, else the project's, and the project's for its own layers", () => {
    expect(["guides", "default", ALL_SOURCES, "gone"].map((source) => sourceLocaleOf(blog(), source))).toEqual([
      "fr-FR",
      "en-GB",
      "en-GB",
      "en-GB",
    ]);
    expect(sourceLocaleOf(blog({ sourceLocale: undefined }), "default")).toBeUndefined();
  });

  it("compares languages, not regions, and only when both are known", () => {
    const of = (own: string | undefined, projects: string | undefined) =>
      hasOtherLanguage(blog({ sourceLocale: projects, sources: [{ ...HELP, sourceLocale: own }] }), "default");
    expect(of("fr-FR", "en-GB")).toBe(true);
    expect(of("en-US", "en-GB")).toBe(false);
    expect(of(undefined, "en-GB")).toBe(false);
    expect(of("fr-FR", undefined)).toBe(false);
  });
});

describe("a content source written in another language than its project", () => {
  it("drops inherited preferred translations, and keeps its own, Do not translate entries and style rules", () => {
    expect(preferred(base, "default")).toEqual(["Basket", "Chat"]);
    expect(preferred(base, "guides")).toEqual(["panier"]);
    const glossary = localeGlossary(base, "blog", "de-DE", "guides");
    // The shared "Chat" translation no longer beats Do not translate here, so the entry applies.
    expect(glossary.doNotTranslate).toEqual(["Chat", "Acme"]);
    expect(glossary.styleRules).toEqual([{ category: "tone", instruction: "Be brief." }]);
    expect(localeGlossary(base, "blog", "de-DE", "default").doNotTranslate).toEqual(["Acme"]);
  });

  it("gets its own source language's inflection rules instead of the project's", () => {
    const rulesOf = (source: string) => Object.keys(buildBundle(base, [], "blog", source, 1).inflectionRules ?? {});
    expect(rulesOf("guides")).toEqual(["fr"]);
    expect(rulesOf("default")).toEqual(["en"]);
  });

  it("turns single entries back on in the source's own layer, following later edits", () => {
    expect(reasons(base)).toEqual([
      ["project", "sourceLocale"],
      ["shared", "sourceLocale"],
      ["own", undefined],
    ]);
    const on = { ...base, markers: [marker("on", GUIDES_DE, "terms", "Basket", "on")] };
    expect(preferred(on, "guides")).toEqual(["Basket", "panier"]);
    const edited = { ...on, terms: on.terms.map((t) => (t.id === "project" ? { ...t, translation: "Korb" } : t)) };
    expect(localeGlossary(edited, "blog", "de-DE", "guides").preferredTranslations.Basket).toBe("Korb");
    // The source's own on also brings a shared entry back past a switched-off shared list.
    const noShared = { ...on, projects: { blog: blog({ useShared: { rules: true, dnt: true, terms: false } }) } };
    const both = { ...noShared, markers: [marker("on", GUIDES_DE, "terms", "Chat", "on")] };
    expect(preferred(both, "guides")).toEqual(["Chat", "panier"]);
  });

  it("isn't turned back on by the project, whose on is about its own language", () => {
    const markers = [marker("project-on", BLOG_DE, "terms", "Chat", "on")];
    const ws = { ...base, projects: { blog: blog({ useShared: { rules: true, dnt: true, terms: false } }) }, markers };
    expect(preferred(ws, "default")).toEqual(["Basket", "Chat"]);
    expect(preferred(ws, "guides")).toEqual(["panier"]);
    expect(reasons({ ...base, markers: [marker("off", GUIDES_DE, "terms", "Chat", "off")] })).toContainEqual(["shared", "off"]);
  });
});

describe("several markers and settings at once", () => {
  // The project's own layer (Basket) and the shared one (Chat) both feed Guides, which is French in an English project.
  const noShared = { ...base, projects: { blog: blog({ useShared: { rules: true, dnt: true, terms: false } }) } };
  const stacks: [string, ReturnType<typeof marker>[], string[], string[]][] = [
    // [name, markers, Help center (English), Guides (French)]
    ["none", [], ["Basket"], ["panier"]],
    [
      "the source's on beats the project's off",
      [marker("a", GUIDES_DE, "terms", "Chat", "on"), marker("b", BLOG_DE, "terms", "Chat", "off")],
      ["Basket"],
      ["Chat", "panier"],
    ],
    [
      "the source's off beats the project's on",
      [marker("a", GUIDES_DE, "terms", "Chat", "off"), marker("b", BLOG_DE, "terms", "Chat", "on")],
      ["Basket", "Chat"],
      ["panier"],
    ],
    [
      "a project on alone brings the shared one back for English only",
      [marker("a", BLOG_DE, "terms", "Chat", "on")],
      ["Basket", "Chat"],
      ["panier"],
    ],
    ["a shared on alone changes nothing", [marker("a", SHARED_DE, "terms", "Chat", "on")], ["Basket"], ["panier"]],
    [
      "a source's on stays on under project and shared ones",
      [
        marker("a", GUIDES_DE, "terms", "Chat", "on"),
        marker("b", BLOG_DE, "terms", "Chat", "off"),
        marker("c", SHARED_DE, "terms", "Chat", "on"),
      ],
      ["Basket"],
      ["Chat", "panier"],
    ],
  ];

  it.each(stacks)("lets the highest marker decide when shared is off: %s", (_name, markers, help, guides) => {
    const ws = { ...noShared, markers };
    expect([preferred(ws, "default").sort(), preferred(ws, "guides").sort()]).toEqual([help, guides]);
  });

  it("changes nothing for a project that never set a source locale, whatever its sources say", () => {
    const legacy = { ...base, projects: { blog: blog({ sourceLocale: undefined }) } };
    const everyone = ["Basket", "Chat", "panier"];
    expect(preferred(legacy, "default")).toEqual(["Basket", "Chat"]);
    expect(preferred(legacy, "guides")).toEqual(everyone);
    expect(reasons(legacy)).toEqual([
      ["project", undefined],
      ["shared", undefined],
      ["own", undefined],
    ]);
    expect(localeGlossary(legacy, "blog", "de-DE", "guides").doNotTranslate).toEqual(["Acme"]);
    // Without a project language, the host may write in any of the source's locales' languages.
    const rulesOf = (source: string) =>
      Object.keys(
        buildBundle({ ...legacy, inflections: [inflection("de", { suffixes: [["", "s"]] })] }, [], "blog", source, 1).inflectionRules ?? {},
      );
    expect([rulesOf("default"), rulesOf("guides")]).toEqual([["de"], ["de"]]);
  });
});

describe("changing a source locale", () => {
  const plan = (ws: Workspace, changes: Change[]) => planReleases(ws, applyChanges(ws, changes), changes).map((p) => [p.source, p.locales]);
  const lines = (ws: Workspace, changes: Change[]) =>
    previewChanges(ws, changes).map((d) => {
      const sources = (list: typeof d.added) => list.flatMap((l) => (l.list === "preferredTranslations" ? [l.source] : []));
      return [d.source, sources(d.removed), sources(d.added)];
    });

  it("releases the source whose own changes and lists what leaves and comes back", () => {
    const inherits = { ...base, projects: { blog: blog({ sources: [HELP, { id: "guides", name: "Guides" }] }) } };
    const toFrench = saveProject(inherits, blog());
    expect(plan(inherits, toFrench)).toEqual([["guides", ["de-DE"]]]);
    expect(lines(inherits, toFrench)).toEqual([["guides", ["Basket", "Chat"], []]]);
    expect(lines(base, saveProject(base, blog({ sources: [HELP, { id: "guides", name: "Guides" }] })))).toEqual([
      ["guides", [], ["Basket", "Chat"]],
    ]);
    expect(raisedReviews(inherits, applyChanges(inherits, toFrench))).toEqual([]);
  });

  it("lists the Do not translate entry that applies again beside the preferred translations that leave", () => {
    const inherits = { ...base, projects: { blog: blog({ sources: [HELP, { id: "guides", name: "Guides" }] }) } };
    const [diff] = previewChanges(inherits, saveProject(inherits, blog()));
    const listed = (lines: NonNullable<typeof diff>["added"]) => lines.flatMap((l) => (l.list === "doNotTranslate" ? [l.entry] : []));
    expect([diff?.source, listed(diff?.added ?? []), listed(diff?.removed ?? [])]).toEqual(["guides", ["Chat"], []]);
  });

  it("moves no locale for another region of the same language, and releases nothing for making the project's explicit", () => {
    for (const sourceLocale of ["fr-CA", "fr"]) {
      const change = saveProject(base, blog({ sources: [HELP, { ...FRENCH, sourceLocale }] }));
      expect([plan(base, change), previewChanges(base, change)]).toEqual([[["guides", []]], []]);
    }
    const explicit = saveProject(base, blog({ sources: [{ ...HELP, sourceLocale: "en-GB" }, FRENCH] }));
    expect(plan(base, explicit)).toEqual([]);
  });

  it("lists, per source, what a new project source locale turns off or back on in sources with their own", () => {
    const sources = [HELP, FRENCH, { id: "legal", name: "Legal", sourceLocale: "en-US" }];
    const ws = { ...base, projects: { blog: blog({ sources }) } };
    const toFrench = saveProject(ws, blog({ sources, sourceLocale: "fr-CA" }));
    // Help center follows the project, so its entries stay; Guides now matches it and Legal no longer does.
    expect(lines(ws, toFrench)).toEqual([
      ["guides", [], ["Basket", "Chat"]],
      ["legal", ["Basket", "Chat"], []],
    ]);
    expect(plan(ws, toFrench)).toEqual([
      ["default", []],
      ["guides", ["de-DE"]],
      ["legal", ["de-DE"]],
    ]);
  });
});
