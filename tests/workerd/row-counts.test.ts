import { type Change, type GlossaryFormat, polystellaYaml } from "@cloudflare/polystella-constellation";

import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import type { OpenedRequest } from "../../packages/constellation/src/server/drafts.js";
import type { ConstellationOverview } from "../../packages/constellation/src/server/handler.js";
import type { LayerGlossary } from "../../packages/constellation/src/server/overview.js";
import type { DraftsPreview } from "../../packages/constellation/src/server/preview.js";
import { saveRequest } from "../../packages/constellation/src/server/store.js";
import { GLOBAL, at, everything, project, rule, term, type EverythingAnswer } from "../../packages/constellation/tests/fixtures.js";

// D1 bills the rows a query reads, counts them again when it sorts, and only it reports them, so this runs in workerd alone.

/** These also read each project's own settings, a few rows for each. */
const READS_EVERY_PROJECT: Action[] = ["import", "export", "models"];

const ACTIONS = [
  "glossary",
  "save",
  "list",
  "headlines",
  "full",
  "preview",
  "publish",
  "import",
  "export",
  "keep",
  "pin",
  "models",
] as const;
type Action = (typeof ACTIONS)[number];
type Cost = { rows: number; written: number; bytes: number };
type Measured = Record<Action, Cost> & { glossary: { text: string } };

const LOCALES = ["de-DE", "fr-FR"];
const TERMS = 100;
let rowsRead = 0;
let rowsWritten = 0;

/** `env.DB`, adding up the rows every query reads and writes. */
const metered = {
  prepare: (sql: string) => env.DB.prepare(sql),
  async batch(statements: Parameters<typeof env.DB.batch>[0]) {
    const answers = await env.DB.batch(statements);
    for (const { meta } of answers) {
      rowsRead += meta.rows_read;
      rowsWritten += meta.rows_written;
    }
    return answers;
  },
};
const db: ReturnType<typeof d1> = {
  ...d1(metered as unknown as Parameters<typeof d1>[0]),
  async all(sql, params = []) {
    const { results, meta } = await env.DB.prepare(sql)
      .bind(...params)
      .all();
    rowsRead += meta.rows_read;
    return results as Awaited<ReturnType<typeof db.all>>;
  },
};

/** Rewords one German word of the target's project, as a file about it would. */
const reword: GlossaryFormat = {
  id: "reword",
  label: "Reword",
  import: ({ content, target, workspace }) =>
    workspace.terms
      .filter((t) => t.id === `${target.project}-de-DE-2`)
      .map((t) => ({ kind: "term", value: { ...t, translation: content } })),
};

const app = createConstellation({
  formats: [reword, polystellaYaml],
  models: { available: [{ id: "a", label: "A" }], limits: { maxTokens: 8192 } },
  db,
  snapshots: r2(env.SNAPSHOTS),
  admins: ["inger@example.com"],
  identity: async () => ({ email: "inger@example.com" }),
  log: () => {},
});

async function call(path: string, body?: unknown): Promise<Cost & { text: string }> {
  const before = { read: rowsRead, written: rowsWritten };
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
  const text = await response.text();
  expect(response.status, text.slice(0, 300)).toBe(200);
  return { rows: rowsRead - before.read, written: rowsWritten - before.written, bytes: new TextEncoder().encode(text).length, text };
}

/** What a write costs beyond the overview it answers with. */
async function write(path: string, body: unknown): Promise<Cost> {
  const done = await call(`${path}?answer=overview`, body);
  const answer = await call("/api/overview");
  return { rows: done.rows - answer.rows, written: done.written, bytes: done.bytes - answer.bytes };
}

/** Publishes projects `from` to `to`, each with the same number of preferred translations. */
async function addProjects(from: number, to: number): Promise<void> {
  const [last] = await db.all("SELECT COALESCE(MAX(position), 0) AS position FROM entities");
  const entities = Array.from({ length: to - from }, (_, i) => `p${from + i}`).flatMap((id) => [
    { ref: `project:${id}`, entity: { kind: "project", value: project(id, LOCALES) } },
    ...LOCALES.flatMap((locale) =>
      Array.from({ length: TERMS }, (_, i) => {
        const value = term(`${id}-${locale}-${i}`, at(id, locale), `Product term ${i}`, `Translation ${i} into ${locale}`);
        return { ref: `term:${value.id}`, entity: { kind: "term", value } };
      }),
    ),
  ]);
  await db.batch([
    {
      sql: "INSERT INTO entities (ref, position, entity) SELECT value ->> 'ref', ? + key, value -> 'entity' FROM json_each(?)",
      params: [Number(last?.position) + 1, JSON.stringify(entities)],
    },
  ]);
}

/** Changes the first word of a project, which has no draft yet. */
async function saveWord(translation: string, id = "p0") {
  const { workspace } = await everything(db);
  const before = workspace.terms.find((t) => t.id === `${id}-de-DE-0`);
  return call("/api/drafts", {
    items: [{ after: { kind: "term", value: { ...before, translation } }, base: { kind: "term", value: before } }],
  });
}

/** The layers of one project's German glossary that hold something here. */
const glossaryOf = (id: string): string => `/api/glossary?layer=${id}:all:de-DE&layer=shared:all:global`;

/** Changes one published word and publishes it, then does each thing that writes or reads beside that. */
async function measure(id: string, translation: string): Promise<Measured> {
  const save = await saveWord(translation, id);
  const { drafts } = JSON.parse(save.text) as EverythingAnswer;
  const ref = `term:${id}-de-DE-0`;
  const list = await call("/api/drafts");
  const headlines = await call("/api/drafts/headlines", { refs: [ref] });
  const full = await call(`/api/drafts/${encodeURIComponent(ref)}`);
  // With the new draft in it.
  const glossary = await call(glossaryOf(id));
  const preview = await call("/api/preview", { drafts });
  const { fingerprint } = (JSON.parse(preview.text) as DraftsPreview).publish ?? {};
  const publish = await write("/api/publish", { drafts, fingerprint });
  const imported = await write("/api/import", { format: "reword", scope: at(id, "global"), content: translation });
  await call("/api/drafts/discard?answer=overview", { drafts: (await everything(db)).drafts });
  const exported = await call(`/api/export?format=polystella-yaml&project=${id}&locale=de-DE`);
  const flag = { ref: `term:${id}-de-DE-1`, at: "2026-12-01" };
  await db.batch([{ sql: "INSERT INTO reviews (ref, reason, at) VALUES (?, 'Its parent changed', ?)", params: [flag.ref, flag.at] }]);
  const keep = await write("/api/reviews/keep", { flags: [flag] });
  const pin = await write(`/api/projects/${id}/pin`, { source: "default", release: 1 });
  await write(`/api/projects/${id}/pin`, { source: "default", release: null });
  const models = await write("/api/model-settings", { scope: at(id, "de-DE"), settings: { chain: ["a"] }, revision: 0 });
  return { glossary, save, list, headlines, full, preview, publish, import: imported, export: exported, keep, pin, models };
}

describe("what D1 reads and the app sends", () => {
  let few: Measured;
  let many: Measured;
  let overview: { few: Cost; many: Cost };

  beforeAll(async () => {
    await call("/api/overview");
    await addProjects(0, 2);
    few = await measure("p0", "Eins");
    const before = await call("/api/overview");
    await addProjects(2, 10);
    overview = { few: before, many: await call("/api/overview") };
    // In a project without a release yet, because a publish also reads the releases of the content source it changes.
    many = await measure("p1", "Zwei");
  });

  it.each(ACTIONS)("%s costs about the same however many projects there are, never their entries", (action) => {
    if (READS_EVERY_PROJECT.includes(action)) {
      expect(many[action].rows - few[action].rows).toBeLessThanOrEqual(8 * 8);
      expect(Math.abs(many[action].bytes - few[action].bytes)).toBeLessThan(100);
    } else {
      expect(many[action]).toMatchObject({ rows: few[action].rows });
      // A glossary sends each entry's position, which has more digits in a later project.
      expect(Math.abs(many[action].bytes - few[action].bytes)).toBeLessThan(action === "glossary" ? 2 * TERMS : 100);
    }
  });

  it("reads under 100 rows, writes 4 and answers under 5 kB for a saved word", () => {
    expect(many.save.rows).toBeLessThan(100);
    expect(many.save.bytes).toBeLessThan(5_000);
    // A new draft's row, its two index rows, and its version, which writes neither index again.
    expect(many.save.written).toBe(4);
  });

  it("reads each layer below a request's new entries once to name them, however many there are", async () => {
    const opened = async (id: string, count: number) => {
      const changes = Array.from({ length: count }, (_, i): Change => {
        const value = term(`${id}-${i}`, at("p2", "de-DE", "default"), `Product term ${i}`, "Neu");
        return {
          id: `${id}-${i}`,
          ref: `term:${id}-${i}`,
          scope: value.scope,
          before: null,
          after: { kind: "term", value },
          by: "",
          at: "",
        };
      });
      const waiting = { status: "pending", settledBy: null, settledAt: null, comment: "", preview: "" } as const;
      await db.batch([saveRequest({ ...waiting, id, by: "inger@example.com", at: "2026-12-01", note: "", changes })]);
      const answer = await call(`/api/requests/${id}`);
      await db.batch([{ sql: "DELETE FROM requests WHERE id = ?", params: [id] }]);
      const opened = JSON.parse(answer.text) as OpenedRequest;
      expect(opened.changes.filter((c) => c.kind === "New override")).toHaveLength(Math.min(count, TERMS));
      return answer;
    };
    const one = await opened("one", 1);
    // Three for each entry of the project's German layer, and the few drafts there are.
    expect(one.rows).toBeLessThan(TERMS * 3 + 100);
    expect((await opened("many", 3 * TERMS)).rows).toBe(one.rows);
  });

  it("writes nothing for a preview, an export or for reading drafts", () => {
    for (const action of ["preview", "list", "headlines", "full", "export"] as const) expect(many[action].written, action).toBe(0);
  });

  it("reads at most two rows for each draft in the list, about three for each headline and a few for one draft, however many there are", async () => {
    const rules = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => rule(`d${from + i}`, `d${from + i}`, GLOBAL, "Be warm. ".repeat(100)));
    const add = (from: number, to: number) =>
      call("/api/drafts", { items: rules(from, to).map((value) => ({ after: { kind: "rule", value }, base: null })) });
    const read = async () => ({
      list: await call("/api/drafts"),
      headlines: await call("/api/drafts/headlines", { refs: rules(0, 100).map((r) => `rule:${r.id}`) }),
      full: await call("/api/drafts/rule%3Ad0"),
    });
    await add(0, 100);
    const few = await read();
    await add(100, 500);
    const more = await read();
    const { drafts } = await everything(db);
    await call("/api/drafts/discard?answer=overview", { drafts });
    expect(drafts).toHaveLength(500);
    expect(few.list.rows).toBeLessThanOrEqual(200);
    expect(more.list.rows).toBeLessThanOrEqual(1000);
    // Each says 900 characters, and none of that is in the list.
    expect(more.list.bytes).toBeLessThan(500 * 60);
    expect(few.headlines.rows).toBeLessThan(310);
    expect(few.full.rows).toBeLessThan(10);
    for (const action of ["headlines", "full"] as const)
      expect([more[action].rows, more[action].bytes]).toEqual([few[action].rows, few[action].bytes]);
  });

  it("reads a new translation's lower layers, and nothing else, to say what it overrides", async () => {
    const value = term("own", at("p2", "de-DE", "default"), "Product term 7", "Eigenes");
    await call("/api/drafts", { items: [{ after: { kind: "term", value }, base: null }] });
    const full = await call("/api/drafts/term%3Aown");
    const { drafts } = await everything(db);
    await call("/api/drafts/discard?answer=overview", { drafts });
    expect(JSON.parse(full.text)).toMatchObject({ overrides: at("p2", "de-DE") });
    // The project's 100 translations into German, each looked up in the entries and in the drafts.
    expect(full.rows).toBeGreaterThan(TERMS);
    expect(full.rows).toBeLessThan(TERMS * 4 + 30);
  });

  it("reads a few rows for each project in the overview, and none of their entries", () => {
    // Eight more projects, with 1,600 entries.
    expect(overview.many.rows - overview.few.rows).toBeLessThanOrEqual(40);
    expect(overview.many.bytes).toBeLessThan(5_000);
  });

  it("reads no more rows of the workspace for content sources with languages of their own", async () => {
    const before = await call("/api/workspace");
    const [stored] = await db.all("SELECT entity FROM entities WHERE ref = 'project:p1'");
    const sources = [{ id: "default", name: "Default", locales: ["de-DE"], sourceLocale: "en-US" }];
    const set = (entity: unknown) =>
      db.batch([{ sql: "UPDATE entities SET entity = ? WHERE ref = 'project:p1'", params: [String(entity)] }]);
    const { value } = JSON.parse(String(stored?.entity)) as { value: object };
    await set(JSON.stringify({ kind: "project", value: { ...value, sources } }));
    const after = await call("/api/workspace").finally(() => set(stored?.entity));
    // Fewer than one language of one project has entries.
    expect(before.rows).toBeLessThan(TERMS);
    expect(after.text).toContain('"locales":["de-DE"],"sourceLocale":"en-US"');
    expect(after.rows).toBe(before.rows);
  });

  it("reads about one row for each entry of one glossary", () => {
    const { entries, drafts } = JSON.parse(many.glossary.text) as LayerGlossary;
    expect([entries.length, drafts.length]).toEqual([TERMS, 1]);
    // The rest is for whether the layers exist, their flags, what the reader may publish, and who made the drafts.
    expect(many.glossary.rows).toBeLessThan(TERMS + 35);
  });

  it("reads no other shared entry to tell that a project uses a shared layer's locale", async () => {
    const many = Array.from({ length: 300 }, (_, i) => {
      const value = term(`many-${i}`, at("shared", "de-DE"), `Word ${i}`, "Wort");
      return {
        sql: "INSERT INTO entities (ref, position, entity) VALUES (?, ?, ?)",
        params: [`term:${value.id}`, 9_000_000 + i, JSON.stringify({ kind: "term", value })],
      };
    });
    await db.batch(many);
    const french = await call("/api/glossary?layer=shared:all:fr-FR");
    await db.batch([{ sql: "DELETE FROM entities WHERE ref GLOB 'term:many-*'" }]);
    expect(french.rows).toBeLessThan(60);
  });

  it("reads up to two rows more for each draft anywhere in the overview, for its marks, and a glossary none for other layers'", async () => {
    const before = [await call("/api/overview"), await call(glossaryOf("p0"))] as const;
    const items = Array.from({ length: 100 }, (_, i) => {
      const value = term(`new-${i}`, at("p2", "de-DE"), `New term ${i}`, "Neu");
      return { after: { kind: "term", value }, base: null };
    });
    const saved = await call("/api/drafts", { items });
    const after = [await call("/api/overview"), await call(glossaryOf("p0"))] as const;
    const { layers, drafts } = JSON.parse(after[0].text) as ConstellationOverview;
    expect([layers["p2:all:de-DE"]?.drafts, drafts]).toEqual([100, []]);
    expect(after[0].rows - before[0].rows).toBeLessThanOrEqual(200);
    expect(after[1].rows).toBe(before[1].rows);
    await call("/api/drafts/discard?answer=overview", { drafts: (JSON.parse(saved.text) as EverythingAnswer).drafts });
  });

  it("answers a write with the overview, whatever the projects hold", async () => {
    const saved = JSON.parse((await saveWord("Fünf")).text) as EverythingAnswer;
    const overview = await call("/api/overview");
    const small = await call("/api/drafts/discard?answer=overview", { drafts: saved.drafts });
    expect(small.bytes).toBeLessThan(overview.bytes + 200);
    expect(small.rows).toBeLessThan(overview.rows + 20);
  });

  it("reads one language of every project to say where one of its entries ends up", async () => {
    const query = new URLSearchParams({ entry: "term:p0-de-DE-7", project: "shared", locale: "de-DE" }).toString();
    const everywhere = await call(`/api/glossary/same?${query}`);
    const { entries } = JSON.parse(everywhere.text) as LayerGlossary;
    expect(entries.map(({ entity }) => entity.kind === "term" && entity.value.scope.locale)).toEqual(Array(10).fill("de-DE"));
    // Beside the entries, a few rows for each of the 42 layers.
    expect(everywhere.rows).toBeLessThan(10 * TERMS + 42 * 15);
    const oneProject = await call(`/api/glossary/same?${query.replace("shared", "p1")}`);
    expect(oneProject.rows).toBeLessThan(TERMS + 6 * 25);
  });

  it.each([
    ["one more row for each draft there is", at("p2", "global"), 1],
    ["two for each in the same glossary, for its mark", GLOBAL, 2],
  ])("reads %s when saving a word, for the size limit, and answers about the same", async (_, scope, rows) => {
    const saveBeside = async (from: number, to: number, translation: string) => {
      const items = Array.from({ length: to - from }, (_, i) => {
        const value = rule(`r${from + i}`, `r${from + i}`, scope, "Be warm.");
        return { after: { kind: "rule", value }, base: null };
      });
      await call("/api/drafts", { items });
      const saved = await saveWord(translation);
      const { drafts } = JSON.parse(saved.text) as EverythingAnswer;
      await call("/api/drafts/discard?answer=overview", { drafts });
      return saved;
    };
    const beside100 = await saveBeside(0, 100, "Drei");
    const beside300 = await saveBeside(100, 300, "Vier");
    expect(beside300.rows - beside100.rows).toBeLessThanOrEqual(200 * rows);
    // A mark has a digit or two more for more drafts.
    expect(Math.abs(beside300.bytes - beside100.bytes)).toBeLessThan(10);
    await call("/api/drafts/discard?answer=overview", { drafts: (await everything(db)).drafts });
  });

  it("gives D1 the same view as reading everything, also for an entry an approval left beside a draft in another layer", async () => {
    const entry = (layer: string, translation: string) => ({
      after: { kind: "term", value: term("moved", at(layer, "de-DE"), "Cart", translation) },
      base: null,
    });
    const saved = await call("/api/drafts", { items: [entry("p3", "Korb")] });
    const ask = (JSON.parse(saved.text) as EverythingAnswer).drafts.map(({ ref, version }) => ({ ref, version }));
    const asked = JSON.parse((await call("/api/requests?answer=overview", { drafts: ask, note: "Ask" })).text) as EverythingAnswer;
    const id = asked.requests.find((r) => r.status === "pending")?.id;
    await call("/api/drafts", { items: [entry("p4", "Wagen")] });
    await call(`/api/requests/${id}/approve?answer=overview`, { note: "Approve" });
    await call("/api/drafts", {
      items: ["p5", "p6"].map((layer) => ({
        after: { kind: "rule", value: rule(`tone-${layer}`, "tone", at(layer, "de-DE"), "Be warm.") },
        base: null,
      })),
    });

    const state = await everything(db);
    for (const layer of ["p3:all:de-DE", "p4:all:de-DE"]) {
      const { entries, drafts } = JSON.parse((await call(`/api/glossary?layer=${layer}`)).text) as LayerGlossary;
      expect(
        entries.map((e) => e.entity).filter((e) => e.kind === "term" && e.value.id === "moved"),
        layer,
      ).toEqual(state.workspace.terms.filter((t) => t.id === "moved").map((value) => ({ kind: "term", value })));
      expect(
        drafts.map(({ stored: _stored, ...d }) => d),
        layer,
      ).toEqual(state.drafts.filter((d) => d.ref === "term:moved"));
    }
    const rules = JSON.parse((await call("/api/rules/tone/overrides")).text) as { layers: string[] };
    expect(rules.layers).toEqual(["p5:all:de-DE", "p6:all:de-DE"]);
    await call("/api/drafts/discard?answer=overview", { drafts: state.drafts.map(({ ref, version }) => ({ ref, version })) });
  });
});
