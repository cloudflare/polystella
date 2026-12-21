import { describe, expect, it } from "vitest";

import { canPublish, effectiveDnt, effectiveRules, effectiveTerms, layersFor, scopeKey, termsOverlap } from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, dnt, rule, project, term, workspace } from "./fixtures.js";

describe("layersFor", () => {
  it("orders project·locale, project, shared·locale, global and drops repeats", () => {
    expect(layersFor(BLOG_DE).map(scopeKey)).toEqual(["blog:de-DE", "blog:global", "shared:de-DE", "shared:global"]);
    expect(layersFor(GLOBAL).map(scopeKey)).toEqual(["shared:global"]);
    expect(layersFor(BLOG).map(scopeKey)).toEqual(["blog:global", "shared:global"]);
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
      term("j1", { project: "shared", locale: "ja-JP" }, "data center", "データセンター"),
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
  it("matches wildcards per project and locale", () => {
    expect(canPublish([{ project: "*", locale: "*" }], BLOG_DE)).toBe(true);
    expect(canPublish([{ project: "shared", locale: "de-DE" }], SHARED_DE)).toBe(true);
    expect(canPublish([{ project: "shared", locale: "de-DE" }], GLOBAL)).toBe(false);
    expect(canPublish([{ project: "blog", locale: "*" }], BLOG_DE)).toBe(true);
  });
});

describe("effectiveRules with overrides on several layers", () => {
  const projects = workspace().projects;
  const SHARED_JA = { project: "shared", locale: "ja-JP" };

  it("picks the highest layer, lists replaced versions highest first and ignores unrelated layers", () => {
    const rules = [
      rule("g", "voice", GLOBAL, "g"),
      rule("sd", "voice", SHARED_DE, "sd"),
      rule("b", "voice", BLOG, "b"),
      rule("bd", "voice", BLOG_DE, "bd"),
      rule("sj", "voice", SHARED_JA, "ja"),
      rule("w", "voice", { project: "www", locale: "global" }, "other project"),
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
    const ja = term("t", { project: "shared", locale: "ja-JP" }, "Workers", "ワーカー");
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
