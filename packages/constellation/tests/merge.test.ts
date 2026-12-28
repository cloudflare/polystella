import { describe, expect, it } from "vitest";

import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  type DntEntry,
  type Marker,
  type OffReason,
  PERMISSIONS,
  type Permission,
  type ServiceAccount,
  type Term,
  accountCan,
  accountGrantProblem,
  canPublish,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  findOwnTerm,
  layersFor,
  scopeKey,
  termsOverlap,
  translationsOf,
  type Rule,
  type Scope,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, dnt, marker, rule, project, term, workspace } from "./fixtures.js";

/** The id of the marker that turns a row off, or "useShared". */
const offId = (r: { offBy?: OffReason | undefined }): string | undefined => (typeof r.offBy === "object" ? r.offBy.id : r.offBy);

describe("layersFor", () => {
  it("orders source·locale, source, project·locale, project, shared·locale, global", () => {
    expect(layersFor(at("blog", "de-DE", "mobile")).map(scopeKey)).toEqual([
      "blog:mobile:de-DE",
      "blog:mobile:global",
      "blog:all:de-DE",
      "blog:all:global",
      "shared:all:de-DE",
      "shared:all:global",
    ]);
    expect(layersFor(at("blog", "global", "mobile")).map(scopeKey)).toEqual(["blog:mobile:global", "blog:all:global", "shared:all:global"]);
  });

  it("drops repeats for project and shared views", () => {
    expect(layersFor(BLOG_DE).map(scopeKey)).toEqual(["blog:all:de-DE", "blog:all:global", "shared:all:de-DE", "shared:all:global"]);
    expect(layersFor(BLOG).map(scopeKey)).toEqual(["blog:all:global", "shared:all:global"]);
    expect(layersFor(SHARED_DE).map(scopeKey)).toEqual(["shared:all:de-DE", "shared:all:global"]);
    expect(layersFor(GLOBAL).map(scopeKey)).toEqual(["shared:all:global"]);
  });
});

describe("six layers", () => {
  const projects = {
    blog: project("blog", ["de-DE"], {
      sources: [
        { id: "default", name: "Default" },
        { id: "mobile", name: "Mobile" },
      ],
    }),
  };
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  // Highest priority first, as the design decides: scope wins first, then locale within that scope.
  const SIX = [MOBILE_DE, at("blog", "global", "mobile"), BLOG_DE, BLOG, SHARED_DE, GLOBAL];

  it("a rule comes from the highest of the six layers that has it", () => {
    const rules = SIX.map((scope, i) => rule(`r${i}`, "voice", scope, `layer ${i}`));
    for (let top = 0; top < SIX.length; top++) {
      const [winner] = effectiveRules(rules.slice(top), MOBILE_DE, projects, []);
      expect(winner?.rule.id, `without the top ${top} layers`).toBe(`r${top}`);
      expect(winner?.replaces.map((r) => r.id)).toEqual(rules.slice(top + 1).map((r) => r.id));
    }
  });

  it("scope beats locale: a source-wide rule beats the project's locale rule, and the source's locale rule beats both", () => {
    const formal = rule("formal", "tone", BLOG_DE, "Use formal German.");
    const casual = rule("casual", "tone", at("blog", "global", "mobile"), "Be casual everywhere.");
    expect(effectiveRules([formal, casual], MOBILE_DE, projects, [])[0]?.rule.id).toBe("casual");
    const short = rule("short", "tone", MOBILE_DE, "Be brief in German.");
    expect(effectiveRules([formal, casual, short], MOBILE_DE, projects, [])[0]?.rule.id).toBe("short");
    // The project view and the default source don't see the mobile source's rule.
    expect(effectiveRules([formal, casual], BLOG_DE, projects, [])[0]?.rule.id).toBe("formal");
    expect(effectiveRules([formal, casual], at("blog", "de-DE", "default"), projects, [])[0]?.rule.id).toBe("formal");
  });

  it("a preferred translation comes from the source, then the project, then shared, for the view's locale", () => {
    const terms = [
      term("shared", SHARED_DE, "basket", "Korb"),
      term("project", BLOG_DE, "basket", "Warenkorb"),
      term("source", MOBILE_DE, "basket", "Korb (kurz)"),
    ];
    const winner = (list: typeof terms, view = MOBILE_DE) => effectiveTerms(list, view, projects, []).map((e) => e.term.id);
    expect(winner(terms)).toEqual(["source"]);
    expect(winner(terms.slice(0, 2))).toEqual(["project"]);
    expect(winner(terms.slice(0, 1))).toEqual(["shared"]);
    expect(winner(terms, BLOG_DE)).toEqual(["project"]);
    expect(winner(terms, at("blog", "ja-JP", "mobile"))).toEqual([]);
  });

  it("a source turns inherited Do not translate terms off, but a lower layer can't turn off a source's own term", () => {
    const result = effectiveDnt(
      [dnt("global", GLOBAL, "Workers"), dnt("project", BLOG, "Pages"), dnt("source", MOBILE_DE, "R2")],
      [],
      MOBILE_DE,
      projects,
      [
        marker("rm-workers", at("blog", "global", "mobile"), "dnt", "Workers", "off"),
        marker("rm-pages", MOBILE_DE, "dnt", "Pages", "off"),
        marker("rm-r2", BLOG_DE, "dnt", "R2", "off"),
      ],
      { includeOff: true },
    );
    expect(result.map((r) => [r.entry.id, offId(r)])).toEqual([
      ["global", "rm-workers"],
      ["project", "rm-pages"],
      ["source", undefined],
    ]);
  });

  it("ignores sibling sources and same-named sources of other projects", () => {
    const both = {
      ...projects,
      www: project("www", ["de-DE"], {
        sources: [
          { id: "default", name: "Default" },
          { id: "mobile", name: "Mobile" },
        ],
      }),
    };
    const rules = [
      rule("g", "voice", GLOBAL, "g"),
      rule("sibling", "voice", at("blog", "de-DE", "default"), "sibling"),
      rule("other", "voice", at("www", "de-DE", "mobile"), "other project"),
    ];
    expect(effectiveRules(rules, MOBILE_DE, both, []).map((e) => e.rule.id)).toEqual(["g"]);
    expect(effectiveRules(rules, at("www", "de-DE", "mobile"), both, []).map((e) => e.rule.id)).toEqual(["other"]);
  });

  it("switching off shared rules drops only the two shared layers from a source view", () => {
    const off = { blog: { ...projects.blog, useShared: { rules: false, dnt: true, terms: true } } };
    const rules = SIX.map((scope, i) => rule(`r${i}`, `rule${i}`, scope, `layer ${i}`));
    expect(effectiveRules(rules, MOBILE_DE, off, []).map((e) => e.rule.id)).toEqual(["r0", "r1", "r2", "r3"]);
  });
});

describe("effectiveRules", () => {
  const rules = [
    rule("g-voice", "voice", GLOBAL, "Be friendly."),
    rule("g-dates", "dates", GLOBAL, "ISO dates."),
    rule("b-voice", "voice", BLOG, "Be casual."),
  ];

  it("takes each ruleId from the highest layer and keeps first-defined order", () => {
    const result = effectiveRules(rules, BLOG_DE, workspace().projects, []);
    expect(result.map((e) => e.rule.id)).toEqual(["b-voice", "g-dates"]);
    expect(result[0]?.replaces.map((r) => r.id)).toEqual(["g-voice"]);
  });

  it("drops shared layers when the project switched shared rules off", () => {
    const projects = { blog: project("blog", ["de-DE"], { useShared: { rules: false, dnt: true, terms: true } }) };
    expect(effectiveRules(rules, BLOG_DE, projects, []).map((e) => e.rule.id)).toEqual(["b-voice"]);
  });
});

describe("effectiveTerms", () => {
  it("lets a project term replace a shared one and ignores other locales", () => {
    const terms = [
      term("s1", SHARED_DE, "data center", "Rechenzentrum"),
      term("b1", BLOG_DE, "Data Center", "RZ", { ignoreCase: true }),
      term("j1", { project: "shared", source: "all", locale: "ja-JP" }, "data center", "データセンター"),
    ];
    const result = effectiveTerms(terms, BLOG_DE, workspace().projects, []);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([["b1", ["s1"]]]);
    expect(effectiveTerms(terms, BLOG, workspace().projects, [])).toEqual([]);
  });

  it("keeps exact-case terms that differ in case apart", () => {
    const terms = [term("a", SHARED_DE, "API", "API"), term("b", SHARED_DE, "api", "Schnittstelle")];
    expect(effectiveTerms(terms, BLOG_DE, workspace().projects, [])).toHaveLength(2);
  });
});

describe("effectiveDnt", () => {
  it("adds lists up, applies off markers and lets preferred translations win", () => {
    const entries = [dnt("g1", GLOBAL, "Workers"), dnt("g2", GLOBAL, "Pages"), dnt("b1", BLOG, "Blog")];
    const terms = [term("t1", SHARED_DE, "Workers", "Worker")];
    const off = [marker("b2", BLOG_DE, "dnt", "pages", "off", { ignoreCase: true })];
    const result = effectiveDnt(entries, terms, BLOG_DE, workspace().projects, off, { includeOff: true });
    expect(result.map((r) => r.entry.id)).toEqual(["g1", "g2", "b1"]);
    expect(result.find((r) => r.entry.id === "g1")?.beatenBy?.id).toBe("t1");
    expect(offId(result.find((r) => r.entry.id === "g2") ?? {})).toBe("b2");
    expect(effectiveDnt(entries, terms, BLOG_DE, workspace().projects, off).map((r) => r.entry.id)).toEqual(["g1", "b1"]);
  });

  it("flags case-insensitive duplicates within one layer; a higher layer's entry replaces the ones it overlaps", () => {
    const result = effectiveDnt(
      [dnt("a", GLOBAL, "Workers", { ignoreCase: true }), dnt("b", GLOBAL, "workers", { ignoreCase: true })],
      [],
      BLOG_DE,
      workspace().projects,
      [],
    );
    expect(result.map((r) => r.duplicateOf)).toEqual(["workers", "Workers"]);
    const replaced = effectiveDnt([dnt("a", GLOBAL, "Workers", { ignoreCase: true }), dnt("b", BLOG, "WORKERS")], [], BLOG_DE, {}, []);
    expect(replaced.map((r) => [r.entry.id, r.replaces.map((x) => x.id), r.duplicateOf])).toEqual([["b", ["a"], undefined]]);
  });
});

describe("canPublish", () => {
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const MOBILE_ALL = at("blog", "global", "mobile");
  const DOCS_DE = at("blog", "de-DE", "docs");
  const grant = (project: string, source: string, locale: string) => [{ project, source, locale }];

  it("matches wildcards per project, source and locale", () => {
    expect(canPublish(grant("*", "*", "*"), BLOG_DE, [])).toBe(true);
    expect(canPublish(grant("*", "*", "*"), MOBILE_DE, [])).toBe(true);
    expect(canPublish(grant("shared", "*", "de-DE"), SHARED_DE, [])).toBe(true);
    expect(canPublish(grant("shared", "*", "de-DE"), GLOBAL, [])).toBe(false);
    expect(canPublish(grant("blog", "*", "*"), BLOG_DE, [])).toBe(true);
  });

  it("lets a project grant cover the project's own layers and every one of its sources", () => {
    for (const scope of [BLOG, BLOG_DE, MOBILE_DE, MOBILE_ALL, DOCS_DE]) expect(canPublish(grant("blog", "*", "*"), scope, [])).toBe(true);
    expect(canPublish(grant("blog", "*", "*"), at("www", "de-DE", "mobile"), [])).toBe(false);
    expect(canPublish(grant("blog", "*", "*"), SHARED_DE, [])).toBe(false);
  });

  it("keeps a source grant to that source's own layers", () => {
    const mobile = grant("blog", "mobile", "*");
    expect(canPublish(mobile, MOBILE_DE, [])).toBe(true);
    expect(canPublish(mobile, MOBILE_ALL, [])).toBe(true);
    // Not a sibling source, the project's layers, shared layers, or the same source id in another project.
    expect(canPublish(mobile, DOCS_DE, [])).toBe(false);
    expect(canPublish(mobile, BLOG_DE, [])).toBe(false);
    expect(canPublish(mobile, BLOG, [])).toBe(false);
    expect(canPublish(mobile, SHARED_DE, [])).toBe(false);
    expect(canPublish(mobile, GLOBAL, [])).toBe(false);
    expect(canPublish(mobile, at("www", "de-DE", "mobile"), [])).toBe(false);
  });

  it("never treats ALL_SOURCES in a grant as covering project or shared layers", () => {
    expect(canPublish(grant("blog", ALL_SOURCES, "*"), BLOG_DE, [])).toBe(false);
    expect(canPublish(grant("shared", ALL_SOURCES, "*"), SHARED_DE, [])).toBe(false);
    expect(canPublish(grant("*", ALL_SOURCES, "*"), GLOBAL, [])).toBe(false);
  });

  it("keeps a one-locale grant off other locales and the all-locales layer", () => {
    const german = grant("blog", "*", "de-DE");
    expect(canPublish(german, BLOG_DE, [])).toBe(true);
    expect(canPublish(german, MOBILE_DE, [])).toBe(true);
    expect(canPublish(german, at("blog", "ja-JP"), [])).toBe(false);
    expect(canPublish(german, BLOG, [])).toBe(false);
    expect(canPublish(grant("blog", "mobile", "de-DE"), MOBILE_ALL, [])).toBe(false);
  });

  it("covers nothing with a grant for a deleted source, or a stored grant without a source", () => {
    const retired = [{ project: "blog", source: "mobile" }];
    expect(canPublish(grant("blog", "mobile", "*"), MOBILE_DE, retired)).toBe(false);
    expect(canPublish(grant("blog", "mobile", "*"), MOBILE_ALL, retired)).toBe(false);
    // Retiring blog's mobile doesn't touch other sources or another project's mobile.
    expect(canPublish(grant("www", "mobile", "*"), at("www", "de-DE", "mobile"), retired)).toBe(true);
    expect(canPublish(grant("blog", "*", "*"), DOCS_DE, retired)).toBe(true);
    const legacy = [{ project: "*", locale: "*" }] as unknown as Parameters<typeof canPublish>[0];
    expect(canPublish(legacy, BLOG_DE, [])).toBe(false);
    expect(canPublish(legacy, MOBILE_DE, [])).toBe(false);
  });

  it("covers nothing in a deleted project, whose sources are all retired, except with an all-projects grant", () => {
    const gone = [
      { project: "blog", source: "default" },
      { project: "blog", source: "mobile" },
    ];
    expect(canPublish(grant("blog", "*", "*"), BLOG_DE, gone)).toBe(false);
    expect(canPublish(grant("blog", "*", "*"), MOBILE_DE, gone)).toBe(false);
    expect(canPublish(grant("*", "*", "*"), BLOG_DE, gone)).toBe(true);
    expect(canPublish(grant("www", "*", "*"), at("www", "de-DE"), gone)).toBe(true);
  });
});

describe("accountCan", () => {
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const DEFAULT_ALL = at("blog", "global", "default");
  const account = (grants: AccountGrant[], disabled = false): ServiceAccount => ({ id: "a", name: "CI", grants, disabled });
  const grant = (project: string, source: string, locale: string, permissions: Permission[]): AccountGrant => ({
    project,
    source,
    locale,
    permissions,
  });

  it("counts only the grants that list the permission", () => {
    const ci = account([grant("blog", "default", "*", ["glossary:read"]), grant("blog", "mobile", "de-DE", ["glossary:draft"])]);
    expect(accountCan(ci, "glossary:read", DEFAULT_ALL, [])).toBe(true);
    expect(accountCan(ci, "glossary:draft", DEFAULT_ALL, [])).toBe(false);
    expect(accountCan(ci, "glossary:draft", MOBILE_DE, [])).toBe(true);
    expect(accountCan(ci, "glossary:read", MOBILE_DE, [])).toBe(false);
    expect(accountCan(ci, "usage:read", DEFAULT_ALL, [])).toBe(false);
  });

  it("never lets translate read or draft glossaries", () => {
    const translator = account([grant("*", "*", "*", ["translate"])]);
    for (const scope of [DEFAULT_ALL, MOBILE_DE, BLOG, GLOBAL]) {
      expect(accountCan(translator, "translate", scope, [])).toBe(true);
      expect(accountCan(translator, "glossary:read", scope, [])).toBe(false);
      expect(accountCan(translator, "glossary:draft", scope, [])).toBe(false);
    }
  });

  it("lets a disabled account do nothing", () => {
    const off = account([grant("*", "*", "*", [...PERMISSIONS])], true);
    for (const permission of PERMISSIONS) expect(accountCan(off, permission, DEFAULT_ALL, [])).toBe(false);
  });

  it("keeps the people rules for sources: no project layers for a source grant, nothing for a deleted source", () => {
    const mobile = account([grant("blog", "mobile", "*", ["glossary:draft"])]);
    expect(accountCan(mobile, "glossary:draft", BLOG_DE, [])).toBe(false);
    expect(accountCan(mobile, "glossary:draft", at("blog", "de-DE", "docs"), [])).toBe(false);
    expect(accountCan(mobile, "glossary:draft", MOBILE_DE, [{ project: "blog", source: "mobile" }])).toBe(false);
  });

  it("lets no permission of a grant naming a deleted project or source cover anything", () => {
    const wholeBlog = account([grant("blog", "*", "*", [...PERMISSIONS])]);
    const mobile = account([grant("blog", "mobile", "*", [...PERMISSIONS])]);
    // Deleting a project retires all its sources, default included.
    const blogDeleted = ["default", "mobile"].map((source) => ({ project: "blog", source }));
    const mobileDeleted = [{ project: "blog", source: "mobile" }];
    for (const permission of PERMISSIONS) {
      for (const scope of [DEFAULT_ALL, MOBILE_DE, BLOG, BLOG_DE]) {
        expect(accountCan(wholeBlog, permission, scope, blogDeleted), permission).toBe(false);
        expect(accountCan(mobile, permission, scope, blogDeleted), permission).toBe(false);
      }
      expect(accountCan(mobile, permission, at("blog", "global", "mobile"), mobileDeleted), permission).toBe(false);
      expect(accountCan(mobile, permission, at("blog", "global", "mobile"), []), permission).toBe(true);
      expect(accountCan(wholeBlog, permission, DEFAULT_ALL, mobileDeleted), permission).toBe(true);
    }
  });

  it("needs locale * for glossary:read and usage:read", () => {
    expect(accountGrantProblem(grant("blog", "*", "de-DE", ["glossary:read"]))).toMatch(/locale "\*"/);
    expect(accountGrantProblem(grant("blog", "*", ALL_LOCALES, ["translate", "usage:read"]))).toMatch(/locale "\*"/);
    expect(accountGrantProblem(grant("blog", "*", "de-DE", ["translate", "glossary:draft"]))).toBeNull();
    expect(accountGrantProblem(grant("blog", "*", "*", [...PERMISSIONS]))).toBeNull();
  });
});

describe("effectiveRules with overrides on several layers", () => {
  const projects = workspace().projects;
  const SHARED_JA = { project: "shared", source: "all", locale: "ja-JP" };

  it("picks the highest layer, lists replaced versions highest first and ignores unrelated layers", () => {
    const rules = [
      rule("g", "voice", GLOBAL, "g"),
      rule("sd", "voice", SHARED_DE, "sd"),
      rule("b", "voice", BLOG, "b"),
      rule("bd", "voice", BLOG_DE, "bd"),
      rule("sj", "voice", SHARED_JA, "ja"),
      rule("w", "voice", { project: "www", source: "all", locale: "global" }, "other project"),
    ];
    const [only, ...none] = effectiveRules(rules, BLOG_DE, projects, []);
    expect(none).toEqual([]);
    expect(only?.rule.id).toBe("bd");
    expect(only?.replaces.map((r) => r.id)).toEqual(["b", "sd", "g"]);
    expect(effectiveRules(rules, BLOG, projects, [])[0]?.rule.id).toBe("b");
    expect(effectiveRules(rules, SHARED_DE, projects, [])[0]?.rule.id).toBe("sd");
    expect(effectiveRules(rules, GLOBAL, projects, [])[0]?.replaces).toEqual([]);
  });

  it("orders by where each ruleId first appears in the list, not by layer", () => {
    const rules = [
      rule("bd-b", "b", BLOG_DE, "b-de"),
      rule("g-a", "a", GLOBAL, "a"),
      rule("g-b", "b", GLOBAL, "b"),
      rule("sd-c", "c", SHARED_DE, "c"),
    ];
    expect(effectiveRules(rules, BLOG_DE, projects, []).map((e) => e.rule.id)).toEqual(["bd-b", "g-a", "sd-c"]);
  });

  it("keeps the order of a view's own layers, whatever other projects, sources and locales added before", () => {
    const rules = [
      rule("w", "length", at("www", "global"), "Another project's length"),
      rule("m", "length", at("blog", "global", "mobile"), "Another source's length"),
      rule("j", "length", SHARED_JA, "Another locale's length"),
      rule("g-tone", "tone", GLOBAL, "Tone"),
      rule("g-length", "length", GLOBAL, "Length"),
      rule("b-tone", "tone", BLOG_DE, "German tone"),
    ];
    const order = (view: Scope) => effectiveRules(rules, view, projects, []).map((e) => e.rule.id);
    expect(order(BLOG_DE)).toEqual(["b-tone", "g-length"]);
    expect(order(GLOBAL)).toEqual(["g-tone", "g-length"]);
    // Where one of them counts, it does keep its place.
    expect(order(at("www", "de-DE"))).toEqual(["w", "g-tone"]);
    expect(order(at("blog", "ja-JP"))).toEqual(["j", "g-tone"]);
  });

  it("keeps the place of the first version in the view's layers when an own version is added, reset or repeated", () => {
    const [tone, length] = [rule("g-tone", "tone", GLOBAL, "Tone"), rule("g-length", "length", GLOBAL, "Length")];
    const own = rule("b-length", "length", BLOG, "Own length");
    const ids = (rules: Rule[], view = BLOG_DE) => effectiveRules(rules, view, projects, []).map((e) => e.rule.id);
    // Listed first, the own version takes the place; deleted again, the place moves to the next version.
    expect(ids([own, tone, length])).toEqual(["b-length", "g-tone"]);
    expect(ids([tone, length])).toEqual(["g-tone", "g-length"]);
    // Two versions in one layer: one row, at the first one's place.
    const twin = rule("b-length-2", "length", BLOG, "Twin");
    expect(ids([tone, own, twin], BLOG)).toEqual(["g-tone", "b-length"]);
  });

  it("orders rules that are off or brought back by a marker the same as when they are on", () => {
    const rules = [
      rule("w", "tone", at("www", "global"), "Another project's tone"),
      rule("g-tone", "tone", GLOBAL, "Tone"),
      rule("g-length", "length", GLOBAL, "Length"),
      rule("b-voice", "voice", BLOG, "Voice"),
    ];
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: false, dnt: true, terms: true } }) };
    const view = (markers: Marker[], list = projects, options = {}) =>
      effectiveRules(rules, BLOG_DE, list, markers, options).map((e) => [e.rule.id, offId(e)]);
    expect(view([marker("off", BLOG, "rules", "tone", "off")], projects, { includeOff: true })).toEqual([
      ["g-tone", "off"],
      ["g-length", undefined],
      ["b-voice", undefined],
    ]);
    expect(view([], off, { includeOff: true })).toEqual([
      ["g-tone", "useShared"],
      ["g-length", "useShared"],
      ["b-voice", undefined],
    ]);
    expect(view([marker("on", BLOG, "rules", "length", "on")], off)).toEqual([
      ["g-length", undefined],
      ["b-voice", undefined],
    ]);
  });

  it("omits a rule that only exists in a switched-off shared layer and treats unknown projects as using shared lists", () => {
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: false, dnt: true, terms: true } }) };
    const rules = [rule("g", "voice", GLOBAL, "g"), rule("b", "own", BLOG, "b")];
    expect(effectiveRules(rules, BLOG_DE, off, []).map((e) => e.rule.id)).toEqual(["b"]);
    expect(effectiveRules(rules, BLOG_DE, {}, []).map((e) => e.rule.id)).toEqual(["g", "b"]);
  });
});

describe("effectiveTerms and ignoreCase", () => {
  const projects = workspace().projects;

  it("lets one ignore-case term replace both exact-case spellings below it", () => {
    const terms = [
      term("hi", BLOG_DE, "api", "Schnittstelle", { ignoreCase: true }),
      term("lo1", SHARED_DE, "API", "API"),
      term("lo2", SHARED_DE, "api", "api"),
    ];
    const result = effectiveTerms(terms, BLOG_DE, projects, []);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([["hi", ["lo1", "lo2"]]]);
  });

  it("lets an exact-case term replace an ignore-case one but not an exact-case one in another case", () => {
    const terms = [
      term("hi", BLOG_DE, "API", "A"),
      term("any", SHARED_DE, "api", "B", { ignoreCase: true }),
      term("other", SHARED_DE, "api", "C"),
    ];
    const result = effectiveTerms(terms, BLOG_DE, projects, []);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([
      ["other", []],
      ["hi", ["any"]],
    ]);
  });

  it("is sorted by source and empty for the all-locales view or switched-off shared terms", () => {
    const terms = [term("z", SHARED_DE, "zebra", "Z"), term("a", SHARED_DE, "apple", "A"), term("b", BLOG_DE, "Banana", "B")];
    expect(effectiveTerms(terms, BLOG_DE, projects, []).map((e) => e.term.id)).toEqual(["a", "b", "z"]);
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: true, terms: false } }) };
    expect(effectiveTerms(terms, BLOG_DE, off, []).map((e) => e.term.id)).toEqual(["b"]);
  });

  it("termsOverlap is exact only when neither side ignores case", () => {
    expect(termsOverlap("API", false, "API", false)).toBe(true);
    expect(termsOverlap("API", false, "api", false)).toBe(false);
    expect(termsOverlap("API", false, "api", true)).toBe(true);
    expect(termsOverlap("API", true, "api", false)).toBe(true);
    expect(termsOverlap("API", true, "api", true)).toBe(true);
    expect(termsOverlap("API", true, "APIs", true)).toBe(false);
  });
});

describe("findOwnTerm", () => {
  const terms = [
    term("exact-upper", BLOG_DE, "API", "A"),
    term("exact-lower", BLOG_DE, "api", "B"),
    term("shared", SHARED_DE, "Cache", "C"),
    term("loose", BLOG_DE, "Zone", "Z", { ignoreCase: true }),
  ];
  const find = (source: string, ignoreCase: boolean, scope = BLOG_DE) => findOwnTerm(terms, scope, source, ignoreCase)?.id;

  it("tells two exact-case entries that differ only in case apart", () => {
    expect(find("API", false)).toBe("exact-upper");
    expect(find("api", false)).toBe("exact-lower");
    expect(find("Api", false)).toBeUndefined();
  });

  it("links an ignore-case term to the first entry it can match the same text as", () => {
    expect(find("Api", true)).toBe("exact-upper");
    expect(find("ZONE", false)).toBe("loose");
    expect(find("zone", true)).toBe("loose");
  });

  it("only looks in the given layer", () => {
    expect(find("Cache", false)).toBeUndefined();
    expect(find("Cache", false, SHARED_DE)).toBe("shared");
  });
});

describe("effectiveDnt and ignoreCase", () => {
  const projects = workspace().projects;
  const run = (entries: DntEntry[], terms: Term[] = [], view = BLOG_DE, markers: Marker[] = []) =>
    effectiveDnt(entries, terms, view, projects, markers, { includeOff: true });

  it("off markers follow the same overlap rule as preferred translations", () => {
    const cases: [boolean, boolean, boolean][] = [
      // [entry ignoreCase, marker ignoreCase, off?]
      [true, true, true],
      [true, false, true],
      [false, true, true],
      [false, false, false],
    ];
    for (const [entryIgnores, markerIgnores, off] of cases) {
      const [r] = run([dnt("e", GLOBAL, "API", { ignoreCase: entryIgnores })], [], BLOG_DE, [
        marker("r", BLOG, "dnt", "api", "off", { ignoreCase: markerIgnores }),
      ]);
      expect(offId(r ?? {}), `entry ${entryIgnores}, marker ${markerIgnores}`).toBe(off ? "r" : undefined);
    }
    const [same] = run([dnt("e", GLOBAL, "API")], [], BLOG_DE, [marker("r", BLOG, "dnt", "API", "off")]);
    expect(offId(same ?? {})).toBe("r");
  });

  it("an off marker never hides a term added on a higher layer", () => {
    const result = run([dnt("up", BLOG_DE, "Workers")], [], BLOG_DE, [marker("rm", SHARED_DE, "dnt", "Workers", "off")]);
    expect(result.map((r) => [r.entry.id, offId(r)])).toEqual([["up", undefined]]);
  });

  it("one off marker hides every inherited spelling it overlaps", () => {
    const result = run([dnt("a", GLOBAL, "api", { ignoreCase: true }), dnt("b", SHARED_DE, "API"), dnt("c", BLOG, "Api")], [], BLOG_DE, [
      marker("rm", BLOG_DE, "dnt", "API", "off", { ignoreCase: true }),
    ]);
    // "c" can match what "a" matches, so it replaces it; "b" and "c" match different text, so both stay.
    expect(result.map((r) => [r.entry.id, r.replaces.map((x) => x.id), offId(r)])).toEqual([
      ["b", [], "rm"],
      ["c", ["a"], "rm"],
    ]);
  });

  it("a preferred translation beats a Do not translate entry only when they can match the same text", () => {
    const cases: [boolean, boolean, boolean][] = [
      // [entry ignoreCase, term ignoreCase, beaten?]
      [true, true, true],
      [false, true, true],
      [true, false, true],
      [false, false, false],
    ];
    for (const [entryIgnores, termIgnores, beaten] of cases) {
      const [r] = run(
        [dnt("e", GLOBAL, "API", { ignoreCase: entryIgnores })],
        [term("t", BLOG_DE, "api", "Schnittstelle", { ignoreCase: termIgnores })],
      );
      expect(r?.beatenBy?.id, `entry ${entryIgnores}, term ${termIgnores}`).toBe(beaten ? "t" : undefined);
    }
  });

  it("ignores terms from other locales, the all-locales view and switched-off shared terms", () => {
    const entries = [dnt("e", GLOBAL, "Workers")];
    const ja = term("t", { project: "shared", source: "all", locale: "ja-JP" }, "Workers", "ワーカー");
    expect(run(entries, [ja])[0]?.beatenBy).toBeUndefined();
    expect(run(entries, [term("t", SHARED_DE, "Workers", "W")], BLOG)[0]?.beatenBy).toBeUndefined();
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: true, terms: false } }) };
    expect(effectiveDnt(entries, [term("t", SHARED_DE, "Workers", "W")], BLOG_DE, off, [])[0]?.beatenBy).toBeUndefined();
  });

  it("an off entry can still be reported as beaten, and markers are never listed as entries", () => {
    const result = run([dnt("e", GLOBAL, "Workers")], [term("t", BLOG_DE, "Workers", "W")], BLOG_DE, [
      marker("rm", BLOG, "dnt", "Workers", "off"),
    ]);
    expect(result.map((r) => [r.entry.id, offId(r), r.beatenBy?.id])).toEqual([["e", "rm", "t"]]);
  });

  it("flags duplicates in one layer only when the two entries can differ in what they match", () => {
    const flags = (a: boolean, b: boolean) =>
      run([dnt("a", GLOBAL, "Workers", { ignoreCase: a }), dnt("b", GLOBAL, "workers", { ignoreCase: b })]).map((r) => r.duplicateOf);
    expect(flags(true, true)).toEqual(["workers", "Workers"]);
    expect(flags(false, true)).toEqual(["workers", "Workers"]);
    expect(flags(false, false)).toEqual([undefined, undefined]);
    expect(run([dnt("a", GLOBAL, "Workers"), dnt("b", GLOBAL, "Workers")]).map((r) => r.duplicateOf)).toEqual([undefined, undefined]);
  });

  it("honours switched-off shared Do not translate lists", () => {
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: false, terms: true } }) };
    const entries = [dnt("g", GLOBAL, "Workers"), dnt("b", BLOG, "Blog")];
    expect(effectiveDnt(entries, [], BLOG_DE, off, []).map((r) => r.entry.id)).toEqual(["b"]);
    expect(effectiveDnt(entries, [], BLOG_DE, off, [], { includeOff: true }).map((r) => [r.entry.id, offId(r)])).toEqual([
      ["g", "useShared"],
      ["b", undefined],
    ]);
  });
});

describe("entry states", () => {
  const projects = {
    shop: project("shop", ["fr-FR"], {
      sources: [
        { id: "default", name: "Help center" },
        { id: "mobile", name: "Mobile" },
      ],
    }),
  };
  const SHOP = at("shop", "global");
  const SHOP_FR = at("shop", "fr-FR");
  const MOBILE = at("shop", "global", "mobile");
  const MOBILE_FR = at("shop", "fr-FR", "mobile");
  const SHARED_FR = at("shared", "fr-FR");
  const tone = rule("g", "tone", GLOBAL, "Be friendly.");
  const states = (markers: Marker[], view = MOBILE_FR, rules = [tone]) =>
    effectiveRules(rules, view, projects, markers, { includeOff: true }).map((e) => [e.rule.id, offId(e)]);

  it("an off marker hides an inherited entry in the views it feeds, and only includeOff lists it", () => {
    const off = marker("off", SHOP, "rules", "tone", "off");
    expect(effectiveRules([tone], MOBILE_FR, projects, [off])).toEqual([]);
    expect(states([off])).toEqual([["g", "off"]]);
    expect(states([off], GLOBAL)).toEqual([["g", undefined]]);
  });

  it("an on marker follows the nearest real version below it, past any off", () => {
    const rules = [tone, rule("s", "tone", SHARED_FR, "Tutoyez.")];
    const markers = [marker("on", MOBILE, "rules", "tone", "on"), marker("off", SHOP_FR, "rules", "tone", "off")];
    const result = effectiveRules(rules, MOBILE_FR, projects, markers);
    expect(result.map((e) => [e.rule.id, e.replaces.map((r) => r.id), e.markers.map((m) => m.id)])).toEqual([["s", ["g"], ["on", "off"]]]);
    expect(effectiveRules(rules, at("shop", "fr-FR", "default"), projects, markers)).toEqual([]);
  });

  it("an off above an on wins, and an on with nothing to follow does nothing", () => {
    expect(states([marker("off", MOBILE_FR, "rules", "tone", "off"), marker("on", SHOP, "rules", "tone", "on")])).toEqual([["g", "off"]]);
    expect(effectiveRules([], MOBILE_FR, projects, [marker("on", MOBILE, "rules", "tone", "on")])).toEqual([]);
  });

  it("an edited version wins over an off below it or in its own layer, and an off above it hides it", () => {
    const rules = [tone, rule("e", "tone", MOBILE, "Be brief.")];
    expect(states([marker("off", SHOP, "rules", "tone", "off")], MOBILE_FR, rules)).toEqual([["e", undefined]]);
    expect(states([marker("off", MOBILE, "rules", "tone", "off")], MOBILE_FR, rules)).toEqual([["e", undefined]]);
    expect(states([marker("off", MOBILE_FR, "rules", "tone", "off")], MOBILE_FR, rules)).toEqual([["e", "off"]]);
  });

  it("useShared off hides shared entries like an off; an on in a project or source layer brings one back, a shared one doesn't", () => {
    const off = { shop: { ...projects.shop, useShared: { rules: false, dnt: false, terms: false } } };
    const rules = [tone, rule("d", "dates", GLOBAL, "ISO dates.")];
    const ids = (markers: Marker[], view = MOBILE_FR) => effectiveRules(rules, view, off, markers).map((e) => e.rule.id);
    expect(ids([])).toEqual([]);
    expect(effectiveRules(rules, MOBILE_FR, off, [], { includeOff: true }).map(offId)).toEqual(["useShared", "useShared"]);
    expect(ids([marker("on", MOBILE, "rules", "tone", "on")])).toEqual(["g"]);
    expect(ids([marker("on", MOBILE, "rules", "tone", "on")], at("shop", "fr-FR", "default"))).toEqual([]);
    expect(ids([marker("on", SHOP_FR, "rules", "tone", "on")], at("shop", "fr-FR", "default"))).toEqual(["g"]);
    expect(ids([marker("on", SHARED_FR, "rules", "tone", "on")])).toEqual([]);
  });

  it("preferred translation and Do not translate markers link by source text and Ignore capitalisation, within their own list", () => {
    const basket = term("t", SHARED_FR, "Basket", "Panier");
    const terms = (m: Marker) => effectiveTerms([basket], MOBILE_FR, projects, [m]).map((e) => e.term.id);
    expect(terms(marker("off", MOBILE_FR, "terms", "basket", "off", { ignoreCase: true }))).toEqual([]);
    expect(terms(marker("off", MOBILE_FR, "terms", "basket", "off"))).toEqual(["t"]);
    expect(terms(marker("off", MOBILE_FR, "dnt", "Basket", "off"))).toEqual(["t"]);
    expect(
      effectiveDnt([dnt("d", GLOBAL, "Acme")], [], MOBILE_FR, projects, [marker("off", SHOP, "dnt", "ACME", "off", { ignoreCase: true })]),
    ).toEqual([]);
  });

  it("a Do not translate marker applies to every entry it overlaps in one layer", () => {
    const entries = [dnt("a", GLOBAL, "Workers"), dnt("b", GLOBAL, "workers")];
    const markers = [
      marker("on", MOBILE, "dnt", "Workers", "on", { ignoreCase: true }),
      marker("off", SHOP, "dnt", "workers", "off", { ignoreCase: true }),
    ];
    expect(effectiveDnt(entries, [], MOBILE_FR, projects, markers).map((r) => r.entry.id)).toEqual(["a", "b"]);
    expect(effectiveDnt(entries, [], at("shop", "fr-FR", "default"), projects, markers).map((r) => r.entry.id)).toEqual([]);
  });

  it("an off preferred translation no longer beats Do not translate", () => {
    const offTerm = [marker("off", MOBILE_FR, "terms", "Acme", "off")];
    const result = effectiveDnt([dnt("d", GLOBAL, "Acme")], [term("t", SHARED_FR, "Acme", "Acmé")], MOBILE_FR, projects, offTerm);
    expect(result.map((r) => [r.entry.id, r.beatenBy?.id])).toEqual([["d", undefined]]);
  });
});

describe("translationsOf", () => {
  it("lists the main translation first, without repeats or the main one again", () => {
    expect(translationsOf({ translation: "Zone" })).toEqual(["Zone"]);
    expect(translationsOf({ translation: "Zone", otherTranslations: [] })).toEqual(["Zone"]);
    expect(translationsOf({ translation: "Zone", otherTranslations: ["Gebiet", "Zone", "Gebiet", "Bereich"] })).toEqual([
      "Zone",
      "Gebiet",
      "Bereich",
    ]);
    // Case counts: PolyStella treats these as different translations.
    expect(translationsOf({ translation: "Zone", otherTranslations: ["zone"] })).toEqual(["Zone", "zone"]);
  });
});
