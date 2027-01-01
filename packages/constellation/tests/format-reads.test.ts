import { describe, expect, it } from "vitest";

import {
  type Entity,
  type GlossaryFormat,
  SHARED,
  type Scope,
  type Term,
  type Workspace,
  applyChanges,
  entityRef,
  entityScope,
  polystellaYaml,
  sameScope,
  toEntities,
  toWorkspace,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type SqlDatabase, createConstellation, memorySnapshots, migrate } from "../src/server/index.js";
import { insertPublish, publishEntities, saveDraft } from "../src/server/store.js";
import { at, change, everything, project, randomFrom, term } from "./fixtures.js";
import { ADMIN, world } from "./random-world.js";

const SEEDS = Number(process.env.SEEDS ?? 100);
const EDITOR = "roberta@example.com";

interface Answer {
  status: number;
  text: string;
  error?: string;
  imported?: number;
  conflicts?: Entity[];
}

function appOn(db: SqlDatabase, ...formats: GlossaryFormat[]) {
  const app = createConstellation({
    db,
    snapshots: memorySnapshots(),
    admins: [ADMIN],
    identity: async (request) => ({ email: request.headers.get("x-user") ?? ADMIN }),
    formats,
    models: { available: [{ id: "a" }] },
    log: () => {},
  });
  return async (path: string, body?: unknown, user = ADMIN): Promise<Answer> => {
    const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
    const headers = { "content-type": "application/json", "x-user": user };
    const response = await app.fetch(new Request(`https://constellation.test${path}`, { ...init, headers }));
    const text = await response.text();
    const json = response.headers.get("content-type")?.startsWith("application/json");
    return { ...(json ? (JSON.parse(text) as object) : {}), status: response.status, text };
  };
}

/** A format that keeps each workspace it gets and returns what `entries` makes of it. */
function spy(entries: (workspace: Workspace, target: Scope) => Entity[] = () => []) {
  const seen: Workspace[] = [];
  const format: GlossaryFormat = {
    id: "spy",
    label: "Spy",
    export: ({ workspace }) => {
      seen.push(workspace);
      return { name: "spy.txt", contentType: "text/plain", content: "" };
    },
    import: ({ workspace, target }) => {
      seen.push(workspace);
      return entries(workspace, target);
    },
  };
  return { format, seen };
}

/** The project records and inflection rules of `ws`, and the entries of the shared lists and of `id`. */
function only(ws: Workspace, id: string): Workspace {
  const inIt = (e: Entity): boolean => e.kind === "project" || [SHARED, id].includes(entityScope(e).project);
  return toWorkspace(toEntities(ws).filter(inIt));
}

describe("what a format gets", { timeout: Math.max(60_000, SEEDS * 100) }, () => {
  it("exports from every project's record, the shared lists and the asked project, as published", async () => {
    let entries = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { db, random } = await world(seed);
      const { workspace } = await everything(db);
      const { format, seen } = spy();
      const call = appOn(db, format, polystellaYaml);
      const ids = [SHARED, ...Object.keys(workspace.projects)];
      const id = ids[random(ids.length)] ?? SHARED;
      // Every project here uses German. Without one, only a published German entry left in the shared lists makes them exportable.
      const isLeft = (e: Entity): boolean => sameScope(entityScope(e), at(SHARED, "de-DE"));
      const isThere = Object.keys(workspace.projects).length > 0 || toEntities(workspace).some(isLeft);
      const { status } = await call(`/api/export?format=spy&project=${id}&locale=de-DE`);
      expect(status, `seed ${seed}, ${id}`).toBe(isThere ? 200 : 404);
      if (!isThere) continue;
      // As text, because the order of entries matters.
      expect(JSON.stringify(seen[0]), `seed ${seed}, ${id}`).toBe(JSON.stringify(only(workspace, id)));
      entries += toEntities(only(workspace, id)).length;

      const answer = await call(`/api/export?format=polystella-yaml&project=${id}&locale=de-DE`);
      let file: string;
      try {
        file = polystellaYaml.export?.({ workspace, releases: [], project: id, locale: "de-DE" }).content ?? "";
      } catch (error) {
        file = (error as Error).message;
      }
      expect(answer.status === 200 ? answer.text : answer.error, `seed ${seed}, ${id}`).toBe(file);
    }
    expect(entries).toBeGreaterThan(SEEDS * 5);
  });

  it("exports a language that only another content source uses, unless the format needs the default one", async () => {
    const db = sqlite(":memory:");
    await migrate(db);
    const sources = [
      { id: "default", name: "Default", locales: ["ja-JP"] },
      { id: "mobile", name: "Mobile" },
    ];
    const blog: Entity = { kind: "project", value: project("blog", ["de-DE", "ja-JP"], { sources }) };
    await db.batch([...publishEntities([change(null, blog)], 1), insertPublish(1)]);
    const call = appOn(db, spy().format, polystellaYaml);
    expect((await call("/api/export?format=spy&project=blog&locale=de-DE")).status).toBe(200);
    const yaml = await call("/api/export?format=polystella-yaml&project=blog&locale=de-DE");
    expect(yaml).toMatchObject({ status: 400, code: "NOTHING_TO_EXPORT" });
  });

  it("imports from the same with the drafts applied, also an entry a draft moved in or out", async () => {
    let moved = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { db, random } = await world(seed);
      const all = await everything(db);
      const full = applyChanges(all.workspace, all.drafts);
      const ids = Object.keys(full.projects);
      const id = ids[random(ids.length)];
      if (id === undefined) continue;
      const { format, seen } = spy();
      const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: at(id, "global"), content: "" });
      expect(answer.status, answer.text).toBe(200);
      const [got] = seen;
      if (!got) throw new Error("the format didn't run");
      // Beyond the asked project, only what a draft moved out of its layers or the shared ones.
      const publishedHere = new Set(toEntities(only(all.workspace, id)).map(entityRef));
      const extra = toEntities(got).filter((e) => !toEntities(only(got, id)).some((mine) => entityRef(mine) === entityRef(e)));
      for (const entry of extra) expect(publishedHere, `seed ${seed}`).toContain(entityRef(entry));
      moved += extra.length;
      expect(JSON.stringify(only(got, id)), `seed ${seed}, ${id}`).toBe(JSON.stringify(only(full, id)));
    }
    expect(moved).toBeGreaterThan(0);
  });
});

const BLOG = at("blog", "de-DE");
const DOCS = at("docs", "de-DE");
const cart = (id: string, scope: Scope, translation: string, extra: Partial<Term> = {}): Entity => ({
  kind: "term",
  value: term(id, scope, "Cart", translation, extra),
});

async function shop(...published: Entity[]) {
  const db = sqlite();
  await migrate(db);
  const projects = ["blog", "docs"].map((id): Entity => ({ kind: "project", value: project(id, ["de-DE"]) }));
  await db.batch(
    publishEntities(
      [...projects, ...published].map((e) => change(null, e)),
      1,
    ),
  );
  return db;
}

/** A file with its own layers: one "project:translation" per line, each updating that project's "Cart" or adding one. */
const ownLayers = (content: string) =>
  spy((workspace) =>
    content.split("\n").map((line) => {
      const [id = "", translation = ""] = line.split(":");
      const scope = at(id, "de-DE");
      const match = workspace.terms.find((t) => t.source === "Cart" && sameScope(t.scope, scope));
      return cart(match?.id ?? `new-${id}`, scope, translation);
    }),
  );

const myDraft = (entity: Entity) => saveDraft({ ...change(null, entity), by: ADMIN });

const draftsIn = async (db: SqlDatabase) => (await everything(db)).drafts.map((d) => [d.ref, d.scope.project, d.after] as const);

describe("an import that writes into another project", () => {
  it("runs again with that project's entries, and updates them instead of adding copies", async () => {
    const db = await shop(cart("b", BLOG, "Korb"), cart("d", DOCS, "Korb"));
    const content = "blog:Wagen\ndocs:Karren";
    const { format, seen } = ownLayers(content);
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: BLOG, content });
    expect([answer.status, answer.imported]).toEqual([200, 2]);
    expect(seen.map((ws) => ws.terms.map((t) => t.id))).toEqual([["b"], ["b", "d"]]);
    expect((await draftsIn(db)).map(([ref]) => ref)).toEqual(["term:b", "term:d"]);
  });

  it("counts a project that exists only as a draft", async () => {
    const db = await shop();
    const fresh: Entity = { kind: "project", value: project("fresh", ["de-DE"]) };
    await db.batch([myDraft(fresh), myDraft(cart("f", at("fresh", "de-DE"), "Korb"))]);
    const { format, seen } = ownLayers("fresh:Wagen");
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    expect([answer.status, answer.imported]).toEqual([200, 1]);
    expect(seen.map((ws) => [Object.keys(ws.projects), ws.terms.map((t) => t.id)])).toEqual([
      [["blog", "docs", "fresh"], []],
      [["blog", "docs", "fresh"], ["f"]],
    ]);
    expect((await draftsIn(db)).map(([ref]) => ref)).toEqual(["project:fresh", "term:f"]);
  });

  it.each([BLOG, at("nope", "de-DE")])("says an unknown project is unknown, as a save does (target %o)", async (target) => {
    const db = await shop();
    const { format, seen } = ownLayers("nope:Wagen");
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: target, content: "" });
    expect([answer.status, answer.error]).toEqual([400, "There's no project nope"]);
    expect(seen).toHaveLength(target === BLOG ? 1 : 0);
  });

  it("doesn't move an entry whose id another project's layer has", async () => {
    const db = await shop(cart("d", DOCS, "Korb"));
    const { format, seen } = spy(() => [cart("d", BLOG, "Wagen")]);
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    expect([answer.status, answer.error]).toEqual([400, "An entry can't move to another layer; delete it and add it there"]);
    expect(seen.map((ws) => ws.terms.map((t) => t.id))).toEqual([[], ["d"]]);
    expect(await draftsIn(db)).toEqual([]);
  });

  it("counts a project that exists only as a draft as the target too", async () => {
    const db = await shop();
    const fresh = at("fresh", "de-DE");
    await db.batch([myDraft({ kind: "project", value: project("fresh", ["de-DE"]) }), myDraft(cart("f", fresh, "Korb"))]);
    const { format, seen } = spy((ws) => [cart("f", fresh, `${ws.terms[0]?.translation}+file`)]);
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: fresh, content: "" });
    expect([answer.status, answer.imported]).toEqual([200, 1]);
    expect(seen.map((ws) => ws.terms.map((t) => t.id))).toEqual([["f"]]);
    expect((await draftsIn(db)).map(([ref, , after]) => [ref, after])).toContainEqual(["term:f", cart("f", fresh, "Korb+file")]);
  });

  const MOVE = "An entry can't move to another layer; delete it and add it there";
  const SHARED_DE = at(SHARED, "de-DE");
  it.each([
    ["published in the shared lists", SHARED_DE, "published"],
    ["drafted over a published one in another project", DOCS, "edited"],
    ["drafted over a published one in the shared lists", SHARED_DE, "edited"],
  ] as const)("doesn't move an entry whose id is %s", async (_name, layer, how) => {
    const db = await shop(cart("d", layer, "Korb"));
    if (how === "edited") await db.batch([myDraft(cart("d", layer, "Karren"))]);
    const { format } = spy(() => [cart("d", BLOG, "Wagen")]);
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    expect([answer.status, answer.error]).toEqual([400, MOVE]);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual(how === "edited" ? [cart("d", layer, "Karren")] : []);
  });

  it("runs again when a draft moved the entry with that id into another project, and the file puts it back", async () => {
    const db = await shop(cart("d", BLOG, "Korb"));
    await db.batch([saveDraft({ ...change(cart("d", BLOG, "Korb"), cart("d", DOCS, "Korb")), by: ADMIN })]);
    const { format, seen } = spy(() => [cart("d", BLOG, "Wagen")]);
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    expect(answer.status, answer.text).toBe(200);
    expect(seen.map((ws) => ws.terms.map((t) => t.scope.project))).toEqual([["docs"], ["docs"]]);
  });

  it("shows the format a draft of that id in another project before writing over it", async () => {
    const db = await shop();
    await db.batch([myDraft(cart("d", DOCS, "Korb"))]);
    const { format, seen } = spy((ws) => {
      const [drafted] = ws.terms;
      return [cart("d", BLOG, drafted ? `${drafted.translation}+file` : "file")];
    });
    const answer = await appOn(db, format)("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    expect(answer.status, answer.text).toBe(200);
    expect(seen).toHaveLength(2);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual([cart("d", BLOG, "Korb+file")]);
  });
});

describe("a draft saved between what an import's format sees and what's written", () => {
  /** Adds "+file" to the translation it sees, and runs `meanwhile` before the next query after each of its first `times` runs. */
  async function racing(meanwhile: (db: SqlDatabase, run: number) => Promise<unknown>, times = 1) {
    const db = await shop(cart("b", BLOG, "Korb"));
    let pending = 0;
    const { format, seen } = spy((ws) => {
      const [found] = ws.terms;
      if (seen.length <= times) pending = seen.length;
      return found ? [{ kind: "term", value: { ...found, translation: `${found.translation}+file` } }] : [];
    });
    const call = appOn(
      {
        ...db,
        async all(sql, params) {
          const run = pending;
          pending = 0;
          if (run) await meanwhile(db, run);
          return db.all(sql, params);
        },
      },
      format,
    );
    const load = () => call("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    return { db, load, seen };
  }
  const saved = (translation: string, by: string, extra: Partial<Term> = {}) =>
    saveDraft({ ...change(cart("b", BLOG, "Korb"), cart("b", BLOG, translation, extra)), by });

  it("is seen by the format on another run, also one by the same person", async () => {
    const { db, load, seen } = await racing((raw) => raw.batch([saved("Wagen", ADMIN, { warnOnly: true })]));
    expect((await load()).status).toBe(200);
    expect(seen).toHaveLength(2);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual([cart("b", BLOG, "Wagen+file", { warnOnly: true })]);
  });

  it("makes someone else's one a conflict", async () => {
    const { db, load, seen } = await racing((raw) => raw.batch([saved("Wagen", EDITOR)]));
    const answer = await load();
    expect([answer.status, answer.imported, answer.conflicts]).toEqual([200, 0, [cart("b", BLOG, "Wagen+file")]]);
    expect(seen).toHaveLength(2);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual([cart("b", BLOG, "Wagen")]);
  });

  it("counts when it was discarded", async () => {
    const { db, load, seen } = await racing((raw) => raw.batch([{ sql: "DELETE FROM drafts WHERE ref = 'term:b'" }]));
    await db.batch([saved("Wagen", ADMIN)]);
    expect((await load()).status).toBe(200);
    expect(seen).toHaveLength(2);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual([cart("b", BLOG, "Korb+file")]);
  });

  const published = (translation: string) => [...publishEntities([change(null, cart("b", BLOG, translation))], 1), insertPublish(1)];

  it("is seen by the format on another run when it was a publish, so the file's text lands on what's published now", async () => {
    const { db, load, seen } = await racing((raw) => raw.batch(published("Wagen")));
    expect((await load()).status).toBe(200);
    expect(seen.map((ws) => ws.terms[0]?.translation)).toEqual(["Korb", "Wagen"]);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual([cart("b", BLOG, "Wagen+file")]);
  });

  it("is seen by the format on another run when it published someone's draft of the same entry", async () => {
    const { db, load, seen } = await racing((raw) =>
      raw.batch([...published("Wagen"), { sql: "DELETE FROM drafts WHERE ref = 'term:b'" }]),
    );
    await db.batch([saved("Wagen", EDITOR)]);
    const answer = await load();
    expect([answer.status, answer.imported, answer.conflicts]).toEqual([200, 1, []]);
    expect(seen.map((ws) => ws.terms[0]?.translation)).toEqual(["Wagen", "Wagen"]);
    expect((await draftsIn(db)).map(([, , after]) => after)).toEqual([cart("b", BLOG, "Wagen+file")]);
  });

  it.each([
    ["a draft that deleted it is discarded", change({ kind: "project", value: project("docs", ["de-DE"]) }, null), "docs"],
    ["someone drafts it", change(null, { kind: "project", value: project("fresh", ["de-DE"]) }), "fresh"],
  ])("runs again when the format wrote into a project it didn't have, and %s meanwhile", async (_, projectChange, id) => {
    const theirs = cart("c", at(id, "de-DE"), "Korb");
    const db = await shop();
    const record = saveDraft({ ...projectChange, by: EDITOR });
    const entry = myDraft(theirs);
    let meanwhile: (() => Promise<unknown>) | undefined;
    const file = ownLayers(`${id}:Wagen`);
    const { format, seen } = spy((ws, target) => {
      const entries = file.format.import?.({ workspace: ws, target, content: `${id}:Wagen` }) ?? [];
      if (seen.length === 1)
        meanwhile = () =>
          db.batch(projectChange.after ? [record, entry] : [{ sql: "DELETE FROM drafts WHERE ref = ?", params: [projectChange.ref] }]);
      return entries;
    });
    await db.batch(projectChange.after ? [] : [record, entry]);
    const call = appOn(
      {
        ...db,
        async all(sql, params) {
          const run = meanwhile;
          meanwhile = undefined;
          await run?.();
          return db.all(sql, params);
        },
      },
      format,
    );
    const answer = await call("/api/import?answer=overview", { format: "spy", scope: BLOG, content: "" });
    expect([answer.status, answer.imported], answer.text).toEqual([200, 1]);
    expect((await draftsIn(db)).map(([ref]) => ref).filter((ref) => ref.startsWith("term:"))).toEqual(["term:c"]);
    expect(seen.length).toBeGreaterThan(1);
  });

  it("gives up after three runs, writing nothing", async () => {
    const random = randomFrom(1);
    const { db, load, seen } = await racing((raw) => raw.batch([saved(`Wagen ${random(1e9)}`, ADMIN)]), Infinity);
    const answer = await load();
    expect([answer.status, answer.error]).toEqual([409, "Others keep changing this at the same moment. Try again in a minute."]);
    expect(seen).toHaveLength(3);
    expect((await draftsIn(db)).map(([, , after]) => (after?.kind === "term" ? after.value.translation : ""))).toEqual([
      expect.stringMatching(/^Wagen \d+$/),
    ]);
  });
});

describe("the other routes that read less", () => {
  const HOSTILE = ["constructor", "toString", "hasOwnProperty", "__proto__"];

  it.each(HOSTILE)("says a project called %s that doesn't exist is unknown to a pin and an export", async (name) => {
    const db = await shop();
    const call = appOn(db, polystellaYaml);
    const pin = await call(`/api/projects/${name}/pin?answer=overview`, { source: "default", release: 1 });
    expect([pin.status, pin.error]).toEqual([404, `No project called ${name}`]);

    const exported = await call(`/api/export?format=polystella-yaml&project=${name}&locale=de-DE`);
    expect([exported.status, exported.error]).toEqual([404, `There's no project ${name}`]);
  });

  it.each(HOSTILE)("says a project called %s that doesn't exist is unknown to an import and to model settings", async (name) => {
    const db = await shop();
    const call = appOn(db, spy().format);
    const target = at(name, "de-DE");
    const imported = await call("/api/import?answer=overview", { format: "spy", scope: target, content: "" });
    expect([imported.status, imported.error]).toEqual([400, `There's no project ${name}`]);
    // A named source has its own name looked up in the project, before the missing project is refused.
    for (const scope of [target, at(name, "de-DE", "default")]) {
      const settings = await call("/api/model-settings?answer=overview", { scope, settings: { chain: ["a"] }, revision: 0 });
      expect([settings.status, settings.error]).toEqual([400, `There's no project ${name}`]);
    }
  });

  it("pins and sets model settings for a project it reads on its own", async () => {
    const db = await shop(cart("b", BLOG, "Korb"));
    const call = appOn(db);
    await db.batch([
      {
        sql: "INSERT INTO releases (project, source, number, locales, dropped, note, by, at, snapshot) VALUES ('blog', 'default', 1, '[]', '[]', '', 'x', '', '')",
      },
    ]);
    const pin = await call("/api/projects/blog/pin?answer=overview", { source: "default", release: 1 });
    expect([pin.status, pin.error]).toEqual([200, undefined]);
    const missing = await call("/api/projects/blog/pin?answer=overview", { source: "nope", release: 1 });
    expect([missing.status, missing.error]).toEqual([404, "blog has no source nope"]);
    const settings = await call("/api/model-settings?answer=overview", { scope: BLOG, settings: { chain: ["a"] }, revision: 0 });
    expect([settings.status, settings.error]).toEqual([200, undefined]);
    const badLocale = await call("/api/model-settings?answer=overview", {
      scope: at("blog", "ja-JP"),
      settings: { chain: ["a"] },
      revision: 0,
    });
    expect(badLocale.status).toBe(400);
  });
});
