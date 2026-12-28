import type { ConstellationState } from "@cloudflare/polystella-constellation/server";

import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { at, project, term } from "../../packages/constellation/tests/fixtures.js";

// D1 bills the rows a query reads, counts them again when it sorts, and only it reports them, so this runs in workerd alone.

/** What still costs more with every project. Take a line out once it doesn't, and never add one. */
const STILL_GROWS: Action[] = ["open", "save", "publish"];

const ACTIONS = ["open", "save", "publish"] as const;
type Action = (typeof ACTIONS)[number];
type Cost = { rows: number; bytes: number };

const LOCALES = ["de-DE", "fr-FR"];
const TERMS = 100;
const BLOG = at("p0", "de-DE");
let rowsRead = 0;

/** `env.DB`, adding up the rows every query reads. */
const metered = {
  prepare: (sql: string) => env.DB.prepare(sql),
  async batch(statements: Parameters<typeof env.DB.batch>[0]) {
    const answers = await env.DB.batch(statements);
    for (const { meta } of answers) rowsRead += meta.rows_read;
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
  const before = rowsRead;
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
  const text = await response.text();
  expect(response.status, text.slice(0, 300)).toBe(200);
  return { rows: rowsRead - before, bytes: new TextEncoder().encode(text).length, text };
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

/** Opens the app, then changes one published word and publishes it. */
async function measure(translation: string): Promise<Record<Action, Cost>> {
  const word = term("p0-de-DE-0", BLOG, "Product term 0", translation);
  const open = await call("/api/state");
  const save = await call("/api/drafts", { items: [{ after: { kind: "term", value: word } }] });
  const { drafts } = JSON.parse((await call("/api/state")).text) as ConstellationState;
  const publish = await call("/api/publish", { refs: drafts.map((d) => d.ref) });
  return { open, save, publish };
}

describe("what D1 reads and the app sends", () => {
  let few: Record<Action, Cost>;
  let many: Record<Action, Cost>;

  beforeAll(async () => {
    await call("/api/state");
    await addProjects(0, 2);
    few = await measure("Eins");
    await addProjects(2, 10);
    many = await measure("Zwei");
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
});
