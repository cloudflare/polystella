import { describe, expect, it } from "vitest";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type DntEntry,
  type ListKind,
  type Marker,
  type Rule,
  SHARED,
  type Scope,
  type Term,
  type Workspace,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  sourceLabel,
  sourceLocales,
  translationsOf,
} from "../../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, dnt, marker, project, rule, term, workspace } from "../../tests/fixtures.js";
import { scopeLabel } from "./describe";
import {
  type EndsUpRow,
  type EntryRow,
  type Pending,
  dntRows,
  endsUp,
  entryState,
  layerStack,
  rowKey,
  ruleRows,
  stackSummary,
  stateText,
  termRows,
  visibleRows,
} from "./glossary-view";

const APP_DE = at("blog", "de-DE", "app");
const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "app", name: "Mobile app", locales: ["de-DE"] },
  { id: "kiosk", name: "Kiosk", locales: ["ja-JP"] },
];
const bookshop = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: SOURCES });

const rulesIn = (ws: Workspace, view: Scope) => ruleRows(effectiveRules(ws.rules, view, ws.projects, ws.markers, { includeOff: true }));
const termsIn = (ws: Workspace, view: Scope) => termRows(effectiveTerms(ws.terms, view, ws.projects, ws.markers, { includeOff: true }));
const dntIn = (ws: Workspace, view: Scope) => dntRows(effectiveDnt(ws.dnt, ws.terms, view, ws.projects, ws.markers, { includeOff: true }));
const rowsOf = (list: ListKind, ws: Workspace, view: Scope): EntryRow[] =>
  list === "rules" ? rulesIn(ws, view) : list === "terms" ? termsIn(ws, view) : dntIn(ws, view);

const find = (rows: EntryRow[], key: string): EntryRow => {
  const found = rows.find((r) => rowKey(r) === key);
  if (!found) throw new Error(`No row ${key}`);
  return found;
};
const pending = (flagged: string[] = [], unpublished: string[] = []): Pending => ({
  flagged: new Set(flagged),
  unpublished: new Set(unpublished),
});

/** What each source ends up with, worked out by resolving the whole workspace for every source: no filtering. */
function reference(row: EntryRow, view: Scope, ws: Workspace): EndsUpRow[] {
  if (view.source !== ALL_SOURCES) return [];
  const projects = view.project === SHARED ? Object.values(ws.projects) : [ws.projects[view.project]].flatMap((p) => (p ? [p] : []));
  return projects.flatMap((p) =>
    p.sources.flatMap((s): EndsUpRow[] => {
      if (view.locale !== ALL_LOCALES && !sourceLocales(p, s.id).includes(view.locale)) return [];
      const found = rowsOf(row.list, ws, { project: p.id, source: s.id, locale: view.locale }).find((r) =>
        [r.entry, ...r.replaces].some((v) => v.id === row.entry.id),
      );
      if (!found) return [];
      const base = { project: p.id, source: s.id, label: sourceLabel(p, s.id) };
      if (found.offBy) {
        const detail =
          found.offBy === "useShared"
            ? "This project doesn't use the shared list"
            : found.offBy === "sourceLocale"
              ? "Written for the project's source locale"
              : `Turned off in ${scopeLabel(found.offBy.scope, ws.projects)}`;
        return [{ ...base, kind: "off", detail }];
      }
      if (found.beatenBy) return [{ ...base, kind: "instead", detail: `“${translationsOf(found.beatenBy).join(" · ")}” wins` }];
      if (found.entry.id !== row.entry.id)
        return [{ ...base, kind: "edited", detail: `Edited in ${scopeLabel(found.entry.scope, ws.projects)}` }];
      return [{ ...base, kind: "uses", detail: "" }];
    }),
  );
}

const PROJECT_VIEWS: Scope[] = [
  GLOBAL,
  SHARED_DE,
  at(SHARED, "ja-JP"),
  BLOG,
  BLOG_DE,
  at("blog", "ja-JP"),
  at("www", ALL_LOCALES),
  at("www", "de-DE"),
];

const PHRASES = { uses: "uses this", edited: "edited", instead: "uses a preferred translation instead", off: "off" } as const;

/** The most common result first, then the others by where they differ; ties go in the order uses, edited, instead, off. */
function expectedMixedDetail(own: { kind: EndsUpRow["kind"]; locale: string }[]): string {
  const groups = (Object.keys(PHRASES) as (keyof typeof PHRASES)[])
    .map((kind) => ({ kind, locales: own.filter((x) => x.kind === kind).map((x) => x.locale) }))
    .filter((g) => g.locales.length > 0)
    .sort((a, b) => b.locales.length - a.locales.length);
  const [common, ...others] = groups;
  if (!common) throw new Error("No results");
  const where = (locales: string[]) => (locales.length > 3 ? `${locales.length} locales` : locales.join("/"));
  const first = PHRASES[common.kind];
  return [`${first.charAt(0).toUpperCase()}${first.slice(1)}`, ...others.map((g) => `${PHRASES[g.kind]} in ${where(g.locales)}`)].join(
    ", ",
  );
}

/** At all locales a source ends up with what it ends up with in each language it uses: equal results stay one, different ones become "mixed". */
function expectAcrossLocales(row: EntryRow, view: Scope, ws: Workspace, actual: EndsUpRow[]): void {
  const locales = [...new Set(Object.values(ws.projects).flatMap((p) => p.sources.flatMap((s) => sourceLocales(p, s.id))))];
  const perLocale = locales.flatMap((locale) => reference(row, { ...view, locale }, ws).map((r) => ({ ...r, locale })));
  const sourceKey = (r: EndsUpRow) => `${r.project}:${r.source}`;
  expect(actual.map(sourceKey).sort()).toEqual([...new Set(perLocale.map(sourceKey))].sort());
  for (const r of actual) {
    const project = ws.projects[r.project];
    if (!project) throw new Error(`No project ${r.project}`);
    const published = sourceLocales(project, r.source);
    const own = perLocale
      .filter((x) => sourceKey(x) === sourceKey(r))
      .sort((a, b) => published.indexOf(a.locale) - published.indexOf(b.locale));
    const kinds = new Set(own.map((x) => x.kind));
    if (kinds.size === 1) {
      expect(r.kind).toBe(own[0]?.kind);
      expect(r.detail.split("; ").sort()).toEqual([...new Set(own.map((x) => x.detail))].sort());
    } else {
      expect(r.kind).toBe("mixed");
      expect(r.detail).toBe(expectedMixedDetail(own));
    }
  }
}

/** Every row of every list, in every project or shared view: `endsUp` must equal the unfiltered reference. */
function compareAll(ws: Workspace): { rows: number; kinds: Set<string> } {
  let rows = 0;
  const kinds = new Set<string>();
  for (const list of ["rules", "dnt", "terms"] as const) {
    for (const view of PROJECT_VIEWS) {
      for (const row of rowsOf(list, ws, view)) {
        const actual = endsUp(row, view, ws);
        if (view.locale === ALL_LOCALES) expectAcrossLocales(row, view, ws, actual);
        else expect(actual).toEqual(reference(row, view, ws));
        rows += 1;
        for (const r of actual) kinds.add(r.kind);
      }
    }
  }
  return { rows, kinds };
}

// Small deterministic PRNG (mulberry32), so a failing seed can be replayed.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const SCOPES: Scope[] = [SHARED, "blog", "www"].flatMap((p) => {
  const sources = p === SHARED ? [ALL_SOURCES] : p === "blog" ? [ALL_SOURCES, "default", "app", "kiosk"] : [ALL_SOURCES, "default"];
  return sources.flatMap((s) => [ALL_LOCALES, "de-DE", "ja-JP"].map((l) => at(p, l, s)));
});
const TEXTS = ["API", "api", "Api", "cart", "Cart"];
const RULE_IDS = ["tone", "voice", "Tone"];

function randomWorkspace(seed: number): Workspace {
  const next = prng(seed);
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: T[]): T => items[int(items.length)] as T;
  const chance = (p: number) => next() < p;
  const some = <T>(max: number, make: (i: number) => T): T[] => Array.from({ length: int(max + 1) }, (_, i) => make(i));
  const flags = () => (chance(0.4) ? { ignoreCase: true } : {});
  const rules: Rule[] = some(6, (i) => rule(`r${i}`, pick(RULE_IDS), pick(SCOPES), `Rule ${i}`));
  const dnts: DntEntry[] = some(6, (i) => dnt(`d${i}`, pick(SCOPES), pick(TEXTS), flags()));
  const terms: Term[] = some(6, (i) => term(`t${i}`, pick(SCOPES), pick(TEXTS), `Begriff ${i}`, flags()));
  const markers: Marker[] = some(9, (i) => {
    const list = pick<ListKind>(["rules", "dnt", "terms"]);
    const key = list === "rules" ? pick(RULE_IDS) : pick(TEXTS);
    return marker(
      `m${i}`,
      pick(SCOPES),
      list,
      key,
      chance(0.6) ? "off" : "on",
      list !== "rules" && chance(0.4) ? { ignoreCase: true } : {},
    );
  });
  const useShared = () => ({ rules: !chance(0.25), dnt: !chance(0.25), terms: !chance(0.25) });
  return workspace({
    projects: {
      blog: project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: SOURCES, useShared: useShared() }),
      www: project("www", ["de-DE", "ja-JP"], { name: "Stationery", useShared: useShared() }),
    },
    rules,
    dnt: dnts,
    terms,
    markers,
  });
}

describe("endsUp matches resolving the whole workspace for every source", () => {
  it("on a hand-built workspace with mixed-case twins, markers on and off and a beaten Do not translate", () => {
    const ws = workspace({
      projects: {
        blog: bookshop,
        www: project("www", ["de-DE"], { name: "Stationery", useShared: { rules: true, dnt: false, terms: true } }),
      },
      rules: [rule("r1", "tone", GLOBAL, "x"), rule("r2", "tone", APP_DE, "y"), rule("r3", "Tone", BLOG, "z")],
      dnt: [
        dnt("d1", GLOBAL, "API", { ignoreCase: true }),
        dnt("d2", GLOBAL, "api"),
        dnt("d3", BLOG, "Api", { ignoreCase: true }),
        dnt("d4", at("blog", "de-DE", "default"), "cart"),
      ],
      terms: [term("t1", APP_DE, "API", "die API"), term("t2", SHARED_DE, "cart", "Wagen", { ignoreCase: true })],
      markers: [
        marker("m1", at("blog", "de-DE", "default"), "dnt", "API", "off", { ignoreCase: true }),
        marker("m2", BLOG_DE, "dnt", "api", "on"),
        marker("m3", at("www", "de-DE"), "dnt", "API", "on", { ignoreCase: true }),
        marker("m4", BLOG, "rules", "tone", "off"),
        marker("m5", APP_DE, "rules", "tone", "on"),
        marker("m6", at("blog", ALL_LOCALES, "default"), "terms", "Cart", "off", { ignoreCase: true }),
      ],
    });
    const { rows, kinds } = compareAll(ws);
    expect(rows).toBeGreaterThan(10);
    expect([...kinds].sort()).toEqual(["edited", "instead", "mixed", "off", "uses"]);
  });

  it("on 200 seeded random workspaces, for rules, Do not translate and preferred translations", () => {
    const kinds = new Set<string>();
    let rows = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const ws = randomWorkspace(seed);
      try {
        const result = compareAll(ws);
        rows += result.rows;
        for (const k of result.kinds) kinds.add(k);
      } catch (error) {
        throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Guard against a generator that never produces the interesting results.
    expect(rows).toBeGreaterThan(1000);
    expect([...kinds].sort()).toEqual(["edited", "instead", "mixed", "off", "uses"]);
  });
});

describe("states with markers and switches", () => {
  const workspaceWith = (extra: Partial<Workspace>) => workspace({ projects: { blog: bookshop }, ...extra });

  it("an off marker above an on marker turns the entry off; the reverse keeps it on", () => {
    const ws = workspaceWith({
      rules: [rule("r", "voice", GLOBAL, "x")],
      markers: [marker("m-off", APP_DE, "rules", "voice", "off"), marker("m-on", BLOG, "rules", "voice", "on")],
    });
    const row = find(rulesIn(ws, APP_DE), "voice");
    expect(entryState(row, APP_DE)).toEqual({ kind: "off-here" });
    expect(layerStack(row, APP_DE, ws.markers).map((l) => l.role)).toEqual(["off", "empty", "empty", "on", "empty", "unused"]);
    expect(visibleRows([row], APP_DE, pending(), { showDetails: false })).toEqual([]);
  });

  it("an on marker with nothing off stays visible and follows the original", () => {
    const ws = workspaceWith({
      rules: [rule("r", "voice", GLOBAL, "x")],
      markers: [marker("m-on", APP_DE, "rules", "voice", "on")],
    });
    const row = find(rulesIn(ws, APP_DE), "voice");
    expect(row.offBy).toBeUndefined();
    expect(entryState(row, APP_DE)).toEqual({ kind: "on", follows: GLOBAL });
    expect(stateText(entryState(row, APP_DE), ws.projects)).toBe("On here (follows Global)");
    expect(stackSummary(row, APP_DE, ws.projects)).toBe("Turned on here, follows Global");
    expect(layerStack(row, APP_DE, ws.markers)[0]?.role).toBe("on");
    expect(visibleRows([row], APP_DE, pending(), { showDetails: false })).toEqual([row]);
  });

  it("an on marker in an upper layer brings back what the project's switch turned off", () => {
    const ws = workspace({
      projects: { blog: project("blog", ["de-DE"], { name: "Bookshop", useShared: { rules: false, dnt: true, terms: true } }) },
      rules: [rule("r1", "voice", GLOBAL, "x"), rule("r2", "calm", GLOBAL, "x"), rule("r3", "loud", SHARED_DE, "x")],
      markers: [marker("m-on", BLOG, "rules", "voice", "on"), marker("m-shared-off", SHARED_DE, "rules", "loud", "off")],
    });
    const rows = rulesIn(ws, BLOG_DE);
    expect(entryState(find(rows, "calm"), BLOG_DE)).toEqual({ kind: "off-setting", setting: "useShared" });
    expect(find(rows, "voice").offBy).toBeUndefined();
    expect(entryState(find(rows, "voice"), BLOG_DE)).toEqual({ kind: "from", from: GLOBAL });
    expect(entryState(find(rulesIn(ws, BLOG), "voice"), BLOG)).toEqual({ kind: "on", follows: GLOBAL });
    // An off marker from the shared layers sits below the switch, which wins the explanation.
    expect(find(rows, "loud").offBy).toBe("useShared");
    expect(visibleRows(rows, BLOG_DE, pending(), { showDetails: false }).map(rowKey)).toEqual(["voice"]);
  });

  it("keeps two Do not translate entries that differ in case apart in one layer", () => {
    const ws = workspaceWith({
      dnt: [dnt("d1", GLOBAL, "API", { ignoreCase: true }), dnt("d2", GLOBAL, "api")],
      markers: [marker("m", BLOG, "dnt", "API", "off")],
    });
    const rows = dntIn(ws, APP_DE);
    expect(rows.map(rowKey).sort()).toEqual(["API", "api"]);
    expect(find(rows, "API").duplicateOf).toBe("api");
    // The marker has no Ignore capitalisation, so it can only reach the entry that ignores case.
    expect(entryState(find(rows, "API"), APP_DE)).toEqual({ kind: "off-by", by: BLOG });
    expect(entryState(find(rows, "api"), APP_DE)).toEqual({ kind: "from", from: GLOBAL });
    expect(visibleRows(rows, APP_DE, pending(), { showDetails: false }).map(rowKey)).toEqual(["api"]);
    expect(visibleRows(rows, APP_DE, pending(), { showDetails: false, selected: "API" }).map(rowKey).sort()).toEqual(["API", "api"]);
  });

  it("keeps two identical Do not translate entries in one layer apart", () => {
    const ws = workspaceWith({ dnt: [dnt("d1", GLOBAL, "API"), dnt("d2", GLOBAL, "API")] });
    const rows = dntIn(ws, APP_DE);
    expect(rows.map((r) => r.entry.id)).toEqual(["d1", "d2"]);
    expect(new Set(rows.map(rowKey)).size).toBe(2);
    for (const row of rows) expect(rows.find((r) => rowKey(r) === rowKey(row))).toBe(row);
    // The first keeps the plain key, so a row that was alone stays selected when an identical one is added.
    expect(rows.map(rowKey)[0]).toBe("API");
    // A version in a higher layer replaces both, and then is the only row.
    const replaced = workspaceWith({ dnt: [dnt("d1", GLOBAL, "API"), dnt("d2", GLOBAL, "API"), dnt("d3", BLOG, "API")] });
    expect(dntIn(replaced, APP_DE).map(rowKey)).toEqual(["API"]);
  });

  it("numbers three identical Do not translate entries in order, and leaves other terms and layers alone", () => {
    const ws = workspaceWith({
      dnt: [
        dnt("d1", GLOBAL, "API"),
        dnt("d2", GLOBAL, "API"),
        dnt("d3", GLOBAL, "API"),
        dnt("d4", GLOBAL, "cart"),
        dnt("d5", BLOG, "other"),
        dnt("d6", BLOG, "other", { ignoreCase: true }),
      ],
    });
    const keys = dntIn(ws, APP_DE).map((r): [string, string] => [r.entry.id ?? "", rowKey(r)]);
    expect(keys.filter(([id]) => ["d1", "d2", "d3", "d4"].includes(id))).toEqual([
      ["d1", "API"],
      ["d2", "API\u001f1"],
      ["d3", "API\u001f2"],
      ["d4", "cart"],
    ]);
    expect(new Set(keys.map(([, key]) => key)).size).toBe(keys.length);
  });

  it("keeps twins that differ only in Ignore capitalisation apart", () => {
    const ws = workspaceWith({ dnt: [dnt("d1", GLOBAL, "API", { ignoreCase: true }), dnt("d2", GLOBAL, "API")] });
    const rows = dntIn(ws, APP_DE);
    expect(rows.map((r) => r.entry.id)).toEqual(["d1", "d2"]);
    expect(new Set(rows.map(rowKey)).size).toBe(2);
    expect(rows.map((r) => find(rows, rowKey(r)))).toEqual(rows);
  });

  it("a winner in a lower layer lists every version it replaces, highest first", () => {
    const ws = workspaceWith({
      rules: [rule("r1", "voice", GLOBAL, "one"), rule("r2", "voice", SHARED_DE, "two"), rule("r3", "voice", BLOG, "three")],
    });
    const row = find(rulesIn(ws, APP_DE), "voice");
    expect(row.entry.id).toBe("r3");
    expect(row.replaces.map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(entryState(row, APP_DE)).toEqual({ kind: "from", from: BLOG });
    expect(stackSummary(row, APP_DE, ws.projects)).toBe("From Bookshop · all locales, replaces Shared · de-DE");
    expect(layerStack(row, APP_DE, ws.markers).map((l) => [l.role, l.value])).toEqual([
      ["empty", undefined],
      ["empty", undefined],
      ["empty", undefined],
      ["used", "three"],
      ["replaced", "two"],
      ["replaced", "one"],
    ]);
  });

  it("gives preferred translations no rows at all locales, and no preferred translation to beat Do not translate", () => {
    const ws = workspaceWith({
      dnt: [dnt("d", GLOBAL, "API")],
      terms: [term("t-all", GLOBAL, "API", "die API"), term("t-de", SHARED_DE, "API", "die API")],
    });
    const termRowsAtGlobal = termsIn(ws, GLOBAL);
    expect(termRowsAtGlobal).toEqual([]);
    expect(visibleRows(termRowsAtGlobal, GLOBAL, pending(), { showDetails: true })).toEqual([]);
    expect(find(dntIn(ws, GLOBAL), "API").beatenBy).toBeUndefined();
    expect(find(dntIn(ws, SHARED_DE), "API").beatenBy?.id).toBe("t-de");
    expect(layerStack(find(termsIn(ws, SHARED_DE), "API"), SHARED_DE, ws.markers).map((l) => l.scope)).toEqual([SHARED_DE]);
  });
});

describe("state words", () => {
  it("never use the word terminology, in any state of any row", () => {
    const check = (ws: Workspace) => {
      for (const list of ["rules", "dnt", "terms"] as const) {
        for (const view of [...PROJECT_VIEWS, APP_DE, at("blog", "de-DE", "kiosk")]) {
          for (const row of rowsOf(list, ws, view)) {
            const state = entryState(row, view);
            const text = `${stateText(state, ws.projects)} ${stackSummary(row, view, ws.projects)}`;
            expect(text).not.toContain("erminology");
          }
        }
      }
    };
    for (let seed = 1; seed <= 40; seed += 1) check(randomWorkspace(seed));
  });
});
