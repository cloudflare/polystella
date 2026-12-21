import { describe, expect, it } from "vitest";

import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  PERMISSIONS,
  type Permission,
  type ServiceAccount,
  accountCan,
  accountGrantProblem,
  canPublish,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  layersFor,
  scopeKey,
  termsOverlap,
} from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, dnt, rule, project, term, workspace } from "./fixtures.js";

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
      const [winner] = effectiveRules(rules.slice(top), MOBILE_DE, projects);
      expect(winner?.rule.id, `without the top ${top} layers`).toBe(`r${top}`);
      expect(winner?.replaces.map((r) => r.id)).toEqual(rules.slice(top + 1).map((r) => r.id));
    }
  });

  it("scope beats locale: a source-wide rule beats the project's locale rule, and the source's locale rule beats both", () => {
    const formal = rule("formal", "tone", BLOG_DE, "Use formal German.");
    const casual = rule("casual", "tone", at("blog", "global", "mobile"), "Be casual everywhere.");
    expect(effectiveRules([formal, casual], MOBILE_DE, projects)[0]?.rule.id).toBe("casual");
    const short = rule("short", "tone", MOBILE_DE, "Be brief in German.");
    expect(effectiveRules([formal, casual, short], MOBILE_DE, projects)[0]?.rule.id).toBe("short");
    // The project view and the default source don't see the mobile source's rule.
    expect(effectiveRules([formal, casual], BLOG_DE, projects)[0]?.rule.id).toBe("formal");
    expect(effectiveRules([formal, casual], at("blog", "de-DE", "default"), projects)[0]?.rule.id).toBe("formal");
  });

  it("a preferred translation comes from the source, then the project, then shared, for the view's locale", () => {
    const terms = [
      term("shared", SHARED_DE, "basket", "Korb"),
      term("project", BLOG_DE, "basket", "Warenkorb"),
      term("source", MOBILE_DE, "basket", "Korb (kurz)"),
    ];
    const winner = (list: typeof terms, view = MOBILE_DE) => effectiveTerms(list, view, projects).map((e) => e.term.id);
    expect(winner(terms)).toEqual(["source"]);
    expect(winner(terms.slice(0, 2))).toEqual(["project"]);
    expect(winner(terms.slice(0, 1))).toEqual(["shared"]);
    expect(winner(terms, BLOG_DE)).toEqual(["project"]);
    expect(winner(terms, at("blog", "ja-JP", "mobile"))).toEqual([]);
  });

  it("a source removes inherited Do not translate terms, but a lower layer can't remove a source's own term", () => {
    const result = effectiveDnt(
      [
        dnt("global", GLOBAL, "Workers"),
        dnt("project", BLOG, "Pages"),
        dnt("rm-workers", at("blog", "global", "mobile"), "Workers", { action: "remove" }),
        dnt("rm-pages", MOBILE_DE, "Pages", { action: "remove" }),
        dnt("source", MOBILE_DE, "R2"),
        dnt("rm-r2", BLOG_DE, "R2", { action: "remove" }),
      ],
      [],
      MOBILE_DE,
      projects,
    );
    expect(result.map((r) => [r.entry.id, r.removedBy?.id])).toEqual([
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
    expect(effectiveRules(rules, MOBILE_DE, both).map((e) => e.rule.id)).toEqual(["g"]);
    expect(effectiveRules(rules, at("www", "de-DE", "mobile"), both).map((e) => e.rule.id)).toEqual(["other"]);
  });

  it("switching off shared rules drops only the two shared layers from a source view", () => {
    const off = { blog: { ...projects.blog, useShared: { rules: false, dnt: true, terms: true } } };
    const rules = SIX.map((scope, i) => rule(`r${i}`, `rule${i}`, scope, `layer ${i}`));
    expect(effectiveRules(rules, MOBILE_DE, off).map((e) => e.rule.id)).toEqual(["r0", "r1", "r2", "r3"]);
  });
});

describe("effectiveRules", () => {
  const rules = [
    rule("g-voice", "voice", GLOBAL, "Be friendly."),
    rule("g-dates", "dates", GLOBAL, "ISO dates."),
    rule("b-voice", "voice", BLOG, "Be casual."),
  ];

  it("takes each ruleId from the highest layer and keeps first-defined order", () => {
    const result = effectiveRules(rules, BLOG_DE, workspace().projects);
    expect(result.map((e) => e.rule.id)).toEqual(["b-voice", "g-dates"]);
    expect(result[0]?.replaces.map((r) => r.id)).toEqual(["g-voice"]);
  });

  it("drops shared layers when the project switched shared rules off", () => {
    const projects = { blog: project("blog", ["de-DE"], { useShared: { rules: false, dnt: true, terms: true } }) };
    expect(effectiveRules(rules, BLOG_DE, projects).map((e) => e.rule.id)).toEqual(["b-voice"]);
  });
});

describe("effectiveTerms", () => {
  it("lets a project term replace a shared one and ignores other locales", () => {
    const terms = [
      term("s1", SHARED_DE, "data center", "Rechenzentrum"),
      term("b1", BLOG_DE, "Data Center", "RZ"),
      term("j1", { project: "shared", source: "all", locale: "ja-JP" }, "data center", "データセンター"),
    ];
    const result = effectiveTerms(terms, BLOG_DE, workspace().projects);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([["b1", ["s1"]]]);
    expect(effectiveTerms(terms, BLOG, workspace().projects)).toEqual([]);
  });

  it("keeps match-case terms that differ in case apart", () => {
    const terms = [
      term("a", SHARED_DE, "API", "API", { matchCase: true }),
      term("b", SHARED_DE, "api", "Schnittstelle", { matchCase: true }),
    ];
    expect(effectiveTerms(terms, BLOG_DE, workspace().projects)).toHaveLength(2);
  });
});

describe("effectiveDnt", () => {
  it("adds lists up, applies removals and lets terminology win", () => {
    const entries = [
      dnt("g1", GLOBAL, "Workers"),
      dnt("g2", GLOBAL, "Pages"),
      dnt("b1", BLOG, "Blog"),
      dnt("b2", BLOG_DE, "pages", { action: "remove" }),
    ];
    const terms = [term("t1", SHARED_DE, "Workers", "Worker")];
    const result = effectiveDnt(entries, terms, BLOG_DE, workspace().projects);
    expect(result.map((r) => r.entry.id)).toEqual(["g1", "g2", "b1"]);
    expect(result.find((r) => r.entry.id === "g1")?.beatenBy?.id).toBe("t1");
    expect(result.find((r) => r.entry.id === "g2")?.removedBy?.id).toBe("b2");
  });

  it("flags case-insensitive duplicates", () => {
    const result = effectiveDnt([dnt("a", GLOBAL, "Workers"), dnt("b", BLOG, "workers")], [], BLOG_DE, workspace().projects);
    expect(result.map((r) => r.duplicateOf)).toEqual(["workers", "Workers"]);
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
});

describe("accountCan", () => {
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const DEFAULT_ALL = at("blog", "global", "default");
  const account = (grants: AccountGrant[], disabled = false): ServiceAccount => ({ id: "a", name: "CI", grants, disabled, hasToken: true });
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
    const [only, ...none] = effectiveRules(rules, BLOG_DE, projects);
    expect(none).toEqual([]);
    expect(only?.rule.id).toBe("bd");
    expect(only?.replaces.map((r) => r.id)).toEqual(["b", "sd", "g"]);
    expect(effectiveRules(rules, BLOG, projects)[0]?.rule.id).toBe("b");
    expect(effectiveRules(rules, SHARED_DE, projects)[0]?.rule.id).toBe("sd");
    expect(effectiveRules(rules, GLOBAL, projects)[0]?.replaces).toEqual([]);
  });

  it("orders by where each ruleId first appears in the list, not by layer", () => {
    const rules = [
      rule("bd-b", "b", BLOG_DE, "b-de"),
      rule("g-a", "a", GLOBAL, "a"),
      rule("g-b", "b", GLOBAL, "b"),
      rule("sd-c", "c", SHARED_DE, "c"),
    ];
    expect(effectiveRules(rules, BLOG_DE, projects).map((e) => e.rule.id)).toEqual(["bd-b", "g-a", "sd-c"]);
  });

  it("omits a rule that only exists in a switched-off shared layer and treats unknown projects as using shared lists", () => {
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: false, dnt: true, terms: true } }) };
    const rules = [rule("g", "voice", GLOBAL, "g"), rule("b", "own", BLOG, "b")];
    expect(effectiveRules(rules, BLOG_DE, off).map((e) => e.rule.id)).toEqual(["b"]);
    expect(effectiveRules(rules, BLOG_DE, {}).map((e) => e.rule.id)).toEqual(["g", "b"]);
  });
});

describe("effectiveTerms and matchCase", () => {
  const projects = workspace().projects;

  it("lets one any-case term replace both match-case spellings below it", () => {
    const terms = [
      term("hi", BLOG_DE, "api", "Schnittstelle"),
      term("lo1", SHARED_DE, "API", "API", { matchCase: true }),
      term("lo2", SHARED_DE, "api", "api", { matchCase: true }),
    ];
    const result = effectiveTerms(terms, BLOG_DE, projects);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([["hi", ["lo1", "lo2"]]]);
  });

  it("lets a match-case term replace an any-case one but not a match-case one in another case", () => {
    const terms = [
      term("hi", BLOG_DE, "API", "A", { matchCase: true }),
      term("any", SHARED_DE, "api", "B"),
      term("other", SHARED_DE, "api", "C", { matchCase: true }),
    ];
    const result = effectiveTerms(terms, BLOG_DE, projects);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([
      ["other", []],
      ["hi", ["any"]],
    ]);
  });

  it("is sorted by source and empty for the all-locales view or switched-off shared terms", () => {
    const terms = [term("z", SHARED_DE, "zebra", "Z"), term("a", SHARED_DE, "apple", "A"), term("b", BLOG_DE, "Banana", "B")];
    expect(effectiveTerms(terms, BLOG_DE, projects).map((e) => e.term.id)).toEqual(["a", "b", "z"]);
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: true, terms: false } }) };
    expect(effectiveTerms(terms, BLOG_DE, off).map((e) => e.term.id)).toEqual(["b"]);
  });

  it("termsOverlap is exact only when both sides match case", () => {
    expect(termsOverlap("API", true, "API", true)).toBe(true);
    expect(termsOverlap("API", true, "api", true)).toBe(false);
    expect(termsOverlap("API", true, "api", false)).toBe(true);
    expect(termsOverlap("API", false, "api", true)).toBe(true);
    expect(termsOverlap("API", false, "api", false)).toBe(true);
    expect(termsOverlap("API", false, "APIs", false)).toBe(false);
  });
});

describe("effectiveDnt and matchCase", () => {
  const projects = workspace().projects;
  const run = (entries: ReturnType<typeof dnt>[], terms: ReturnType<typeof term>[] = [], view = BLOG_DE) =>
    effectiveDnt(entries, terms, view, projects);

  it("removals follow the same overlap rule as terminology", () => {
    const cases: [boolean, boolean, boolean][] = [
      // [entry matchCase, removal matchCase, removed?]
      [false, false, true],
      [false, true, true],
      [true, false, true],
      [true, true, false],
    ];
    for (const [entryCase, removalCase, removed] of cases) {
      const [r] = run([
        dnt("e", GLOBAL, "API", { matchCase: entryCase }),
        dnt("r", BLOG, "api", { action: "remove", matchCase: removalCase }),
      ]);
      expect(r?.removedBy?.id, `entry ${entryCase}, removal ${removalCase}`).toBe(removed ? "r" : undefined);
    }
    const [same] = run([dnt("e", GLOBAL, "API", { matchCase: true }), dnt("r", BLOG, "API", { action: "remove", matchCase: true })]);
    expect(same?.removedBy?.id).toBe("r");
  });

  it("a removal never drops a term added on a higher layer", () => {
    const result = run([dnt("up", BLOG_DE, "Workers"), dnt("rm", GLOBAL, "Workers", { action: "remove" })]);
    expect(result.map((r) => [r.entry.id, r.removedBy?.id])).toEqual([["up", undefined]]);
  });

  it("one removal drops every inherited spelling it overlaps", () => {
    const result = run([
      dnt("a", GLOBAL, "api"),
      dnt("b", SHARED_DE, "API", { matchCase: true }),
      dnt("c", BLOG, "Api", { matchCase: true }),
      dnt("rm", BLOG_DE, "API", { action: "remove" }),
    ]);
    expect(result.map((r) => r.removedBy?.id)).toEqual(["rm", "rm", "rm"]);
  });

  it("terminology beats a Do not translate entry only when they can match the same text", () => {
    const cases: [boolean, boolean, boolean][] = [
      // [entry matchCase, term matchCase, beaten?]
      [false, false, true],
      [true, false, true],
      [false, true, true],
      [true, true, false],
    ];
    for (const [entryCase, termCase, beaten] of cases) {
      const [r] = run(
        [dnt("e", GLOBAL, "API", { matchCase: entryCase })],
        [term("t", BLOG_DE, "api", "Schnittstelle", { matchCase: termCase })],
      );
      expect(r?.beatenBy?.id, `entry ${entryCase}, term ${termCase}`).toBe(beaten ? "t" : undefined);
    }
  });

  it("ignores terms from other locales, the all-locales view and switched-off shared terms", () => {
    const entries = [dnt("e", GLOBAL, "Workers")];
    const ja = term("t", { project: "shared", source: "all", locale: "ja-JP" }, "Workers", "ワーカー");
    expect(run(entries, [ja])[0]?.beatenBy).toBeUndefined();
    expect(run(entries, [term("t", SHARED_DE, "Workers", "W")], BLOG)[0]?.beatenBy).toBeUndefined();
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: true, terms: false } }) };
    expect(effectiveDnt(entries, [term("t", SHARED_DE, "Workers", "W")], BLOG_DE, off)[0]?.beatenBy).toBeUndefined();
  });

  it("a removed entry can still be reported as beaten, and removal entries are never listed", () => {
    const result = run(
      [dnt("e", GLOBAL, "Workers"), dnt("rm", BLOG, "Workers", { action: "remove" })],
      [term("t", BLOG_DE, "Workers", "W")],
    );
    expect(result.map((r) => [r.entry.id, r.removedBy?.id, r.beatenBy?.id])).toEqual([["e", "rm", "t"]]);
  });

  it("flags duplicates only when the two entries can differ in what they match", () => {
    const flags = (a: boolean, b: boolean) =>
      run([dnt("a", GLOBAL, "Workers", { matchCase: a }), dnt("b", BLOG, "workers", { matchCase: b })]).map((r) => r.duplicateOf);
    expect(flags(false, false)).toEqual(["workers", "Workers"]);
    expect(flags(true, false)).toEqual(["workers", "Workers"]);
    expect(flags(true, true)).toEqual([undefined, undefined]);
    expect(run([dnt("a", GLOBAL, "Workers"), dnt("b", BLOG, "Workers")]).map((r) => r.duplicateOf)).toEqual([undefined, undefined]);
  });

  it("honours switched-off shared Do not translate lists", () => {
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: false, terms: true } }) };
    const result = effectiveDnt([dnt("g", GLOBAL, "Workers"), dnt("b", BLOG, "Blog")], [], BLOG_DE, off);
    expect(result.map((r) => r.entry.id)).toEqual(["b"]);
  });
});
