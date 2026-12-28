import { describe, expect, it } from "vitest";
import type { Scope } from "../../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, at, project, randomFrom } from "../../tests/fixtures.js";
import {
  type Line,
  type Seen,
  type Ticks,
  clickLine,
  countsText,
  draftsOf,
  followDrafts,
  lineBox,
  lineOrder,
  namesText,
  openGlossary,
  rowOrder,
  startTicks,
  tickFor,
  withTicks,
  without,
} from "./ticks";

const draft = (ref: string): Seen => ({ ref, scope: GLOBAL, version: "v1" });
const inMobile = draft("term:m1");
const elsewhere = draft("term:p-de");
const line = (scope: Scope, ...refs: string[]): Line => ({ scope, by: ["a"], drafts: refs.map((ref) => [ref, "v1"]), conflicts: [] });

describe("followDrafts", () => {
  const refs = (drafts: Seen[]) => drafts.map((d) => d.ref);
  const ticksOf = (...drafts: Seen[]) => new Map(drafts.map((d) => [d.ref, d]));
  const edited = { ...elsewhere, version: "v2" };

  it("keeps every tick while nothing changes", () => {
    const opened = [inMobile, elsewhere];
    const { ticked, lost, changed, added, gone } = followDrafts(opened, opened, ticksOf(inMobile));
    expect([[...ticked], lost, [...changed], [...added], gone]).toEqual([[inMobile.ref], [], [], [], []]);
  });

  it("unticks only the draft that changed, and takes a new tick for what it says now", () => {
    const opened = [inMobile, elsewhere];
    const now = [inMobile, edited];
    const before = followDrafts(now, opened, ticksOf(...opened));
    expect([[...before.ticked], [...before.changed]]).toEqual([[inMobile.ref], [elsewhere.ref]]);
    const after = followDrafts(now, opened, ticksOf(inMobile, edited));
    expect([...after.ticked]).toEqual(refs(now));
    const again = followDrafts([inMobile, { ...edited, version: "v3" }], opened, ticksOf(inMobile, edited));
    expect([[...again.ticked], [...again.changed]]).toEqual([[inMobile.ref], [elsewhere.ref]]);
  });

  it("tells a changed draft that lost its tick from one nobody ticked", () => {
    const opened = [inMobile, elsewhere];
    const now = [{ ...inMobile, version: "v2" }, edited];
    const { lost, changed } = followDrafts(now, opened, ticksOf(elsewhere));
    expect([lost, [...changed].toSorted()]).toEqual([[edited], refs(opened)]);
    expect(followDrafts(now, opened, ticksOf(edited)).lost).toEqual([]);
  });

  it("marks a draft that arrived later as new, and as changed once it was ticked and changed", () => {
    const { ticked, changed, added } = followDrafts([edited], [], ticksOf(elsewhere));
    expect([[...ticked], [...changed], [...added]]).toEqual([[], [elsewhere.ref], [elsewhere.ref]]);
    expect([...followDrafts([edited], [], ticksOf()).changed]).toEqual([]);
  });

  it("calls a ticked draft someone else discarded and saved again changed, not gone; a new one ticked at its own version stays ticked", () => {
    const again = followDrafts([edited, inMobile], [inMobile, elsewhere], ticksOf(elsewhere, inMobile));
    expect([[...again.ticked], [...again.changed], again.gone]).toEqual([[inMobile.ref], [elsewhere.ref], []]);
    const arrived = followDrafts([inMobile, elsewhere], [inMobile], ticksOf(elsewhere));
    expect([[...arrived.ticked], [...arrived.changed], arrived.gone]).toEqual([[elsewhere.ref], [], []]);
  });

  it("names ticked drafts that are gone, and no others", () => {
    const { ticked, changed, gone } = followDrafts([], [inMobile, elsewhere], ticksOf(elsewhere));
    expect([[...ticked], [...changed], gone]).toEqual([[], [], [elsewhere]]);
  });
});

describe("what starts ticked", () => {
  const shop = at("blog", "de-DE", "mobile");
  const lines = [GLOBAL, SHARED_DE, BLOG, BLOG_DE, shop].map((scope, i) => line(scope, `term:${i}`, `rule:${i}`));
  const start = (tab: string, view: Scope) => [...startTicks(lines, openGlossary(tab, view)).keys()];

  it("is the open glossary alone, not the ones it inherits from or passes on to", () => {
    expect(start("terms", BLOG_DE)).toEqual(["term:3", "rule:3"]);
    expect(start("rules", BLOG)).toEqual(["term:2", "rule:2"]);
    expect(start("models", shop)).toEqual(["term:4", "rule:4"]);
    expect(start("terms", at("blog", "ja-JP"))).toEqual([]);
  });

  it("is nothing for a shared list, or on a screen without an open glossary", () => {
    expect([start("terms", GLOBAL), start("dnt", SHARED_DE)]).toEqual([[], []]);
    for (const tab of ["projects", "activity", "inflections"] as const) expect(start(tab, BLOG_DE)).toEqual([]);
  });
});

describe("a line's box", () => {
  const both = line(BLOG, "a", "b");
  const none = new Set<string>();
  const box = (ticks: Ticks, discarded = none) => lineBox(both, new Set(ticks.keys()), discarded);
  const click = (ticks: Ticks, discarded = none) => [...clickLine(ticks, both, box(ticks, discarded)).keys()];
  const [a, b] = draftsOf(both) as [Seen, Seen];
  const other = new Map([["c", { ref: "c", version: "v1", scope: GLOBAL }]]);

  it("ticks everything in the line, also when some of it is ticked, then unticks it, and leaves other lines alone", () => {
    expect(box(other)).toEqual({ ticked: 0, total: 2, state: "none" });
    expect(click(other)).toEqual(["c", "a", "b"]);
    expect(box(withTicks(other, [a])).state).toBe("some");
    expect(click(withTicks(other, [a]))).toEqual(["c", "a", "b"]);
    expect(box(withTicks(other, [a, b]))).toEqual({ ticked: 2, total: 2, state: "all" });
    expect(click(withTicks(other, [a, b]))).toEqual(["c"]);
  });

  it("takes the versions there are now, so a changed draft counts again", () => {
    const now: Line = {
      ...both,
      drafts: [
        ["a", "v2"],
        ["b", "v1"],
      ],
    };
    const { ticked } = followDrafts(draftsOf(now), [a, b], withTicks(new Map(), [a, b]));
    expect(lineBox(now, ticked, none).state).toBe("some");
    expect(clickLine(new Map(), now, lineBox(now, ticked, none)).get("a")?.version).toBe("v2");
  });

  it("is full without the drafts a removal discards, and off when that's all of them", () => {
    const discarded = new Set(["b"]);
    expect(box(withTicks(new Map(), [a]), discarded)).toEqual({ ticked: 1, total: 1, state: "all" });
    expect(click(withTicks(new Map(), [a, b]), discarded)).toEqual([]);
    expect(box(new Map(), new Set(["a", "b"]))).toEqual({ ticked: 0, total: 0, state: "off" });
    expect(click(withTicks(new Map(), [a]), new Set(["a", "b"]))).toEqual(["a"]);
  });
});

describe("a row's tick", () => {
  const now = { ...draft("a"), version: "v2" };

  it("is for the text on screen, so there is none while that's another version", () => {
    expect(tickFor(now, { version: "v2" }, null)).toBe(now);
    expect(tickFor(now, { version: "v2" }, { version: "v2" })).toBe(now);
    expect(tickFor(now, { version: "v1" }, null)).toBeNull();
    expect(tickFor(now, { version: "v2" }, { version: "v1" })).toBeNull();
    expect(tickFor(now, { version: "v1" }, { version: "v2" })).toBeNull();
  });

  it("is only ever sent with a version someone saw, or that a whole line had when it was ticked", () => {
    const sentBy = { row: 0, line: 0 };
    for (let seed = 1; seed <= 2000; seed++) {
      const random = randomFrom(seed * 7919);
      const pick = <T>(items: T[]) => items[random(items.length)];
      let made = 0;
      /** What the server has, what the list on screen says, and which text each row shows. */
      const stored = new Map<string, Seen>();
      const change = () => {
        const ref = `rule:${random(6)}`;
        if (random(4) === 0) stored.delete(ref);
        else stored.set(ref, { ref, version: `v${++made}`, scope: ref < "rule:3" ? BLOG : BLOG_DE });
      };
      for (let i = 0; i < 6; i++) change();
      const load = (): Line[] =>
        [BLOG, BLOG_DE].map((scope) => ({
          ...line(scope),
          drafts: [...stored.values()].filter((d) => d.scope === scope).map((d) => [d.ref, d.version]),
        }));
      let lines = load();
      const opened = lines.flatMap(draftsOf);
      const headlines = new Map<string, { version: string }>();
      const whole = new Map<string, { version: string }>();
      const answers: (() => void)[] = [];
      let ticks = startTicks(lines, BLOG);
      const allowed = new Map<string, "row" | "line">([...ticks.values()].map((d) => [`${d.ref} ${d.version}`, "line"]));

      for (let step = 0; step < 40; step++) {
        const drafts = lines.flatMap(draftsOf);
        const { ticked } = followDrafts(drafts, opened, ticks);
        const row = pick(drafts);
        const roll = random(8);
        if (roll === 0) change();
        else if (roll === 1) lines = load();
        else if (roll === 2 && row) {
          // An answer says what the server had when it was asked, and may arrive after a newer one.
          const text = stored.get(row.ref);
          const into = pick([headlines, whole]);
          if (text) answers.push(() => into?.set(row.ref, { version: text.version }));
        } else if (roll === 3) answers.splice(random(answers.length + 1), 1)[0]?.();
        else if (roll === 4) {
          const clicked = pick(lines);
          if (!clicked) continue;
          const before = ticks;
          ticks = clickLine(ticks, clicked, lineBox(clicked, ticked, new Set()));
          for (const [ref, d] of ticks) if (before.get(ref) !== d) allowed.set(`${ref} ${d.version}`, "line");
        } else if (row && ticked.has(row.ref)) ticks = without(ticks, new Set([row.ref]));
        else if (row) {
          const headline = headlines.get(row.ref);
          const open = whole.get(row.ref) ?? null;
          const tick = headline && tickFor(row, headline, open);
          if (!tick) continue;
          expect([headline.version, open?.version ?? headline.version]).toEqual([tick.version, tick.version]);
          ticks = withTicks(ticks, [tick]);
          allowed.set(`${tick.ref} ${tick.version}`, "row");
        }
        const now = followDrafts(lines.flatMap(draftsOf), opened, ticks);
        for (const { ref, version } of lines.flatMap(draftsOf).filter((d) => now.ticked.has(d.ref))) {
          const by = allowed.get(`${ref} ${version}`);
          expect(by, `seed ${seed}, step ${step}: ${ref} ${version}`).toBeDefined();
          if (by) sentBy[by]++;
        }
      }
    }
    expect(Math.min(sentBy.row, sentBy.line)).toBeGreaterThan(1000);
  });
});

describe("the order of rows and lines", () => {
  it("puts drafts that need attention first, but never moves a row that's already there", () => {
    const five = line(BLOG, "a", "b", "c", "d", "e");
    expect(rowOrder(five, [], new Set(["d", "b"]))).toEqual(["b", "d", "a", "c", "e"]);
    expect(rowOrder(five, ["b", "a"], new Set(["e", "a"]))).toEqual(["b", "a", "e", "c", "d"]);
    expect(rowOrder(five, ["gone", "c"], new Set(["gone"]))).toEqual(["c", "a", "b", "d", "e"]);
  });

  it("puts the open glossary first, then the shared lists, then the projects as the app lists them", () => {
    const sources = [
      { id: "default", name: "Default" },
      { id: "app", name: "App" },
    ];
    const projects = { www: project("www", ["de-DE"]), blog: project("blog", ["de-DE", "ja-JP"], { sources }) };
    const scopes = [
      at("deleted", "de-DE"),
      at("blog", "ja-JP", "app"),
      at("blog", "ja-JP"),
      BLOG_DE,
      BLOG,
      at("blog", "global", "default"),
      at("www", "de-DE"),
      SHARED_DE,
      GLOBAL,
    ];
    const lines = scopes.map((scope) => line(scope));
    const order = (open: Scope | null) => lineOrder(lines, open, projects).map((l) => l.scope);
    const all = [
      GLOBAL,
      SHARED_DE,
      at("www", "de-DE"),
      BLOG,
      BLOG_DE,
      at("blog", "ja-JP"),
      at("blog", "global", "default"),
      at("blog", "ja-JP", "app"),
      at("deleted", "de-DE"),
    ];
    expect(order(null)).toEqual(all);
    expect(order(BLOG_DE)).toEqual([BLOG_DE, ...all.filter((s) => s !== BLOG_DE)]);
  });

  it("gives the same order whatever order the lines come in, also for projects the app doesn't list", () => {
    const lines = [at("zeta", "de-DE"), at("alpha", "de-DE"), at("alpha", "ja-JP"), at("zeta", "global"), GLOBAL].map((scope) =>
      line(scope),
    );
    const order = (some: Line[]) => lineOrder(some, null, {}).map((l) => l.scope);
    expect(order(lines.toReversed())).toEqual(order(lines));
    expect(order(lines)[0]).toEqual(GLOBAL);
  });

  it("names up to three people, or two and how many more", () => {
    expect([[], ["Mina"], ["Mina", "Yusuf"], ["Mina", "Yusuf", "Lee, Ann"], ["Mina", "Yusuf", "Ann", "Bo"]].map(namesText)).toEqual([
      "",
      "Mina",
      "Mina and Yusuf",
      "Mina, Yusuf and Lee, Ann",
      "Mina, Yusuf and 2 more",
    ]);
  });

  it("counts drafts by glossary, and names at most five", () => {
    const label = (s: Scope) => s.locale;
    expect(countsText([GLOBAL, SHARED_DE, GLOBAL], label)).toBe("2 in global, 1 in de-DE");
    const locales = (n: number) => Array.from({ length: n }, (_, i) => at("blog", `l${i}`));
    expect(countsText(locales(5), label)).toBe("1 in l0, 1 in l1, 1 in l2, 1 in l3, 1 in l4");
    expect(countsText(locales(6), label)).toBe("1 in l0, 1 in l1, 1 in l2, 1 in l3, 1 in l4 and more in 1 other glossary");
    expect(countsText(locales(7), label)).toMatch(/ and more in 2 other glossaries$/);
  });
});
