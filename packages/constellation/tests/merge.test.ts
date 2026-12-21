import { describe, expect, it } from "vitest";

import {
  canPublish,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  findOwnTerm,
  layersFor,
  scopeKey,
  termsOverlap,
  translationsOf,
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
      term("b1", BLOG_DE, "Data Center", "RZ", { ignoreCase: true }),
      term("j1", { project: "shared", source: "all", locale: "ja-JP" }, "data center", "データセンター"),
    ];
    const result = effectiveTerms(terms, BLOG_DE, workspace().projects);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([["b1", ["s1"]]]);
    expect(effectiveTerms(terms, BLOG, workspace().projects)).toEqual([]);
  });

  it("keeps exact-case terms that differ in case apart", () => {
    const terms = [term("a", SHARED_DE, "API", "API"), term("b", SHARED_DE, "api", "Schnittstelle")];
    expect(effectiveTerms(terms, BLOG_DE, workspace().projects)).toHaveLength(2);
  });
});

describe("effectiveDnt", () => {
  it("adds lists up, applies removals and lets terminology win", () => {
    const entries = [
      dnt("g1", GLOBAL, "Workers"),
      dnt("g2", GLOBAL, "Pages"),
      dnt("b1", BLOG, "Blog"),
      dnt("b2", BLOG_DE, "pages", { action: "remove", ignoreCase: true }),
    ];
    const terms = [term("t1", SHARED_DE, "Workers", "Worker")];
    const result = effectiveDnt(entries, terms, BLOG_DE, workspace().projects);
    expect(result.map((r) => r.entry.id)).toEqual(["g1", "g2", "b1"]);
    expect(result.find((r) => r.entry.id === "g1")?.beatenBy?.id).toBe("t1");
    expect(result.find((r) => r.entry.id === "g2")?.removedBy?.id).toBe("b2");
  });

  it("flags case-insensitive duplicates", () => {
    const result = effectiveDnt(
      [dnt("a", GLOBAL, "Workers"), dnt("b", BLOG, "workers", { ignoreCase: true })],
      [],
      BLOG_DE,
      workspace().projects,
    );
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

describe("effectiveTerms and ignoreCase", () => {
  const projects = workspace().projects;

  it("lets one ignore-case term replace both exact-case spellings below it", () => {
    const terms = [
      term("hi", BLOG_DE, "api", "Schnittstelle", { ignoreCase: true }),
      term("lo1", SHARED_DE, "API", "API"),
      term("lo2", SHARED_DE, "api", "api"),
    ];
    const result = effectiveTerms(terms, BLOG_DE, projects);
    expect(result.map((e) => [e.term.id, e.replaces.map((r) => r.id)])).toEqual([["hi", ["lo1", "lo2"]]]);
  });

  it("lets an exact-case term replace an ignore-case one but not an exact-case one in another case", () => {
    const terms = [
      term("hi", BLOG_DE, "API", "A"),
      term("any", SHARED_DE, "api", "B", { ignoreCase: true }),
      term("other", SHARED_DE, "api", "C"),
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
  const run = (entries: ReturnType<typeof dnt>[], terms: ReturnType<typeof term>[] = [], view = BLOG_DE) =>
    effectiveDnt(entries, terms, view, projects);

  it("removals follow the same overlap rule as terminology", () => {
    const cases: [boolean, boolean, boolean][] = [
      // [entry ignoreCase, removal ignoreCase, removed?]
      [true, true, true],
      [true, false, true],
      [false, true, true],
      [false, false, false],
    ];
    for (const [entryIgnores, removalIgnores, removed] of cases) {
      const [r] = run([
        dnt("e", GLOBAL, "API", { ignoreCase: entryIgnores }),
        dnt("r", BLOG, "api", { action: "remove", ignoreCase: removalIgnores }),
      ]);
      expect(r?.removedBy?.id, `entry ${entryIgnores}, removal ${removalIgnores}`).toBe(removed ? "r" : undefined);
    }
    const [same] = run([dnt("e", GLOBAL, "API"), dnt("r", BLOG, "API", { action: "remove" })]);
    expect(same?.removedBy?.id).toBe("r");
  });

  it("a removal never drops a term added on a higher layer", () => {
    const result = run([dnt("up", BLOG_DE, "Workers"), dnt("rm", GLOBAL, "Workers", { action: "remove" })]);
    expect(result.map((r) => [r.entry.id, r.removedBy?.id])).toEqual([["up", undefined]]);
  });

  it("one removal drops every inherited spelling it overlaps", () => {
    const result = run([
      dnt("a", GLOBAL, "api"),
      dnt("b", SHARED_DE, "API"),
      dnt("c", BLOG, "Api"),
      dnt("rm", BLOG_DE, "API", { action: "remove", ignoreCase: true }),
    ]);
    expect(result.map((r) => r.removedBy?.id)).toEqual(["rm", "rm", "rm"]);
  });

  it("terminology beats a Do not translate entry only when they can match the same text", () => {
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
      run([dnt("a", GLOBAL, "Workers", { ignoreCase: a }), dnt("b", BLOG, "workers", { ignoreCase: b })]).map((r) => r.duplicateOf);
    expect(flags(true, true)).toEqual(["workers", "Workers"]);
    expect(flags(false, true)).toEqual(["workers", "Workers"]);
    expect(flags(false, false)).toEqual([undefined, undefined]);
    expect(run([dnt("a", GLOBAL, "Workers"), dnt("b", BLOG, "Workers")]).map((r) => r.duplicateOf)).toEqual([undefined, undefined]);
  });

  it("honours switched-off shared Do not translate lists", () => {
    const off = { blog: project("blog", ["de-DE"], { useShared: { rules: true, dnt: false, terms: true } }) };
    const result = effectiveDnt([dnt("g", GLOBAL, "Workers"), dnt("b", BLOG, "Blog")], [], BLOG_DE, off);
    expect(result.map((r) => r.entry.id)).toEqual(["b"]);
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
