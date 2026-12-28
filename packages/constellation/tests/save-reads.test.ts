import { afterEach, describe, expect, it, vi } from "vitest";

import { type Change, type Entity, entityRef, toWorkspace } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type ConstellationState, type SqlDatabase, createConstellation, memorySnapshots } from "../src/server/index.js";
import { migrate } from "../src/server/sql.js";
import { loadDrafts, loadWorkspace, publishEntity, saveDraft } from "../src/server/store.js";
import { GLOBAL, asSeenNow, at, change, marker, project, rule, term } from "./fixtures.js";

/** The same numbers on every run, so a failure can be run again. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

function appOn(db: SqlDatabase) {
  const app = createConstellation({
    db,
    snapshots: memorySnapshots(),
    admins: ["inger@example.com"],
    identity: async () => ({ email: "inger@example.com" }),
    formats: [{ id: "entities", label: "Entities", import: ({ content }) => JSON.parse(content) as Entity[] }],
    log: () => {},
  });
  return async function call(path: string, body?: unknown): Promise<{ status: number; body: ConstellationState & { error?: string } }> {
    body = await asSeenNow(body, async () => (await call("/api/state")).body);
    const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
    return { status: response.status, body: (await response.json()) as ConstellationState & { error?: string } };
  };
}

describe("a save that reads only what its checks need", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const answers = new Set<string>();

  // An import runs the same checks on everything there is, so it says what a save has to answer.
  it.each([1, 2, 3, 4, 5, 6])("answers and stores the same as one that reads everything, for random edits (%i)", async (seed) => {
    const random = randomFrom(seed);
    const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
    const some = <T>(items: readonly T[]): T[] => items.filter(() => random(3) > 0);
    const [narrow, full] = [appOn(sqlite()), appOn(sqlite())];
    const layers = ["blog", "shop"]
      .flatMap((id) => ["all", "default", "mobile"].flatMap((source) => ["global", "de-DE", "ja-JP"].map((l) => at(id, l, source))))
      .concat(at("shared", "de-DE"));
    const entity = (): Entity => {
      const id = String(random(6));
      const scope = pick(layers);
      if (random(4) === 0) {
        const locales = some(["de-DE", "ja-JP"]);
        const mobile = random(3) > 0 ? [{ id: "mobile", name: "Mobile" }] : [];
        const sources = [{ id: "default", name: "Default" }, ...mobile];
        return { kind: "project", value: project(pick(["blog", "shop"]), locales, { sources }) };
      }
      if (random(2) === 0) {
        const ignoreCase = random(2) === 0 ? { ignoreCase: true } : {};
        return { kind: "marker", value: marker(id, scope, "dnt", pick(["Acme", "acme", "Cart"]), pick(["on", "off"]), ignoreCase) };
      }
      return { kind: "rule", value: rule(id, id, scope, pick(["Be warm.", "Be brief."])) };
    };
    const stored = (state: ConstellationState) => ({
      workspace: state.workspace,
      drafts: state.drafts.map(({ ref, scope, before, after }) => ({ ref, scope, before, after })),
      retired: state.retiredSources,
    });
    // Drafts are kept in order of their time, so both apps need the same one.
    vi.useFakeTimers({ toFake: ["Date"] });
    const mobile = {
      sources: [
        { id: "default", name: "Default" },
        { id: "mobile", name: "Mobile" },
      ],
    };
    const start = ["blog", "shop"].map((id) => ({ after: { kind: "project", value: project(id, ["de-DE", "ja-JP"], mobile) } }));
    for (const call of [narrow, full]) await call("/api/drafts", { items: start });
    for (let step = 0; step < 150; step++) {
      vi.setSystemTime(1_798_000_000_000 + step * 1000);
      const items = Array.from({ length: 1 + random(3) }, () => ({ after: entity() }));
      const saved = await narrow("/api/drafts", { items });
      const content = JSON.stringify(items.map((i) => i.after));
      const imported = await full("/api/import", { format: "entities", scope: GLOBAL, content });
      expect([saved.status, saved.body.error], content).toEqual([imported.status, imported.body.error]);
      answers.add(saved.body.error ?? "saved");

      const { drafts } = (await narrow("/api/state")).body;
      const refs = some(drafts.map((d) => d.ref));
      const next = random(8);
      for (const call of [narrow, full]) {
        if (next === 0) await call("/api/publish", { refs });
        if (next === 1) await call("/api/drafts/discard", { refs });
        // Deletes a published entry, or lets go of a new one.
        if (next === 2 && refs[0]) await call("/api/drafts", { items: [{ ref: refs[0], after: null }] });
      }
      expect(stored((await narrow("/api/state")).body)).toEqual(stored((await full("/api/state")).body));
    }
  });

  it("was refused in those random edits by the marker check and by the project check", () => {
    const refused = [...answers].join("\n");
    expect(refused).toContain("already turns that entry on or off");
    expect(refused).toMatch(/There's no project|has no source|doesn't use/);
  });

  it("sees a marker's draft in its layer, one that deletes it, and a language only a draft adds", async () => {
    const call = appOn(sqlite());
    const save = async (...items: object[]) => (await call("/api/drafts", { items })).status;
    const off = (id: string) => ({ after: { kind: "marker", value: marker(id, at("blog", "de-DE"), "dnt", "Acme", "off") } });
    const blog = (...locales: string[]) => ({ after: { kind: "project", value: project("blog", locales) } });
    expect(await save(off("a"))).toBe(400);
    expect(await save(blog("de-DE"))).toBe(200);
    expect(await save(off("a"))).toBe(200);
    expect(await save(off("b"))).toBe(400);
    await call("/api/publish", { refs: ["project:blog", "marker:a"] });
    expect(await save(off("b"))).toBe(400);
    expect(await save({ ref: "marker:a", after: null })).toBe(200);
    expect(await save(off("b"))).toBe(200);
    expect(await save({ after: { kind: "term", value: term("t", at("blog", "ja-JP"), "Cart", "カート") } })).toBe(400);
    expect(await save(blog("de-DE", "ja-JP"))).toBe(200);
    expect(await save({ after: { kind: "term", value: term("t", at("blog", "ja-JP"), "Cart", "カート") } })).toBe(200);
  });
});

describe("the order of entries and drafts", () => {
  it("is the one SQL gives, with equal times and with entries removed and added again", async () => {
    const random = randomFrom(7);
    const db = sqlite();
    await migrate(db);
    const entity = (n: number): Entity => ({ kind: "rule", value: rule(`r${n}`, `r${n}`, GLOBAL, String(random(1000))) });
    for (let step = 0; step < 300; step++) {
      const edited = entity(random(40));
      const removed = random(3) === 0;
      const draft: Change = { ...change(null, edited), at: `2026-12-28T10:00:00.00${random(4)}Z` };
      await db.batch([
        publishEntity(removed ? change(edited, null) : change(null, edited)),
        random(3) === 0 ? { sql: "DELETE FROM drafts WHERE ref = ?", params: [draft.ref] } : saveDraft(draft),
      ]);
    }
    const sorted = await db.all("SELECT entity FROM entities ORDER BY position");
    expect(sorted.length).toBeGreaterThan(10);
    expect(await loadWorkspace(db)).toEqual(toWorkspace(sorted.map((r) => JSON.parse(String(r.entity)) as Entity)));
    const drafted = await db.all("SELECT ref FROM drafts ORDER BY at, rowid");
    expect(drafted.length).toBeGreaterThan(10);
    expect((await loadDrafts(db)).map((d) => d.ref)).toEqual(drafted.map((r) => r.ref));
    // Neither order is just the one the rows are stored in, so the test can fail.
    expect(drafted).not.toEqual(await db.all("SELECT ref FROM drafts ORDER BY rowid"));
    expect(sorted).not.toEqual(await db.all("SELECT entity FROM entities ORDER BY ref"));
    expect(new Set(sorted.map((r) => entityRef(JSON.parse(String(r.entity)) as Entity))).size).toBe(sorted.length);
  });
});
