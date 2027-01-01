// An installation made before the two price tables, with real rows, taken over by this version.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPrice } from "@cloudflare/polystella-core";
import type { Entity } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import {
  type Constellation,
  type ConstellationOptions,
  type SnapshotStore,
  type SqlDatabase,
  createConstellation,
  memorySnapshots,
} from "../src/server/index.js";
import { previewing, readingEverything, type EverythingAnswer } from "./fixtures.js";

const ADMIN = "inger@example.com";
const JSON_BODY = { "content-type": "application/json" };
const ALPHA = { inputPerMillion: 1, outputPerMillion: 2 } satisfies ModelPrice;
const SCOPE = { project: "bookshop", source: "all", locale: "fr-FR" };

let scratch: string;
let refreshes: Promise<unknown>[];
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "constellation-upgrade-"));
  refreshes = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

const waitUntil = (work: Promise<unknown>): void => void refreshes.push(work);
const binding = {
  models: async ({ search }: { search: string }) => [
    {
      name: search,
      properties: [
        {
          property_id: "price",
          value: [
            { unit: "per M input tokens", price: 1, currency: "USD" },
            { unit: "per M output tokens", price: 2, currency: "USD" },
          ],
        },
      ],
    },
  ],
};

function app(db: SqlDatabase, snapshots: SnapshotStore, extra: Partial<ConstellationOptions> = {}): Constellation {
  return readingEverything(previewing(createConstellation))({
    db,
    snapshots,
    admins: [ADMIN],
    identity: async () => ({ email: ADMIN }),
    models: { available: [{ id: "alpha" }, { id: "beta", price: { inputPerMillion: 5, outputPerMillion: 5 } }] },
    translator: (modelId) => ({
      modelId,
      async translate(_system, prompt, _signal, onResponse) {
        onResponse?.({ inputTokens: 100, outputTokens: 10 });
        return [...prompt.matchAll(/^@@([^@\n]+)@@$/gm)].map(([, id]) => `@@${id}@@\nVotre panier est vide.\n`).join("");
      },
    }),
    log: () => {},
    waitUntil,
    ...extra,
  });
}

const call = (on: Constellation, path: string, init?: RequestInit) => on.fetch(new Request(`https://constellation.test${path}`, init));
async function post(on: Constellation, path: string, body: unknown): Promise<unknown> {
  const response = await call(on, path, { method: "POST", headers: JSON_BODY, body: JSON.stringify(body) });
  const answer: unknown = await response.json();
  expect(response.status, JSON.stringify(answer)).toBe(200);
  return answer;
}
const stateOf = async (on: Constellation) => (await (await call(on, "/api/everything")).json()) as EverythingAnswer;
async function translate(on: Constellation, key: string) {
  const response = await call(on, "/api/v1/translate", {
    method: "POST",
    headers: { ...JSON_BODY, authorization: `Bearer ${key}` },
    body: JSON.stringify({ project: "bookshop", content: "Your basket is empty.", targetLocales: ["fr-FR"] }),
  });
  return { status: response.status, answer: (await response.json()) as { usage?: { estimatedCostUsd?: number } } };
}

/** An installation as the last release left it, with real rows in many tables, and its tables as they are now. */
async function oldInstallation(db: SqlDatabase) {
  const snapshots = memorySnapshots();
  const before = app(db, snapshots);
  const entities: Entity[] = [
    {
      kind: "project",
      value: {
        id: "bookshop",
        name: "Bookshop",
        locales: ["fr-FR"],
        sourceLocale: "en-GB",
        useShared: { rules: true, dnt: true, terms: true },
        sources: [{ id: "default", name: "Default" }],
      },
    },
    {
      kind: "term",
      value: { id: "t1", scope: { project: "bookshop", source: "all", locale: "fr-FR" }, source: "Basket", translation: "Panier" },
    },
  ];
  const { drafts } = (await post(before, "/api/drafts", { items: entities.map((after) => ({ after, base: null })) })) as {
    drafts: unknown[];
  };
  await post(before, "/api/publish", { drafts, note: "first" });
  await post(before, "/api/model-settings", { scope: SCOPE, settings: { chain: ["alpha"], maxTokens: 1024 }, revision: 0 });
  const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate", "glossary:read"] }];
  const { key } = (await post(before, "/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })) as { key: { secret: string } };
  expect((await translate(before, key.secret)).status).toBe(200);
  // What the version before the price tables had: nothing that came with or after them.
  await db.batch([
    { sql: "DROP TABLE model_prices" },
    { sql: "DROP TABLE model_price_refreshes" },
    { sql: "DROP INDEX entities_layer" },
    { sql: "DROP INDEX drafts_layer" },
    { sql: "ALTER TABLE entities DROP COLUMN layer" },
    { sql: "ALTER TABLE drafts DROP COLUMN layer" },
    { sql: "ALTER TABLE requests DROP COLUMN summary" },
    { sql: "DROP TRIGGER drafts_version_new" },
    { sql: "DROP TRIGGER drafts_version_changed" },
    { sql: "ALTER TABLE drafts DROP COLUMN version" },
    { sql: "DROP TABLE translation_replays" },
    { sql: "DROP TABLE jobs" },
    { sql: "DROP TABLE job_locales" },
    { sql: "DROP TABLE job_uploads" },
    { sql: "DELETE FROM schema_version WHERE version >= 14" },
  ]);
  return { snapshots, key: key.secret, rows: () => rowsOf(db) };
}

/** Every row of every table the old version had, without `layer`, which the database works out. */
async function rowsOf(db: SqlDatabase): Promise<Record<string, unknown[]>> {
  const tables = await db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_version' AND name NOT LIKE 'model_price%' AND name != 'translation_replays' AND name NOT LIKE 'job%' ORDER BY name",
  );
  const stored = async (name: string) => (await db.all(`SELECT * FROM "${name}" ORDER BY rowid`)).map(({ layer: _layer, ...row }) => row);
  return Object.fromEntries(await Promise.all(tables.map(async ({ name }) => [String(name), await stored(String(name))])));
}
const tables = async (db: SqlDatabase): Promise<string[]> =>
  (await db.all("SELECT name FROM sqlite_master WHERE name LIKE 'model_price%' ORDER BY name")).map((r) => String(r.name));

describe("an installation from before the price tables", () => {
  it("upgrades without modelPrices, keeps every row and its settings, and prices nothing", async () => {
    const db = sqlite();
    const old = await oldInstallation(db);
    const kept = await old.rows();
    expect(kept.model_settings).toHaveLength(1);
    expect(await tables(db)).toEqual([]);

    const now = app(db, old.snapshots);
    const state = await stateOf(now);
    expect(state.modelSettings).toMatchObject([{ scope: SCOPE, settings: { chain: ["alpha"], maxTokens: 1024 } }]);
    expect(state.models?.available.map((m) => m.price)).toEqual([undefined, { inputPerMillion: 5, outputPerMillion: 5 }]);
    expect((await translate(now, old.key)).answer.usage).not.toHaveProperty("estimatedCostUsd");
    expect(await old.rows()).toEqual(kept);
    expect(await tables(db)).toEqual(["model_price_refreshes", "model_prices"]);
    expect(await db.all("SELECT * FROM model_prices")).toEqual([]);
    expect(await db.all("SELECT * FROM model_price_refreshes")).toEqual([]);
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
  });

  it("upgrades with modelPrices, keeps every row and its settings, and prices alpha only after the first answer", async () => {
    const db = sqlite();
    const old = await oldInstallation(db);
    const kept = await old.rows();

    const now = app(db, old.snapshots, { modelPrices: { workersAI: { binding } } });
    expect((await stateOf(now)).models?.available.map((m) => m.price)).toEqual([undefined, { inputPerMillion: 5, outputPerMillion: 5 }]);
    await Promise.all(refreshes.splice(0));
    const state = await stateOf(now);
    expect(state.modelSettings).toMatchObject([{ scope: SCOPE, settings: { chain: ["alpha"], maxTokens: 1024 } }]);
    expect(state.models?.available.map((m) => m.price)).toEqual([ALPHA, { inputPerMillion: 5, outputPerMillion: 5 }]);
    expect(await translate(now, old.key)).toMatchObject({
      status: 200,
      answer: { usage: { estimatedCostUsd: expect.closeTo(0.00012, 10) } },
    });
    expect(await old.rows()).toEqual(kept);
    // Only the model without a price in the code was asked about.
    expect(await db.all("SELECT model, source FROM model_prices")).toEqual([{ model: "alpha", source: "workers-ai" }]);
  });

  it("lets two apps upgrade one database at the same moment", async () => {
    const path = join(scratch, "shared.sqlite");
    const first = sqlite(path);
    const old = await oldInstallation(first);
    const kept = await old.rows();
    // Both read the old version before either writes, as two isolates would.
    let reading = 0;
    let release!: () => void;
    const together = new Promise<void>((done) => (release = done));
    const slow = (db: SqlDatabase): SqlDatabase => ({
      batch: (statements) => db.batch(statements),
      async all(sql, params) {
        const rows = await db.all(sql, params);
        if (sql.includes("MAX(version)") && ++reading <= 2) {
          if (reading === 2) release();
          await together;
        }
        return rows;
      },
    });
    const prices = { workersAI: { binding } };
    const apps = [first, sqlite(path)].map((db) => app(slow(db), old.snapshots, { modelPrices: prices }));

    const states = await Promise.all(apps.map(stateOf));
    expect(reading).toBeGreaterThanOrEqual(2);
    for (const state of states) expect(state.modelSettings).toHaveLength(1);
    await Promise.all(refreshes.splice(0));
    expect(await old.rows()).toEqual(kept);
    expect((await Promise.all(apps.map((one) => translate(one, old.key)))).map((r) => r.status)).toEqual([200, 200]);
    expect(await first.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
    expect(await tables(first)).toEqual(["model_price_refreshes", "model_prices"]);
    // One claim, one saved price, even though both asked.
    expect(await first.all("SELECT model, source FROM model_prices")).toEqual([{ model: "alpha", source: "workers-ai" }]);
    expect(await first.all("SELECT asked FROM model_price_refreshes")).toHaveLength(1);
  });
});
