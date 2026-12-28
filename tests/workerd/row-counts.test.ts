import type { ConstellationState } from "@cloudflare/polystella-constellation/server";

import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import type { DraftsPreview } from "../../packages/constellation/src/server/preview.js";
import { GLOBAL, at, project, rule, term } from "../../packages/constellation/tests/fixtures.js";

// D1 bills the rows a query reads, counts them again when it sorts, and only it reports them, so this runs in workerd alone.

/** What still costs more with every project. Take a line out once it doesn't, and never add one. */
const STILL_GROWS: Action[] = ["open"];

const ACTIONS = ["open", "save", "preview", "publish"] as const;
type Action = (typeof ACTIONS)[number];
type Cost = { rows: number; written: number; bytes: number };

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

const app = createConstellation({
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

/** Changes the first word of a project, which has no draft yet, from what `opened` shows. */
function saveWord(opened: { text: string }, translation: string, id = "p0") {
  const { workspace } = JSON.parse(opened.text) as ConstellationState;
  const before = workspace.terms.find((t) => t.id === `${id}-de-DE-0`);
  return call("/api/drafts", {
    items: [{ after: { kind: "term", value: { ...before, translation } }, base: { kind: "term", value: before } }],
  });
}

/** Opens the app, then changes one published word and publishes it. A publish answers with everything, which `open` measures. */
async function measure(id: string, translation: string): Promise<Record<Action, Cost>> {
  const open = await call("/api/state");
  const save = await saveWord(open, translation, id);
  const { drafts } = JSON.parse(save.text) as ConstellationState;
  const preview = await call("/api/preview", { drafts });
  const { fingerprint } = (JSON.parse(preview.text) as DraftsPreview).publish ?? {};
  const publish = await call("/api/publish", { drafts, fingerprint });
  const answer = await call("/api/state");
  return {
    open,
    save,
    preview,
    publish: { rows: publish.rows - answer.rows, written: publish.written, bytes: publish.bytes - answer.bytes },
  };
}

describe("what D1 reads and the app sends", () => {
  let few: Record<Action, Cost>;
  let many: Record<Action, Cost>;

  beforeAll(async () => {
    await call("/api/state");
    await addProjects(0, 2);
    few = await measure("p0", "Eins");
    await addProjects(2, 10);
    // In a project without a release yet, because a publish also reads the releases of the content source it changes.
    many = await measure("p1", "Zwei");
  });

  it.each(ACTIONS)("%s costs the same however many projects there are, unless it's known not to", (action) => {
    const added = 8 * LOCALES.length * TERMS;
    if (STILL_GROWS.includes(action)) {
      expect(many[action].rows - few[action].rows, "take this out of STILL_GROWS").toBeGreaterThan(added / 2);
    } else {
      expect(many[action]).toMatchObject({ rows: few[action].rows });
      expect(Math.abs(many[action].bytes - few[action].bytes)).toBeLessThan(100);
    }
  });

  it("reads under 100 rows, writes 4 and answers under 5 kB for a saved word", () => {
    expect(many.save.rows).toBeLessThan(100);
    expect(many.save.bytes).toBeLessThan(5_000);
    // A new draft's row, its two index rows, and its version, which writes neither index again.
    expect(many.save.written).toBe(4);
  });

  it("writes nothing for a preview", () => {
    expect(many.preview.written).toBe(0);
  });

  it("reads one more row for each draft there is when saving a word, for the size limit, and answers the same", async () => {
    const saveBeside = async (from: number, to: number, translation: string) => {
      const items = Array.from({ length: to - from }, (_, i) => {
        const value = rule(`r${from + i}`, `r${from + i}`, GLOBAL, "Be warm.");
        return { after: { kind: "rule", value }, base: null };
      });
      await call("/api/drafts", { items });
      const saved = await saveWord(await call("/api/state"), translation);
      const { drafts } = JSON.parse(saved.text) as ConstellationState;
      await call("/api/drafts/discard", { drafts });
      return saved;
    };
    const beside100 = await saveBeside(0, 100, "Drei");
    const beside300 = await saveBeside(100, 300, "Vier");
    expect(beside300.rows - beside100.rows).toBeLessThanOrEqual(200);
    expect(beside300.bytes).toBe(beside100.bytes);
  });
});
