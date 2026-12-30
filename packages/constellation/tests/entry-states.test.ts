import { describe, expect, it } from "vitest";

import {
  type Entity,
  type Marker,
  type Workspace,
  applyChanges,
  changedSources,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  localeGlossary,
  planReleases,
  raisedReviews,
} from "../src/index.js";
import { parseEntity } from "../src/server/parse.js";
import { GLOBAL, at, change, dnt, marker, project, rule, term, workspace } from "./fixtures.js";

const BOOKSHOP = at("bookshop", "global");
const BOOKSHOP_FR = at("bookshop", "fr-FR");
const MOBILE = at("bookshop", "global", "mobile");
const MOBILE_FR = at("bookshop", "fr-FR", "mobile");
const SHARED_FR = at("shared", "fr-FR");

const bookshop = (useShared = true) =>
  project("bookshop", ["fr-FR", "pt-PT"], {
    useShared: { rules: useShared, dnt: useShared, terms: useShared },
    sources: [
      { id: "default", name: "Help center" },
      { id: "mobile", name: "Mobile app" },
    ],
  });

const base = (extra: Partial<Workspace> = {}): Workspace => workspace({ projects: { bookshop: bookshop() }, ...extra });

/** Publishes edits as the server does: the new state, the review flags it raises, changed sources and each changed source's releases. */
function publish(before: Workspace, ...edits: [Entity | null, Entity | null][]) {
  const changes = edits.map(([from, to]) => change(from, to));
  const after = applyChanges(before, changes);
  return {
    after,
    reviews: raisedReviews(before, after),
    changed: changedSources(before, after),
    releases: planReleases(before, after, changes),
  };
}

const glossary = (ws: Workspace, source: string, locale = "fr-FR") => localeGlossary(ws, "bookshop", locale, source);
const rulesIn = (ws: Workspace, source: string) => glossary(ws, source).styleRules.map((r) => r.instruction);
const dntIn = (ws: Workspace, source: string) => glossary(ws, source).doNotTranslate.map((e) => (typeof e === "string" ? e : e.term));
const termsIn = (ws: Workspace, source: string) => Object.keys(glossary(ws, source).preferredTranslations);

describe("acceptance scenario", () => {
  it("project edits a source-removed rule (stays off, flagged)", () => {
    const tone = rule("tone", "tone", BOOKSHOP, "Be warm.");
    const before = base({ rules: [tone], markers: [marker("mobile-off", MOBILE, "rules", "tone", "off")] });
    const { after, reviews, changed } = publish(before, [
      { kind: "rule", value: tone },
      { kind: "rule", value: { ...tone, instruction: "Be warm and brief." } },
    ]);
    expect(rulesIn(after, "mobile")).toEqual([]);
    expect(rulesIn(after, "default")).toEqual(["Be warm and brief."]);
    expect(reviews).toEqual([{ ref: "marker:mobile-off", reason: "changed" }]);
    expect(changed).toEqual([{ project: "bookshop", source: "default", locales: ["fr-FR", "pt-PT"] }]);
  });

  it("project renames a removed DNT term (old off flagged as matching nothing)", () => {
    const brand = dnt("brand", BOOKSHOP, "Livro Club");
    const before = base({ dnt: [brand], markers: [marker("mobile-off", MOBILE, "dnt", "Livro Club", "off")] });
    expect(dntIn(before, "mobile")).toEqual([]);
    const { after, reviews } = publish(before, [
      { kind: "dnt", value: brand },
      { kind: "dnt", value: { ...brand, term: "Livro Clube" } },
    ]);
    expect(reviews).toEqual([{ ref: "marker:mobile-off", reason: "unmatched" }]);
    // The old off no longer links to anything, so the renamed term applies until someone acts on the flag.
    expect(dntIn(after, "mobile")).toEqual(["Livro Clube"]);
  });

  it("source turns on a project-removed rule, then shared edits it (source gets the edit and a release, the help center does not)", () => {
    const shared = rule("tone", "tone", SHARED_FR, "Tutoyez le lecteur.");
    const before = base({
      rules: [shared],
      markers: [marker("project-off", BOOKSHOP, "rules", "tone", "off"), marker("mobile-on", MOBILE, "rules", "tone", "on")],
    });
    expect(rulesIn(before, "mobile")).toEqual(["Tutoyez le lecteur."]);
    expect(rulesIn(before, "default")).toEqual([]);
    const { after, reviews, changed, releases } = publish(before, [
      { kind: "rule", value: shared },
      { kind: "rule", value: { ...shared, instruction: "Tutoyez toujours." } },
    ]);
    expect(rulesIn(after, "mobile")).toEqual(["Tutoyez toujours."]);
    expect(rulesIn(after, "default")).toEqual([]);
    expect(changed).toEqual([{ project: "bookshop", source: "mobile", locales: ["fr-FR"] }]);
    // Only the source whose output changed gets a release; the help center's bundle is untouched.
    expect(releases).toEqual([{ project: "bookshop", source: "mobile", locales: ["fr-FR"], dropped: [] }]);
    // The project's off is flagged; the source's on follows the edit, so it never is.
    expect(reviews).toEqual([{ ref: "marker:project-off", reason: "changed" }]);
  });

  it("project removes its off (source's on stays harmless)", () => {
    const shared = rule("tone", "tone", SHARED_FR, "Tutoyez le lecteur.");
    const projectOff = marker("project-off", BOOKSHOP, "rules", "tone", "off");
    const mobileOn = marker("mobile-on", MOBILE, "rules", "tone", "on");
    const before = base({ rules: [shared], markers: [projectOff, mobileOn] });
    const { after, reviews, changed } = publish(before, [{ kind: "marker", value: projectOff }, null]);
    expect(after.markers).toEqual([mobileOn]);
    expect(rulesIn(after, "mobile")).toEqual(["Tutoyez le lecteur."]);
    expect(rulesIn(after, "default")).toEqual(["Tutoyez le lecteur."]);
    expect(changed).toEqual([{ project: "bookshop", source: "default", locales: ["fr-FR"] }]);
    expect(reviews).toEqual([]);
    // The on still follows shared edits live, and still never needs review.
    const next = publish(after, [
      { kind: "rule", value: shared },
      { kind: "rule", value: { ...shared, instruction: "Tutoyez toujours." } },
    ]);
    expect(rulesIn(next.after, "mobile")).toEqual(["Tutoyez toujours."]);
    expect(next.reviews).toEqual([]);
  });

  it("`useShared` off plus a source on for one entry", () => {
    const ws = workspace({
      projects: { bookshop: bookshop(false) },
      rules: [rule("tone", "tone", GLOBAL, "Be friendly."), rule("dates", "dates", GLOBAL, "Use ISO dates.")],
      dnt: [dnt("acme", GLOBAL, "Acme"), dnt("beta", GLOBAL, "Beta")],
      terms: [term("basket", SHARED_FR, "Basket", "Panier"), term("book", SHARED_FR, "Book", "Livre")],
      markers: [
        marker("dates-on", MOBILE, "rules", "dates", "on"),
        marker("acme-on", MOBILE, "dnt", "Acme", "on"),
        marker("basket-on", MOBILE_FR, "terms", "Basket", "on"),
      ],
    });
    expect([rulesIn(ws, "mobile"), dntIn(ws, "mobile"), termsIn(ws, "mobile")]).toEqual([["Use ISO dates."], ["Acme"], ["Basket"]]);
    expect([rulesIn(ws, "default"), dntIn(ws, "default"), termsIn(ws, "default")]).toEqual([[], [], []]);
  });
});

describe("entry states", () => {
  it("an on marker never stores a copy", () => {
    const parsed = parseEntity({
      kind: "marker",
      value: { id: "on", scope: MOBILE, list: "rules", key: "tone", state: "on", category: "Tone", instruction: "A copy" },
    });
    expect(parsed).toEqual({ kind: "marker", value: { id: "on", scope: MOBILE, list: "rules", key: "tone", state: "on" } });
    // What gets stored: the link and the state, nothing else.
    expect(Object.keys(JSON.parse(JSON.stringify(parsed.value)))).toEqual(["id", "scope", "list", "key", "state"]);
    const termMarker = parseEntity({
      kind: "marker",
      value: { id: "t", scope: MOBILE_FR, list: "terms", key: "Basket", ignoreCase: true, state: "on", translation: "Panier" },
    });
    expect(termMarker.value).toEqual({ id: "t", scope: MOBILE_FR, list: "terms", key: "Basket", ignoreCase: true, state: "on" });
  });

  it("an off entry never reaches localeGlossary output, for every list", () => {
    const ws = base({
      rules: [rule("tone", "tone", GLOBAL, "Be friendly.")],
      dnt: [dnt("acme", GLOBAL, "Acme")],
      terms: [term("acme-fr", SHARED_FR, "Acme", "Acmé"), term("basket", SHARED_FR, "Basket", "Panier")],
      markers: [
        marker("rule-off", MOBILE, "rules", "tone", "off"),
        marker("term-off", MOBILE_FR, "terms", "Acme", "off"),
        marker("basket-off", BOOKSHOP_FR, "terms", "Basket", "off"),
      ],
    });
    // With its preferred translation off, the Do not translate entry is no longer beaten.
    expect(glossary(ws, "mobile")).toEqual({
      doNotTranslate: ["Acme"],
      preferredTranslations: {},
      styleRules: [],
    });
    const dntOff = { ...ws, markers: [marker("dnt-off", MOBILE, "dnt", "Acme", "off")] };
    expect(dntIn(dntOff, "mobile")).toEqual([]);
    expect(dntIn(dntOff, "default")).toEqual([]);
  });
});

describe("review flags", () => {
  it("flags only direct dependents: a version in between shields the layers above it", () => {
    const global = rule("g", "tone", GLOBAL, "Be friendly.");
    const before = base({ rules: [global, rule("p", "tone", BOOKSHOP, "Be warm."), rule("m", "tone", MOBILE, "Be brief.")] });
    const { reviews } = publish(before, [
      { kind: "rule", value: global },
      { kind: "rule", value: { ...global, instruction: "Be kind." } },
    ]);
    expect(reviews).toEqual([{ ref: "rule:p", reason: "changed" }]);
  });

  it("flags an all-locales entry when its parent changes in one locale", () => {
    const before = base({ dnt: [dnt("d", SHARED_FR, "Acme")], markers: [marker("off", BOOKSHOP, "dnt", "Acme", "off")] });
    const { reviews } = publish(before, [
      { kind: "dnt", value: dnt("d", SHARED_FR, "Acme") },
      { kind: "dnt", value: dnt("d", SHARED_FR, "Acme", { inflections: true }) },
    ]);
    expect(reviews).toEqual([{ ref: "marker:off", reason: "changed" }]);
  });

  it("doesn't flag an entry changed in the same publish, an on marker, or anything for a useShared switch alone", () => {
    const global = rule("g", "tone", GLOBAL, "Be friendly.");
    const own = rule("p", "tone", BOOKSHOP, "Be warm.");
    const before = base({ rules: [global, own], markers: [marker("on", MOBILE, "dnt", "Acme", "on")], dnt: [dnt("d", GLOBAL, "Acme")] });
    const together = publish(
      before,
      [
        { kind: "rule", value: global },
        { kind: "rule", value: { ...global, instruction: "Be kind." } },
      ],
      [
        { kind: "rule", value: own },
        { kind: "rule", value: { ...own, instruction: "Be warmer." } },
      ],
      [
        { kind: "dnt", value: dnt("d", GLOBAL, "Acme") },
        { kind: "dnt", value: dnt("d", GLOBAL, "Acme", { ignoreCase: true }) },
      ],
    );
    expect(together.reviews).toEqual([]);
    expect(
      publish(before, [
        { kind: "project", value: bookshop() },
        { kind: "project", value: bookshop(false) },
      ]).reviews,
    ).toEqual([]);
  });

  it("doesn't flag a child when its parent's flags only switch between unset and its default", () => {
    const parent = dnt("d", GLOBAL, "Acme");
    const before = base({ dnt: [parent], markers: [marker("off", BOOKSHOP, "dnt", "Acme", "off")] });
    const toggled = publish(before, [
      { kind: "dnt", value: parent },
      { kind: "dnt", value: { ...parent, ignoreCase: false, inflections: false, warnOnly: false } },
    ]);
    expect(toggled.reviews).toEqual([]);
    const shared = term("t", SHARED_FR, "Basket", "Panier");
    const termBefore = base({ terms: [shared, term("p", BOOKSHOP_FR, "Basket", "Cabas")] });
    expect(
      publish(termBefore, [
        { kind: "term", value: shared },
        { kind: "term", value: { ...shared, inflections: false } },
      ]).reviews,
    ).toEqual([]);
  });

  it("flags an entry whose parent appears or goes away below it", () => {
    const own = term("p", BOOKSHOP_FR, "Basket", "Panier");
    const shared = term("s", SHARED_FR, "basket", "Corbeille", { ignoreCase: true });
    const added = publish(base({ terms: [own] }), [null, { kind: "term", value: shared }]);
    expect(added.reviews).toEqual([{ ref: "term:p", reason: "changed" }]);
    const removed = publish(added.after, [{ kind: "term", value: shared }, null]);
    expect(removed.reviews).toEqual([{ ref: "term:p", reason: "unmatched" }]);
  });
});

describe("resolver edge cases", () => {
  const SHARED_ALL = at("shared", "global");
  const projects = base().projects;
  const tone = rule("g", "tone", GLOBAL, "Be friendly.");
  const ruleIds = (markers: Marker[], view = MOBILE_FR, rules = [tone]) =>
    effectiveRules(rules, view, projects, markers).map((e) => e.rule.id);
  const states = (markers: Marker[], view = MOBILE_FR) =>
    effectiveRules([tone], view, projects, markers, { includeOff: true }).map((e) => (e.offBy ? "off" : "on"));

  it("walks on / off / on chains top-down", () => {
    const on = (id: string, scope: typeof BOOKSHOP) => marker(id, scope, "rules", "tone", "on");
    const off = (id: string, scope: typeof BOOKSHOP) => marker(id, scope, "rules", "tone", "off");
    expect(states([on("a", MOBILE_FR), off("b", MOBILE), on("c", BOOKSHOP_FR)])).toEqual(["on"]);
    expect(states([off("a", MOBILE_FR), on("b", MOBILE), off("c", BOOKSHOP_FR)])).toEqual(["off"]);
    // An off in another source's layer is not in this view's chain.
    expect(states([off("a", at("bookshop", "fr-FR", "default"))], MOBILE_FR)).toEqual(["on"]);
  });

  it("matches marker keys case-insensitively when either side ignores capitalisation", () => {
    const loose = dnt("d", GLOBAL, "Acme", { ignoreCase: true });
    const strict = dnt("s", GLOBAL, "Acme");
    const ids = (entry: typeof loose, m: Marker) => effectiveDnt([entry], [], MOBILE_FR, projects, [m]).map((r) => r.entry.id);
    expect(ids(loose, marker("o", BOOKSHOP, "dnt", "ACME", "off"))).toEqual([]);
    expect(ids(strict, marker("o", BOOKSHOP, "dnt", "ACME", "off"))).toEqual(["s"]);
    expect(ids(strict, marker("o", BOOKSHOP, "dnt", "ACME", "off", { ignoreCase: true }))).toEqual([]);
    expect(ids(strict, marker("o", BOOKSHOP, "dnt", "Acme", "off"))).toEqual([]);
    // Rule markers compare the ruleId exactly.
    expect(ruleIds([marker("o", BOOKSHOP, "rules", "Tone", "off")])).toEqual(["g"]);
  });

  it("a shared-locale marker hides a Global entry in that locale only", () => {
    const off = marker("o", SHARED_FR, "rules", "tone", "off");
    expect(ruleIds([off], MOBILE_FR)).toEqual([]);
    expect(ruleIds([off], at("bookshop", "pt-PT", "mobile"))).toEqual(["g"]);
    expect(ruleIds([off], MOBILE)).toEqual(["g"]);
    // Global is the marker's own layer, so the entry wins over a marker there.
    expect(ruleIds([marker("a", SHARED_ALL, "rules", "tone", "off")], MOBILE_FR)).toEqual(["g"]);
  });

  it("a source with narrowed locales only feeds those locales", () => {
    const narrow = base({
      projects: {
        bookshop: {
          ...bookshop(),
          sources: [
            { id: "default", name: "Help" },
            { id: "mobile", name: "Mobile", locales: ["fr-FR"] },
          ],
        },
      },
      rules: [tone],
      markers: [marker("o", MOBILE, "rules", "tone", "off")],
    });
    expect(rulesIn(narrow, "mobile")).toEqual([]);
    expect(glossary(narrow, "default", "pt-PT").styleRules).toHaveLength(1);
  });

  it("a Do not translate marker reaches same-layer duplicates; useShared off resolves source vs project markers by nearness", () => {
    const entries = [dnt("a", BOOKSHOP, "Livro"), dnt("b", BOOKSHOP, "livro")];
    const off = marker("o", MOBILE, "dnt", "livro", "off", { ignoreCase: true });
    expect(effectiveDnt(entries, [], MOBILE_FR, projects, [off], { includeOff: true }).map((r) => [r.entry.id, !!r.offBy])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    const closed = { bookshop: bookshop(false) };
    const global = dnt("g", GLOBAL, "Acme");
    const visible = (markers: Marker[]) => effectiveDnt([global], [], MOBILE_FR, closed, markers).map((r) => r.entry.id);
    expect(visible([marker("on", BOOKSHOP, "dnt", "Acme", "on"), marker("off", MOBILE, "dnt", "Acme", "off")])).toEqual([]);
    expect(visible([marker("on", MOBILE, "dnt", "Acme", "on"), marker("off", BOOKSHOP, "dnt", "Acme", "off")])).toEqual(["g"]);
    expect(visible([marker("off", MOBILE, "dnt", "Acme", "off")])).toEqual([]);
    expect(visible([marker("on", BOOKSHOP, "dnt", "Acme", "on")])).toEqual(["g"]);
  });

  it("terms: useShared off hides a shared term, a project-locale on brings it back", () => {
    const closed = { bookshop: bookshop(false) };
    const terms = [term("t", SHARED_FR, "Basket", "Panier")];
    const on = marker("on", BOOKSHOP_FR, "terms", "Basket", "on");
    expect(effectiveTerms(terms, MOBILE_FR, closed, [on]).map((e) => e.term.id)).toEqual(["t"]);
    expect(effectiveTerms(terms, MOBILE_FR, closed, []).map((e) => e.term.id)).toEqual([]);
  });
});

describe("review flag edge cases", () => {
  const global = rule("g", "tone", GLOBAL, "Be friendly.");
  const mobile = rule("m", "tone", MOBILE, "Be brief.");

  it("flags when a parent appears in an intermediate layer, and as unmatched when the parent is deleted", () => {
    const added = publish(base({ rules: [global, mobile] }), [null, { kind: "rule", value: rule("p", "tone", BOOKSHOP, "Be warm.") }]);
    expect(added.reviews).toEqual([{ ref: "rule:m", reason: "changed" }]);
    const deleted = publish(base({ rules: [global, mobile] }), [{ kind: "rule", value: global }, null]);
    expect(deleted.reviews).toEqual([{ ref: "rule:m", reason: "unmatched" }]);
  });

  it("doesn't flag a source's entry when only another source's entry changed", () => {
    const other = rule("d", "tone", at("bookshop", "global", "default"), "Be warm.");
    const { reviews } = publish(base({ rules: [global, other, mobile] }), [
      { kind: "rule", value: other },
      { kind: "rule", value: { ...other, instruction: "Be warmer." } },
    ]);
    expect(reviews).toEqual([]);
  });

  it("flags an all-locales off only when the changed parent's locale is used by its source", () => {
    const narrow = (locales: string[]) =>
      project("bookshop", ["fr-FR", "pt-PT"], {
        sources: [
          { id: "default", name: "Help" },
          { id: "mobile", name: "Mobile", locales },
        ],
      });
    const parent = (instruction: string) => rule("t", "tone", at("shared", "pt-PT"), instruction);
    const edit = [
      { kind: "rule", value: parent("Trate o leitor por tu.") },
      { kind: "rule", value: parent("Trate o leitor por você.") },
    ] as [Entity, Entity];
    const off = marker("o", MOBILE, "rules", "tone", "off");
    const frOnly = base({ projects: { bookshop: narrow(["fr-FR"]) }, rules: [parent("Trate o leitor por tu.")], markers: [off] });
    expect(publish(frOnly, edit).reviews).toEqual([]);
    const both = { ...frOnly, projects: { bookshop: narrow(["fr-FR", "pt-PT"]) } };
    expect(publish(both, edit).reviews).toEqual([{ ref: "marker:o", reason: "changed" }]);
  });

  it("flags an entry whose parent moves to another source's layer, and not the moved entry itself", () => {
    const parent = rule("p", "tone", BOOKSHOP, "Be warm.");
    const elsewhere = { ...parent, scope: at("bookshop", "global", "default") };
    const { reviews } = publish(base({ rules: [parent, mobile] }), [
      { kind: "rule", value: parent },
      { kind: "rule", value: elsewhere },
    ]);
    expect(reviews).toEqual([{ ref: "rule:m", reason: "unmatched" }]);
  });

  it("flags an off marker when a term whose key differs only in capitals is edited", () => {
    const parent = term("t", SHARED_FR, "basket", "Panier", { ignoreCase: true });
    const off = marker("o", BOOKSHOP_FR, "terms", "BASKET", "off");
    const { reviews } = publish(base({ terms: [parent], markers: [off] }), [
      { kind: "term", value: parent },
      { kind: "term", value: { ...parent, translation: "Caddie" } },
    ]);
    expect(reviews).toEqual([{ ref: "marker:o", reason: "changed" }]);
  });

  it("flags a term marker when its parent's Ignore capitalisation change stops it linking", () => {
    const parent = term("t", SHARED_FR, "basket", "Panier", { ignoreCase: true });
    const off = marker("o", BOOKSHOP_FR, "terms", "Basket", "off");
    const { reviews } = publish(base({ terms: [parent], markers: [off] }), [
      { kind: "term", value: parent },
      { kind: "term", value: { ...parent, ignoreCase: false } },
    ]);
    expect(reviews).toEqual([{ ref: "marker:o", reason: "unmatched" }]);
  });
});

describe("changedSources edge cases", () => {
  it("reports only the source whose own layer changed", () => {
    const before = base();
    const after = applyChanges(before, [change(null, { kind: "rule", value: rule("m", "tone", MOBILE_FR, "Be brief.") })]);
    expect(changedSources(before, after)).toEqual([{ project: "bookshop", source: "mobile", locales: ["fr-FR"] }]);
  });

  it("reports a locale the project adds, for every source that uses it", () => {
    const before = base();
    const grown = project("bookshop", ["fr-FR", "pt-PT", "es-ES"], { sources: bookshop().sources });
    const after = applyChanges(before, [change({ kind: "project", value: bookshop() }, { kind: "project", value: grown })]);
    expect(changedSources(before, after)).toEqual([
      { project: "bookshop", source: "default", locales: ["es-ES"] },
      { project: "bookshop", source: "mobile", locales: ["es-ES"] },
    ]);
  });

  it("reports nothing for an edit hidden by an off marker", () => {
    const g = rule("g", "tone", GLOBAL, "a");
    const before = base({ rules: [g], markers: [marker("o", BOOKSHOP, "rules", "tone", "off")] });
    const after = applyChanges(before, [change({ kind: "rule", value: g }, { kind: "rule", value: { ...g, instruction: "b" } })]);
    expect(changedSources(before, after)).toEqual([]);
  });
});

describe("off markers and Ignore capitalisation", () => {
  const projects = base().projects;
  // Two entries "Acme" and "ACME" (and an unrelated "Zeta"), both with the same `ignoreCase`, against one marker.
  // [entries ignoreCase, marker key, marker ignoreCase, which of "a" (Acme) and "b" (ACME) it turns off]
  const cases: [boolean, string, boolean, string[]][] = [
    [false, "acme", false, []],
    [false, "Acme", false, ["a"]],
    [false, "ACME", false, ["b"]],
    [false, "acme", true, ["a", "b"]],
    [false, "Acme", true, ["a", "b"]],
    [true, "acme", false, ["a", "b"]],
    [true, "ACME", false, ["a", "b"]],
  ];

  it("a Do not translate marker turns off exactly the entries it names, with Ignore capitalisation set and unset", () => {
    for (const [entriesIgnore, key, markerIgnores, off] of cases) {
      const entries = [
        dnt("a", GLOBAL, "Acme", { ignoreCase: entriesIgnore }),
        dnt("b", GLOBAL, "ACME", { ignoreCase: entriesIgnore }),
        dnt("z", GLOBAL, "Zeta"),
      ];
      const markers = [marker("o", BOOKSHOP, "dnt", key, "off", { ignoreCase: markerIgnores })];
      const rows = effectiveDnt(entries, [], MOBILE_FR, projects, markers, { includeOff: true });
      expect(
        rows.filter((r) => r.offBy).map((r) => r.entry.id),
        `entries ${entriesIgnore}, marker ${key} ${markerIgnores}`,
      ).toEqual(off);
      expect(rows.map((r) => r.entry.id)).toContain("z");
    }
  });

  it("a preferred translation marker turns off exactly the term it names, with Ignore capitalisation set and unset", () => {
    for (const [entriesIgnore, key, markerIgnores, off] of cases) {
      // Two terms that can match the same text are one entry in a layer, so only "Acme" is listed then.
      const terms = [
        term("a", SHARED_FR, "Acme", "Acmé", { ignoreCase: entriesIgnore }),
        term("b", SHARED_FR, "ACME", "ACMÉ", { ignoreCase: entriesIgnore }),
        term("z", SHARED_FR, "Zeta", "Zêta"),
      ];
      const markers = [marker("o", MOBILE_FR, "terms", key, "off", { ignoreCase: markerIgnores })];
      const rows = effectiveTerms(terms, MOBILE_FR, projects, markers, { includeOff: true });
      const listed = entriesIgnore ? off.filter((id) => id === "a") : off;
      expect(
        rows.filter((r) => r.offBy).map((r) => r.term.id),
        `terms ${entriesIgnore}, marker ${key} ${markerIgnores}`,
      ).toEqual(listed);
      expect(rows.map((r) => r.term.id)).toContain("z");
    }
  });

  it("the bundle drops exactly the entries an off marker names, in the source it sits in", () => {
    const ws = base({
      dnt: [dnt("a", GLOBAL, "Acme", { ignoreCase: true }), dnt("b", GLOBAL, "ACMEs"), dnt("c", GLOBAL, "Beta")],
      markers: [marker("o", MOBILE, "dnt", "acme", "off", { ignoreCase: true })],
    });
    expect(glossary(ws, "mobile").doNotTranslate).toEqual(["ACMEs", "Beta"]);
    expect(glossary(ws, "default").doNotTranslate).toEqual([{ term: "Acme", ignoreCase: true }, "ACMEs", "Beta"]);
  });
});

describe("entries with several approved translations and entry states", () => {
  const shared = term("t", SHARED_FR, "Basket", "Panier", { otherTranslations: ["Cabas"] });

  it("turning one off hides every translation, and the other sources still send them all", () => {
    const ws = base({ terms: [shared], markers: [marker("o", MOBILE_FR, "terms", "Basket", "off")] });
    expect(glossary(ws, "mobile").preferredTranslations).toEqual({});
    expect(glossary(ws, "default").preferredTranslations).toEqual({ Basket: { translation: ["Panier", "Cabas"] } });
  });

  it("an override replaces the whole list, and an on marker brings back the inherited one", () => {
    const override = term("p", MOBILE_FR, "Basket", "Corbeille");
    const overridden = base({ terms: [shared, override] });
    expect(glossary(overridden, "mobile").preferredTranslations).toEqual({ Basket: "Corbeille" });
    const off = base({ terms: [shared], markers: [marker("o", BOOKSHOP_FR, "terms", "Basket", "off")] });
    expect(glossary(off, "default").preferredTranslations).toEqual({});
    const back = base({
      terms: [shared],
      markers: [marker("o", BOOKSHOP_FR, "terms", "Basket", "off"), marker("n", MOBILE_FR, "terms", "Basket", "on")],
    });
    expect(glossary(back, "mobile").preferredTranslations).toEqual({ Basket: { translation: ["Panier", "Cabas"] } });
    expect(glossary(back, "default").preferredTranslations).toEqual({});
  });

  it("flags an override or an off when only one of the parent's translations changes", () => {
    const override = term("p", BOOKSHOP_FR, "Basket", "Corbeille");
    const off = marker("o", MOBILE_FR, "terms", "Basket", "off");
    const before = base({ terms: [shared], markers: [off] });
    const second = publish(before, [
      { kind: "term", value: shared },
      { kind: "term", value: { ...shared, otherTranslations: ["Corbeille"] } },
    ]);
    expect(second.reviews).toEqual([{ ref: "marker:o", reason: "changed" }]);
    const first = publish(base({ terms: [shared, override] }), [
      { kind: "term", value: shared },
      { kind: "term", value: { ...shared, translation: "Panier d'achat" } },
    ]);
    expect(first.reviews).toEqual([{ ref: "term:p", reason: "changed" }]);
  });

  it("doesn't flag a child when the parent's list only gains a repeat of its first translation", () => {
    const child = marker("o", MOBILE_FR, "terms", "Basket", "off");
    const { reviews } = publish(base({ terms: [shared], markers: [child] }), [
      { kind: "term", value: shared },
      { kind: "term", value: { ...shared, otherTranslations: ["Cabas", "Panier"] } },
    ]);
    expect(reviews).toEqual([]);
  });
});
