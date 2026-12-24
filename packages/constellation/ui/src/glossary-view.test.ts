import { describe, expect, it, vi } from "vitest";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Scope,
  type Term,
  type Workspace,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
} from "../../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, dnt, marker, project, rule, term, workspace } from "../../tests/fixtures.js";
import {
  type EntryRow,
  type Pending,
  dntRows,
  endsUp,
  endsUpSummary,
  entryState,
  layerStack,
  offCount,
  rowKey,
  rowMarkers,
  ruleRows,
  stackSummary,
  sameAsSource,
  stateText,
  termNeedsAttention,
  termRows,
  visibleRows,
  selectionIn,
} from "./glossary-view";

// Counts what reaches `merge.ts` and still runs the real function.
vi.mock("../../src/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/index.js")>();
  return { ...actual, effectiveDnt: vi.fn(actual.effectiveDnt) };
});

const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "app", name: "Mobile app", locales: ["de-DE"] },
  { id: "kiosk", name: "Kiosk", locales: ["de-DE"] },
];
const APP_DE = at("blog", "de-DE", "app");
const KIOSK_DE = at("blog", "de-DE", "kiosk");
const WWW_DE = at("www", "de-DE");

const bookshop = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", sources: SOURCES });
const stationery = project("www", ["de-DE"], { name: "Stationery" });
const projects = { blog: bookshop, www: stationery };

const rulesIn = (ws: Workspace, view: Scope) => ruleRows(effectiveRules(ws.rules, view, ws.projects, ws.markers, { includeOff: true }));
const termsIn = (ws: Workspace, view: Scope) => termRows(effectiveTerms(ws.terms, view, ws.projects, ws.markers, { includeOff: true }));
const dntIn = (ws: Workspace, view: Scope) => dntRows(effectiveDnt(ws.dnt, ws.terms, view, ws.projects, ws.markers, { includeOff: true }));

const find = (rows: EntryRow[], key: string): EntryRow => {
  const found = rows.find((r) => rowKey(r) === key);
  if (!found) throw new Error(`No row ${key}`);
  return found;
};

const pending = (flagged: string[] = [], unpublished: string[] = []): Pending => ({
  flagged: new Set(flagged),
  unpublished: new Set(unpublished),
});

describe("entryState", () => {
  const ws = workspace({
    projects: { blog: bookshop },
    rules: [
      rule("r-from", "from", GLOBAL, "Be friendly."),
      rule("r-added", "added", APP_DE, "Own rule."),
      rule("r-low", "edited", BLOG_DE, "Low."),
      rule("r-edit", "edited", APP_DE, "Edited."),
      rule("r-off-here", "offhere", GLOBAL, "x"),
      rule("r-off-by", "offby", GLOBAL, "x"),
      rule("r-on", "onhere", GLOBAL, "x"),
    ],
    markers: [
      marker("m-here", APP_DE, "rules", "offhere", "off"),
      marker("m-by", BLOG, "rules", "offby", "off"),
      marker("m-on-off", BLOG, "rules", "onhere", "off"),
      marker("m-on", APP_DE, "rules", "onhere", "on"),
    ],
  });
  const rows = rulesIn(ws, APP_DE);
  const state = (key: string) => entryState(find(rows, key), APP_DE);
  const text = (key: string) => stateText(state(key), ws.projects);

  it("names every state a row can be in", () => {
    expect(state("from")).toEqual({ kind: "from", from: GLOBAL });
    expect(state("added")).toEqual({ kind: "added" });
    expect(state("edited")).toEqual({ kind: "edited" });
    expect(state("offhere")).toEqual({ kind: "off-here" });
    expect(state("offby")).toEqual({ kind: "off-by", by: BLOG });
    expect(state("onhere")).toEqual({ kind: "on", follows: GLOBAL });
  });

  it("says each state in words that don't rely on colour", () => {
    expect(text("from")).toBe("From Global");
    expect(text("added")).toBe("Added here");
    expect(text("edited")).toBe("Edited here");
    expect(text("offhere")).toBe("Off here");
    expect(text("offby")).toBe("Off by Bookshop · all locales");
    expect(text("onhere")).toBe("On here (follows Global)");
  });

  it("tells a project that switched off a shared list from a single off marker", () => {
    const switchedOff = workspace({
      projects: { blog: project("blog", ["de-DE"], { name: "Bookshop", useShared: { rules: false, dnt: true, terms: true } }) },
      rules: [rule("r", "voice", GLOBAL, "x")],
    });
    const row = find(rulesIn(switchedOff, BLOG_DE), "voice");
    expect(entryState(row, BLOG_DE)).toEqual({ kind: "off-setting", setting: "useShared" });
    expect(stateText(entryState(row, BLOG_DE), switchedOff.projects)).toBe("Off by project setting");
  });

  it("says a source in another language gets no inherited preferred translations, there and where the entry ends up", () => {
    const sources = [
      { id: "default", name: "Help center" },
      { id: "app", name: "Mobile app", sourceLocale: "fr-FR" },
    ];
    const french = workspace({
      projects: { blog: project("blog", ["de-DE"], { name: "Bookshop", sources }) },
      terms: [term("t", BLOG_DE, "Basket", "Warenkorb")],
    });
    const row = find(termsIn(french, APP_DE), "Basket");
    expect(stateText(entryState(row, APP_DE), french.projects)).toBe("Off: written for the project's source locale");
    expect(stackSummary(row, APP_DE, french.projects)).toBe(
      "Off because it's written for the project's source locale, from Bookshop · de-DE",
    );
    expect(endsUp(find(termsIn(french, BLOG_DE), "Basket"), BLOG_DE, french).map((r) => [r.label, r.kind, r.detail])).toEqual([
      ["Bookshop · Help center", "uses", ""],
      ["Bookshop · Mobile app", "off", "Written for the project's source locale"],
    ]);
  });
});

describe("visibleRows", () => {
  const ws = workspace({
    projects: { blog: bookshop },
    rules: ["on", "quiet", "flagged", "fresh", "chosen"].map((id) => rule(id, id, GLOBAL, "x")),
    markers: ["quiet", "flagged", "fresh", "chosen"].map((id) => marker(`m-${id}`, APP_DE, "rules", id, "off")),
  });
  const rows = rulesIn(ws, APP_DE);
  const keys = (list: EntryRow[]) => list.map(rowKey);
  const waiting = pending(["marker:m-flagged"], ["marker:m-fresh"]);

  it("lists only what applies, plus off rows someone has to act on", () => {
    expect(keys(visibleRows(rows, APP_DE, waiting, { showDetails: false }))).toEqual(["on", "flagged", "fresh"]);
  });

  it("keeps the selected row until another is selected", () => {
    expect(keys(visibleRows(rows, APP_DE, waiting, { showDetails: false, selected: "chosen" }))).toEqual([
      "on",
      "flagged",
      "fresh",
      "chosen",
    ]);
    expect(keys(visibleRows(rows, APP_DE, waiting, { showDetails: false, selected: "on" }))).toEqual(["on", "flagged", "fresh"]);
  });

  it("lists every row with details on, and counts the off ones", () => {
    expect(keys(visibleRows(rows, APP_DE, waiting, { showDetails: true }))).toEqual(keys(rows));
    expect(offCount(rows)).toBe(4);
  });

  it("doesn't keep an off row for a pending change to the version it hides", () => {
    expect(keys(visibleRows(rows, APP_DE, pending([], ["rule:quiet"]), { showDetails: false }))).toEqual(["on"]);
  });
});

describe("rowMarkers", () => {
  const ws = workspace({
    projects: { blog: bookshop },
    rules: [rule("r-shared", "shared", GLOBAL, "x"), rule("r-own", "own", APP_DE, "x"), rule("r-off", "off", GLOBAL, "x")],
    markers: [marker("m-off", APP_DE, "rules", "off", "off")],
  });
  const rows = rulesIn(ws, APP_DE);
  const markers = (key: string, waiting: Pending) => rowMarkers(find(rows, key), APP_DE, waiting);

  it("shows Needs review for the layer's own version or marker", () => {
    expect(markers("own", pending(["rule:r-own"]))).toEqual({ needsReview: true, unpublished: false });
    expect(markers("off", pending(["marker:m-off"]))).toEqual({ needsReview: true, unpublished: false });
    expect(markers("shared", pending(["rule:r-shared"]))).toEqual({ needsReview: false, unpublished: false });
  });

  it("shows Unpublished for a pending change to what the row shows or to this layer's marker", () => {
    expect(markers("own", pending([], ["rule:r-own"])).unpublished).toBe(true);
    expect(markers("shared", pending([], ["rule:r-shared"])).unpublished).toBe(true);
    expect(markers("off", pending([], ["marker:m-off"])).unpublished).toBe(true);
    expect(markers("off", pending([], ["rule:r-off"])).unpublished).toBe(false);
  });
});

describe("layerStack and stackSummary", () => {
  const ws = workspace({
    projects: { blog: bookshop },
    terms: [term("t-shared", SHARED_DE, "cart", "Wagen"), term("t-blog", BLOG_DE, "cart", "Warenkorb")],
    rules: [rule("r", "voice", GLOBAL, "Be friendly.")],
    markers: [marker("m", BLOG_DE, "terms", "cart", "on")],
  });

  it("hides layers that can't hold a preferred translation", () => {
    const row = find(termsIn(ws, APP_DE), "cart");
    expect(layerStack(row, APP_DE, ws.markers).map((l) => [l.scope, l.role])).toEqual([
      [APP_DE, "empty"],
      [BLOG_DE, "used"],
      [SHARED_DE, "replaced"],
    ]);
    expect(layerStack(find(rulesIn(ws, APP_DE), "voice"), APP_DE, ws.markers)).toHaveLength(6);
  });

  it("marks winners, replaced versions and markers", () => {
    const off = workspace({
      projects: { blog: bookshop },
      rules: [rule("r", "voice", GLOBAL, "Be friendly.")],
      markers: [marker("m", BLOG, "rules", "voice", "off"), marker("m2", APP_DE, "rules", "voice", "on")],
    });
    const stack = layerStack(find(rulesIn(off, APP_DE), "voice"), APP_DE, off.markers);
    expect(stack.map((l) => l.role)).toEqual(["on", "empty", "empty", "off", "empty", "used"]);
    expect(stack.at(-1)?.value).toBe("Be friendly.");
  });

  it("shows a marker that sits below the version that wins", () => {
    const below = (state: "on" | "off") =>
      workspace({
        projects: { blog: bookshop },
        rules: [rule("a", "voice", GLOBAL, "Be friendly."), rule("b", "voice", BLOG, "Be brief.")],
        markers: [marker("m", SHARED_DE, "rules", "voice", state)],
      });
    for (const state of ["off", "on"] as const) {
      const ws = below(state);
      const row = find(rulesIn(ws, APP_DE), "voice");
      expect(row.markers).toEqual([]);
      expect(layerStack(row, APP_DE, ws.markers).map((l) => l.role)).toEqual(["empty", "empty", "empty", "used", state, "replaced"]);
    }
  });

  it("doesn't link a marker below the winner that can't reach the entry, or one from another list", () => {
    const ws = workspace({
      projects: { blog: bookshop },
      dnt: [dnt("d", BLOG, "API")],
      rules: [rule("r", "API", BLOG, "Be brief.")],
      markers: [
        // Exact capitalisation on the entry, "api" can't be reached by it unless the marker ignores case.
        marker("m-other-case", SHARED_DE, "dnt", "api", "off"),
        marker("m-ignore-case", GLOBAL, "dnt", "api", "off", { ignoreCase: true }),
        marker("m-other-list", SHARED_DE, "rules", "API", "off"),
      ],
    });
    const roles = (list: "dnt" | "rules") => {
      const row = find(list === "dnt" ? dntIn(ws, APP_DE) : rulesIn(ws, APP_DE), "API");
      return layerStack(row, APP_DE, ws.markers).map((l) => l.role);
    };
    // Only the marker that ignores case reaches "API"; the rules marker in SHARED_DE shares its key but not its list.
    expect(roles("dnt")).toEqual(["empty", "empty", "empty", "used", "empty", "off"]);
    // The rules row sees only the rules marker, not the Do not translate ones.
    expect(roles("rules")).toEqual(["empty", "empty", "empty", "used", "off", "empty"]);
  });

  it("sums up where the value comes from in one line", () => {
    const row = find(termsIn(ws, APP_DE), "cart");
    expect(stackSummary(row, APP_DE, ws.projects)).toBe("From Bookshop · de-DE, replaces Shared · de-DE");
    expect(stackSummary(find(rulesIn(ws, APP_DE), "voice"), APP_DE, ws.projects)).toBe("From Global");
  });

  it("sums up an edit, a switch and an off row", () => {
    const edited = workspace({
      projects: { blog: bookshop },
      rules: [rule("a", "voice", GLOBAL, "x"), rule("b", "voice", APP_DE, "y")],
    });
    expect(stackSummary(find(rulesIn(edited, APP_DE), "voice"), APP_DE, edited.projects)).toBe("Edited here, replaces Global");
    const off = workspace({
      projects: { blog: bookshop },
      rules: [rule("a", "voice", GLOBAL, "x")],
      markers: [marker("m", BLOG, "rules", "voice", "off")],
    });
    expect(stackSummary(find(rulesIn(off, APP_DE), "voice"), APP_DE, off.projects)).toBe(
      "Turned off in Bookshop · all locales, from Global",
    );
    const here = workspace({
      projects: { blog: bookshop },
      rules: [rule("a", "voice", GLOBAL, "x")],
      markers: [marker("m", APP_DE, "rules", "voice", "off")],
    });
    expect(stackSummary(find(rulesIn(here, APP_DE), "voice"), APP_DE, here.projects)).toBe("Turned off here, from Global");
    const setting = workspace({
      projects: { blog: project("blog", ["de-DE"], { name: "Bookshop", useShared: { rules: false, dnt: true, terms: true } }) },
      rules: [rule("a", "voice", GLOBAL, "x")],
    });
    expect(stackSummary(find(rulesIn(setting, BLOG_DE), "voice"), BLOG_DE, setting.projects)).toBe(
      "Off because this project doesn't use the shared list, from Global",
    );
  });
});

describe("endsUp", () => {
  const base = workspace({
    projects,
    rules: [rule("r-project", "tone", BLOG_DE, "Keep it warm."), rule("r-app", "tone", APP_DE, "Keep it short.")],
    markers: [marker("m-kiosk", KIOSK_DE, "rules", "tone", "off")],
  });
  const projectView = BLOG_DE;
  const open = (ws: Workspace, view: Scope, key: string) => find(rulesIn(ws, view), key);

  it("gives each source's result at project level", () => {
    const result = endsUp(open(base, projectView, "tone"), projectView, base);
    expect(result.map((r) => [r.label, r.kind])).toEqual([
      ["Bookshop · Help center", "uses"],
      ["Bookshop · Mobile app", "edited"],
      ["Bookshop · Kiosk", "off"],
    ]);
    expect(result[1]?.detail).toBe("Edited in Bookshop · Mobile app · de-DE");
    expect(result[2]?.detail).toBe("Turned off in Bookshop · Kiosk · de-DE");
    expect(endsUpSummary(result)).toBe("3 sources: 1 uses this, 1 edited, 1 off");
  });

  it("skips sources that don't publish the locale", () => {
    const ja = at("blog", "ja-JP");
    const jaWs = workspace({ projects, rules: [rule("r", "tone", ja, "x")] });
    const result = endsUp(open(jaWs, ja, "tone"), ja, jaWs);
    expect(result.map((r) => r.label)).toEqual(["Bookshop · Help center"]);
    expect(endsUpSummary(result)).toBe("1 source: 1 uses this");
  });

  it("covers a project with one source, and says nothing at source level", () => {
    const single = workspace({ projects, rules: [rule("r", "tone", WWW_DE, "x")] });
    const result = endsUp(open(single, WWW_DE, "tone"), WWW_DE, single);
    expect(result.map((r) => [r.label, r.kind])).toEqual([["Stationery", "uses"]]);
    expect(endsUpSummary(result)).toBe("1 source: 1 uses this");
    expect(endsUp(open(base, APP_DE, "tone"), APP_DE, base)).toEqual([]);
  });

  it("lists every project's sources at shared level, including a project that switched shared rules off", () => {
    const shared = workspace({
      projects: { blog: bookshop, www: { ...stationery, useShared: { rules: false, dnt: true, terms: true } } },
      rules: [rule("r-shared", "voice", SHARED_DE, "Be friendly."), rule("r-app", "voice", APP_DE, "Be brief.")],
    });
    const result = endsUp(open(shared, SHARED_DE, "voice"), SHARED_DE, shared);
    expect(result.map((r) => [r.label, r.kind])).toEqual([
      ["Bookshop · Help center", "uses"],
      ["Bookshop · Mobile app", "edited"],
      ["Bookshop · Kiosk", "uses"],
      ["Stationery", "off"],
    ]);
    expect(result[3]?.detail).toBe("This project doesn't use the shared list");
    expect(endsUpSummary(result)).toBe("4 sources: 2 use this, 1 edited, 1 off");
  });

  it("counts a Do not translate entry that a preferred translation beats in its own result", () => {
    const ws = workspace({
      projects,
      dnt: [dnt("d-api", GLOBAL, "API")],
      terms: [term("t-api", APP_DE, "API", "die API")],
      markers: [marker("m-off", KIOSK_DE, "dnt", "API", "off")],
    });
    const row = find(dntIn(ws, SHARED_DE), "API");
    const result = endsUp(row, SHARED_DE, ws);
    expect(result.map((r) => [r.label, r.kind])).toEqual([
      ["Bookshop · Help center", "uses"],
      ["Bookshop · Mobile app", "instead"],
      ["Bookshop · Kiosk", "off"],
      ["Stationery", "uses"],
    ]);
    expect(result[1]?.detail).toBe("“die API” wins");
    expect(endsUpSummary(result)).toBe("4 sources: 2 use this, 1 off, 1 uses a preferred translation instead");
    expect(endsUpSummary(result.slice(0, 3))).toBe("3 sources: 1 uses this, 1 off, 1 uses a preferred translation instead");
  });

  it("follows capitalisation links across layers", () => {
    const ws = workspace({
      projects,
      dnt: [dnt("d-lower", GLOBAL, "api"), dnt("d-upper", BLOG_DE, "API", { ignoreCase: true })],
    });
    const row = find(dntIn(ws, BLOG_DE), "API");
    expect(row.replaces.map((r) => r.id)).toEqual(["d-lower"]);
    expect(endsUp(row, BLOG_DE, ws).map((r) => r.kind)).toEqual(["uses", "uses", "uses"]);
    const shared = find(dntIn(ws, SHARED_DE), "api");
    expect(endsUp(shared, SHARED_DE, ws).map((r) => [r.label, r.kind])).toEqual([
      ["Bookshop · Help center", "edited"],
      ["Bookshop · Mobile app", "edited"],
      ["Bookshop · Kiosk", "edited"],
      ["Stationery", "uses"],
    ]);
  });

  it("sums up zero, one and several of each result", () => {
    expect(endsUpSummary([])).toBe("No source uses this locale");
    const one = (kind: "uses" | "edited" | "off" | "instead") => ({ project: "p", source: "s", label: "L", kind, detail: "" });
    expect(endsUpSummary([one("instead")])).toBe("1 source: 1 uses a preferred translation instead");
    expect(endsUpSummary([one("edited"), one("edited")])).toBe("2 sources: 2 edited");
  });

  it("gives a preferred translation a result per source in a locale view", () => {
    const ws = workspace({
      projects: { blog: bookshop, www: { ...stationery, useShared: { rules: true, dnt: true, terms: false } } },
      terms: [term("t-blog", BLOG_DE, "cart", "Warenkorb"), term("t-app", APP_DE, "cart", "Einkaufswagen")],
      markers: [marker("m-kiosk", KIOSK_DE, "terms", "cart", "off")],
    });
    const result = endsUp(find(termsIn(ws, BLOG_DE), "cart"), BLOG_DE, ws);
    expect(result.map((r) => [r.label, r.kind])).toEqual([
      ["Bookshop · Help center", "uses"],
      ["Bookshop · Mobile app", "edited"],
      ["Bookshop · Kiosk", "off"],
    ]);
    const shared = workspace({ projects: ws.projects, terms: [term("t-shared", SHARED_DE, "cart", "Wagen")] });
    expect(endsUp(find(termsIn(shared, SHARED_DE), "cart"), SHARED_DE, shared).map((r) => [r.label, r.kind])).toEqual([
      ["Bookshop · Help center", "uses"],
      ["Bookshop · Mobile app", "uses"],
      ["Bookshop · Kiosk", "uses"],
      ["Stationery", "off"],
    ]);
  });

  it("gives no preferred translation a result at all locales", () => {
    const ws = workspace({ projects, terms: [term("t", BLOG_DE, "cart", "Warenkorb")] });
    const row = find(termsIn(ws, BLOG_DE), "cart");
    expect(endsUp(row, { project: "blog", source: ALL_SOURCES, locale: ALL_LOCALES }, ws)).toEqual([]);
  });

  describe("at all locales", () => {
    const wide = project("blog", ["de-DE", "fr-FR", "ja-JP"], { name: "Bookshop", sources: [SOURCES[0] as (typeof SOURCES)[number]] });
    const DEFAULT_DE = at("blog", "de-DE", "default");
    const DEFAULT_FR = at("blog", "fr-FR", "default");
    const kinds = (ws: Workspace, row: EntryRow) => endsUp(row, BLOG, ws).map((r) => [r.label, r.kind, r.detail]);

    it("says so when a source turns a rule off in one language only", () => {
      const ws = workspace({
        projects: { blog: bookshop },
        rules: [rule("r", "tone", GLOBAL, "Keep it warm.")],
        markers: [marker("m", DEFAULT_DE, "rules", "tone", "off")],
      });
      expect(kinds(ws, open(ws, BLOG, "tone"))).toEqual([
        ["Bookshop · Help center", "mixed", "Uses this, off in de-DE"],
        ["Bookshop · Mobile app", "uses", ""],
        ["Bookshop · Kiosk", "uses", ""],
      ]);
      expect(endsUpSummary(endsUp(open(ws, BLOG, "tone"), BLOG, ws))).toBe("3 sources: 2 use this, 1 differs by language");
    });

    it("leaves out a language a draft removes from the project or its source, while its entries are still stored", () => {
      const offInGerman = { rules: [rule("r", "tone", GLOBAL, "x")], markers: [marker("m", DEFAULT_DE, "rules", "tone", "off")] };
      const before = workspace({ projects: { blog: wide }, ...offInGerman });
      expect(kinds(before, open(before, BLOG, "tone"))).toEqual([["Bookshop", "mixed", "Uses this, off in de-DE"]]);
      const dropped = workspace({ projects: { blog: { ...wide, locales: ["fr-FR", "ja-JP"] } }, ...offInGerman });
      expect(kinds(dropped, open(dropped, BLOG, "tone"))).toEqual([["Bookshop", "uses", ""]]);
      const narrowed = workspace({
        projects: { blog: { ...wide, sources: [{ ...(SOURCES[0] as (typeof SOURCES)[number]), locales: ["fr-FR", "ja-JP"] }] } },
        ...offInGerman,
      });
      expect(kinds(narrowed, open(narrowed, BLOG, "tone"))).toEqual([["Bookshop", "uses", ""]]);
    });

    it("doesn't call a rule off when a source turns it back on in one language", () => {
      const ws = workspace({
        projects: { blog: wide },
        rules: [rule("r", "tone", GLOBAL, "x")],
        markers: [marker("m-off", BLOG, "rules", "tone", "off"), marker("m-on", DEFAULT_DE, "rules", "tone", "on")],
      });
      expect(kinds(ws, open(ws, BLOG, "tone"))).toEqual([["Bookshop", "mixed", "Off, uses this in de-DE"]]);
    });

    it("names every group of languages that differs, and counts them when there are many", () => {
      const ws = workspace({
        projects: { blog: wide },
        rules: [rule("r1", "tone", GLOBAL, "x"), rule("r2", "tone", DEFAULT_FR, "y")],
        markers: [marker("m", DEFAULT_DE, "rules", "tone", "off")],
      });
      expect(kinds(ws, open(ws, BLOG, "tone"))).toEqual([["Bookshop", "mixed", "Uses this, edited in fr-FR, off in de-DE"]]);
      const many = project("blog", ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"], { name: "Bookshop" });
      const crowd = workspace({
        projects: { blog: many },
        rules: [rule("r", "tone", GLOBAL, "x")],
        markers: ["a1", "a2", "a3", "a4"].map((l) => marker(`m-${l}`, at("blog", l, "default"), "rules", "tone", "off")),
      });
      expect(kinds(crowd, open(crowd, BLOG, "tone"))).toEqual([["Bookshop", "mixed", "Uses this, off in 4 locales"]]);
    });

    it("sees a preferred translation that wins in one language only", () => {
      const ws = workspace({
        projects: { blog: wide },
        dnt: [dnt("d", GLOBAL, "API")],
        terms: [term("t", BLOG_DE, "API", "die API")],
      });
      expect(kinds(ws, find(dntIn(ws, BLOG), "API"))).toEqual([
        ["Bookshop", "mixed", "Uses this, uses a preferred translation instead in de-DE"],
      ]);
    });

    it("gives one plain result when every language agrees", () => {
      const ws = workspace({
        projects: { blog: wide },
        rules: [rule("r", "tone", GLOBAL, "x")],
        markers: [marker("m", BLOG, "rules", "tone", "off")],
      });
      expect(kinds(ws, open(ws, BLOG, "tone"))).toEqual([["Bookshop", "off", "Turned off in Bookshop · all locales"]]);
    });

    it("settles a tie between languages the same way whatever their order", () => {
      const four = project("blog", ["de-DE", "fr-FR", "ja-JP", "ko-KR"], { name: "Bookshop" });
      const ws = workspace({
        projects: { blog: four },
        rules: [rule("r", "tone", GLOBAL, "x")],
        markers: ["de-DE", "fr-FR"].map((l) => marker(`m-${l}`, at("blog", l, "default"), "rules", "tone", "off")),
      });
      expect(kinds(ws, open(ws, BLOG, "tone"))).toEqual([["Bookshop", "mixed", "Uses this, off in de-DE/fr-FR"]]);
    });

    it("puts edited before a preferred translation before off when nothing is more common", () => {
      const ws = workspace({
        projects: { blog: wide },
        dnt: [dnt("d", GLOBAL, "API"), dnt("d-ja", at("blog", "ja-JP"), "API")],
        terms: [term("t", BLOG_DE, "API", "die API")],
        markers: [marker("m", DEFAULT_FR, "dnt", "API", "off")],
      });
      expect(kinds(ws, find(dntIn(ws, BLOG), "API"))).toEqual([
        ["Bookshop", "mixed", "Edited, uses a preferred translation instead in de-DE, off in fr-FR"],
      ]);
    });

    it("joins different details of the same result, once each", () => {
      const ws = workspace({
        projects: { blog: project("blog", ["de-DE", "fr-FR", "ja-JP"], { name: "Bookshop" }) },
        rules: [
          rule("r", "tone", GLOBAL, "x"),
          rule("r-de", "tone", DEFAULT_DE, "y"),
          rule("r-fr", "tone", DEFAULT_FR, "z"),
          rule("r-ja", "tone", at("blog", "ja-JP", "default"), "w"),
        ],
        markers: [marker("m", at("blog", "ja-JP"), "rules", "tone", "off")],
      });
      const [row] = endsUp(open(ws, BLOG, "tone"), BLOG, ws);
      expect(row?.kind).toBe("edited");
      expect(row?.detail).toBe(
        "Edited in Bookshop · Default · de-DE; Edited in Bookshop · Default · fr-FR; Edited in Bookshop · Default · ja-JP",
      );
    });

    it("counts the details past three instead of listing every language", () => {
      const four = ["de-DE", "fr-FR", "ja-JP", "ko-KR"];
      const ws = workspace({
        projects: { blog: project("blog", four, { name: "Bookshop" }) },
        rules: [rule("r", "tone", GLOBAL, "x"), ...four.map((l) => rule(`r-${l}`, "tone", at("blog", l, "default"), l))],
      });
      const [row] = endsUp(open(ws, BLOG, "tone"), BLOG, ws);
      expect(row?.kind).toBe("edited");
      expect(row?.detail).toBe(
        "Edited in Bookshop · Default · de-DE; Edited in Bookshop · Default · fr-FR; Edited in Bookshop · Default · ja-JP; and 1 more",
      );
    });

    it("tells a project that doesn't use the shared list in one language from one that never does", () => {
      const noShared = project("blog", ["de-DE", "ja-JP"], { name: "Bookshop", useShared: { rules: false, dnt: true, terms: true } });
      const ws = workspace({ projects: { blog: noShared }, rules: [rule("r", "tone", GLOBAL, "x")] });
      expect(kinds(ws, open(ws, GLOBAL, "tone"))).toEqual([["Bookshop", "off", "This project doesn't use the shared list"]]);
      const back = { ...ws, markers: [marker("m", BLOG_DE, "rules", "tone", "on")] };
      expect(kinds(back, open(back, GLOBAL, "tone"))).toEqual([["Bookshop", "mixed", "Uses this, off in ja-JP"]]);
    });

    it("covers several projects with different languages from the shared view", () => {
      const ws = workspace({
        projects: { blog: project("blog", ["de-DE", "ja-JP"], { name: "Bookshop" }), www: stationery },
        rules: [rule("r", "tone", GLOBAL, "x")],
        markers: [
          marker("m-blog", at("blog", "de-DE", "default"), "rules", "tone", "off"),
          marker("m-www", WWW_DE, "rules", "tone", "off"),
        ],
      });
      const result = endsUp(open(ws, GLOBAL, "tone"), GLOBAL, ws);
      expect(result.map((r) => [r.label, r.kind, r.detail])).toEqual([
        ["Bookshop", "mixed", "Uses this, off in de-DE"],
        ["Stationery", "off", "Turned off in Stationery · de-DE"],
      ]);
      expect(endsUpSummary(result)).toBe("2 sources: 1 off, 1 differs by language");
    });

    it("leaves out a source that publishes no language", () => {
      const none = project("blog", [], { name: "Bookshop" });
      const ws = workspace({ projects: { blog: none }, rules: [rule("r", "tone", GLOBAL, "x")] });
      expect(kinds(ws, open(ws, BLOG, "tone"))).toEqual([]);
    });
  });
});

describe("a source's result at scale", () => {
  const SOURCE_COUNT = 50;
  const LOCALE_COUNT = 20;
  const ENTRIES = 2000;
  const locales = ["de-DE", ...Array.from({ length: LOCALE_COUNT - 1 }, (_, i) => `l${i}`)];
  const many = project("blog", locales, {
    name: "Bookshop",
    sources: Array.from({ length: SOURCE_COUNT }, (_, i) => ({ id: `s${i}`, name: `Source ${i}` })),
  });
  const ws = workspace({
    projects: { blog: many },
    rules: Array.from({ length: ENTRIES }, (_, i) => rule(`r${i}`, `rule-${i}`, i % 2 ? GLOBAL : SHARED_DE, `Rule ${i}`)),
    dnt: Array.from({ length: ENTRIES }, (_, i) => dnt(`d${i}`, i % 2 ? GLOBAL : BLOG, `Term ${i}`)),
    terms: Array.from({ length: ENTRIES }, (_, i) => term(`t${i}`, i % 2 ? SHARED_DE : BLOG_DE, `Term ${i}`, `Begriff ${i}`)),
    markers: Array.from({ length: ENTRIES }, (_, i) =>
      marker(`m${i}`, at("blog", "de-DE", `s${i % SOURCE_COUNT}`), "dnt", `Term ${i}`, "off"),
    ),
  });
  const row = find(dntIn(ws, GLOBAL), "Term 1");

  // Counting what reaches `merge.ts` doesn't depend on how fast the machine is.
  const resolved = (view: Scope) => {
    vi.mocked(effectiveDnt).mockClear();
    const result = endsUp(row, view, ws);
    return { result, calls: vi.mocked(effectiveDnt).mock.calls };
  };

  it("resolves only the open entry's own items, once per source and language", () => {
    const { result, calls } = resolved(GLOBAL);
    expect(result).toHaveLength(SOURCE_COUNT);
    expect(calls).toHaveLength(SOURCE_COUNT * LOCALE_COUNT);
    for (const [dntItems, termItems, , , markerItems] of calls) {
      expect(dntItems.map((d) => d.id)).toEqual(["d1"]);
      expect(termItems.map((t) => t.id)).toEqual(["t1"]);
      expect(markerItems.map((m) => m.id)).toEqual(["m1"]);
    }
  });

  it("resolves one language per source when the view is one language", () => {
    const { result, calls } = resolved(SHARED_DE);
    expect(result).toHaveLength(SOURCE_COUNT);
    expect(calls).toHaveLength(SOURCE_COUNT);
  });
});

describe("selectionIn", () => {
  it("keeps the open row only in the view it was opened in", () => {
    const open = { key: "voice", viewKey: "a" };
    expect(selectionIn(open, "a")).toBe("voice");
    expect(selectionIn(open, "b")).toBeNull();
    expect(selectionIn(null, "a")).toBeNull();
  });
});

describe("termNeedsAttention", () => {
  const ws = workspace({
    projects: { blog: bookshop },
    terms: [
      term("t-ok", APP_DE, "account", "Konto"),
      term("t-same", APP_DE, "Basket", "basket"),
      term("t-warned", APP_DE, "checkout", "Kasse", { warning: "Check with the store team" }),
      term("t-parent", SHARED_DE, "reader", "Leser"),
      term("t-off", SHARED_DE, "wishlist", "same", { warning: "old" }),
    ],
    markers: [marker("m-off", APP_DE, "terms", "wishlist", "off")],
  });
  const rows = termsIn(ws, APP_DE);
  const attention = (key: string, waiting = pending()) => termNeedsAttention(find(rows, key) as EntryRow<Term>, APP_DE, waiting);

  it("flags a row that applies and has a wording problem", () => {
    expect(attention("account")).toBe(false);
    expect(attention("Basket")).toBe(true);
    expect(attention("checkout")).toBe(true);
    expect(sameAsSource(find(rows, "Basket").entry as Term)).toBe(true);
  });

  it("flags a row with a review flag even when its wording is fine", () => {
    expect(attention("account", pending(["term:t-ok"]))).toBe(true);
  });

  it("ignores the wording of an off row, but not its review flag", () => {
    expect(find(rows, "wishlist").offBy).toBeDefined();
    expect(attention("wishlist")).toBe(false);
    expect(attention("wishlist", pending(["marker:m-off"]))).toBe(true);
  });

  it("ignores a flag on a version another layer holds", () => {
    expect(attention("reader", pending(["term:t-parent"]))).toBe(false);
  });
});
