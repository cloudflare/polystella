import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { d1 } from "../src/cloudflare.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { GLOBAL, asSeenNow, project, rule, term, previewing, readingEverything, type EverythingAnswer } from "./fixtures.js";
import { defineDatabaseSizeScenario } from "./scenarios/database-size.js";
import { translationApp } from "./translate-app.js";

// tests/workerd/database-size.test.ts runs the same scenario on the built package with D1 and R2.
defineDatabaseSizeScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

it.each([
  ["GET", "/api/auth/status", 1],
  ["POST", "/api/auth/sign-in/options", 1],
  ["GET", "/health", 0],
  ["GET", "/api/v1/openapi.json", 0],
])("prints that the database is almost full only for a signed-out request that uses it: %s %s", async (method, path, lines) => {
  const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const app = createConstellation({
    db: { ...sqlite(), usedBytes: () => 1_900_000 },
    snapshots: memorySnapshots(),
    identity: passkeys({ origin: "https://constellation.test" }),
    admins: ["inger@example.com"],
    maxDatabaseBytes: 2_000_000,
  });
  const sent = method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {};
  const response = await app.fetch(new Request(`https://constellation.test${path}`, { method, ...sent }));
  expect(response.status).toBe(200);
  expect(printed.mock.calls).toEqual(Array(lines).fill([expect.stringMatching(/^The database is almost full/)]));
  printed.mockRestore();
});

/** An app on `db`, called as Inger, its admin, or with a key. */
function appOn(db = sqlite()) {
  const app = readingEverything(previewing(createConstellation))({
    db,
    snapshots: memorySnapshots(),
    identity: async () => ({ email: "inger@example.com", name: "Inger" }),
    admins: ["inger@example.com"],
  });
  const call = async (
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    body = await asSeenNow(body, state);
    const init =
      body === undefined
        ? { headers }
        : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const state = async (): Promise<EverythingAnswer> => (await call("/api/state")).body as unknown as EverythingAnswer;
  const save = (...entities: unknown[]) => call("/api/drafts", { items: entities.map((after) => ({ after })) });
  return { db, call, state, save };
}

const terms = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    kind: "term",
    value: term(`${prefix}-${i}`, { ...GLOBAL, locale: "de-DE" }, `${prefix} ${i}`, "x".repeat(400)),
  }));

describe("a database that is really full", () => {
  it("still loads, says why nothing is saved, and takes edits again once drafts are discarded", async () => {
    const { db, call, state, save } = appOn();
    expect((await save(...terms("waiting", 200))).status).toBe(200);
    const [pages] = await db.all("PRAGMA page_count");
    await db.all(`PRAGMA max_page_count = ${Number(pages?.page_count) + 2}`);

    const refused = await save(...terms("more", 100));
    expect(refused).toMatchObject({ status: 507, body: { error: expect.stringContaining("no room left") as string } });
    const { drafts } = await state();
    expect(drafts).toHaveLength(200);

    expect((await call("/api/drafts/discard", { drafts })).status).toBe(200);
    expect((await save(...terms("more", 100))).status).toBe(200);
  });
});

describe("passkey sign-in without room", () => {
  it("answers signed-out callers like any other error", async () => {
    const db = sqlite();
    const app = readingEverything(previewing(createConstellation))({
      db: {
        all: (sql, params) => db.all(sql, params),
        batch: (s) => (full ? Promise.reject(new Error("database or disk is full")) : db.batch(s)),
      },
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: "https://constellation.test" }),
      admins: ["inger@example.com"],
    });
    let full = false;
    const setup = () =>
      app.fetch(
        new Request("https://constellation.test/api/auth/register/options", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "inger@example.com", name: "Inger" }),
        }),
      );
    expect((await setup()).status).toBe(200);
    full = true;
    const answer = await setup();
    expect(answer.status).toBe(500);
    expect(await answer.json()).toMatchObject({ error: "Something went wrong" });
  });
});

describe("d1", () => {
  it("keeps the size from the last answer, and the one before when an answer has none", async () => {
    let meta: { size_after?: number } | undefined;
    const statement = { bind: () => statement, all: async () => ({ results: [], ...(meta ? { meta } : {}) }) };
    const batch = vi.fn(async () => [
      { results: [], meta: { size_after: 1 } },
      { results: [], ...(meta ? { meta } : {}) },
    ]);
    const db = d1({ prepare: () => statement, batch });
    expect(db.usedBytes?.()).toBeUndefined();
    await db.all("SELECT 1");
    expect(db.usedBytes?.()).toBeUndefined();
    meta = { size_after: 4096 };
    await db.all("SELECT 1");
    expect(db.usedBytes?.()).toBe(4096);
    meta = { size_after: 8192 };
    await db.batch([{ sql: "a" }, { sql: "b" }]);
    expect(db.usedBytes?.()).toBe(8192);
    meta = undefined;
    await db.all("SELECT 1");
    await db.batch([]);
    expect(db.usedBytes?.()).toBe(8192);
    expect(batch).toHaveBeenCalledTimes(1);
  });
});

describe("the README's SQL for making room", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const statements = [...readme.matchAll(/^DELETE FROM .+;$/gm)].map(([sql]) => ({ sql }));

  it("deletes kept answers, and leaves the key of a request that still runs", async () => {
    let finish: (reply: string) => void = () => undefined;
    let calls = 0;
    const db = sqlite();
    const { app, request } = await translationApp(
      ["de-DE"],
      () => ({
        modelId: "alpha",
        translate: () => (++calls === 2 ? new Promise<string>((done) => (finish = done)) : Promise.resolve("@@1@@\nHallo\n")),
      }),
      { db },
    );
    const send = async (key: string) => {
      const { headers, ...init } = request({ content: "Hello", targetLocales: ["de-DE"] });
      const response = await app.fetch(
        new Request("https://constellation.test/api/v1/translate", { ...init, headers: { ...headers, "idempotency-key": key } }),
      );
      return { status: response.status, body: (await response.json()) as { code?: string; replayOf?: string } };
    };
    await send("kept");
    expect((await send("kept")).body.replayOf).toBeDefined();
    const running = send("running");
    await vi.waitFor(() => expect(calls).toBe(2));

    const [sql] = statements.filter((s) => s.sql.includes("translation_replays"));
    await db.batch(sql ? [sql] : []);

    expect(await db.all("SELECT answer FROM translation_replays")).toEqual([{ answer: null }]);
    expect((await send("running")).body.code).toBe("REQUEST_IN_PROGRESS");
    expect(calls).toBe(2);
    finish("@@1@@\nHallo\n");
    expect((await running).status).toBe(200);
    expect((await send("running")).body.replayOf).toBeDefined();
    // The cost the README names: a repeat of a deleted answer runs, and pays, again.
    expect((await send("kept")).body.replayOf).toBeUndefined();
    expect(calls).toBe(3);
  });

  it("deletes closed requests and activity from before its date, and nothing the app needs", async () => {
    expect(statements).toHaveLength(3);
    const { db, call, state, save } = appOn();
    await save({ kind: "project", value: project("blog", ["de-DE"]) }, { kind: "rule", value: rule("voice", "voice", GLOBAL, "Be warm.") });
    await call("/api/publish", { refs: ["project:blog", "rule:voice"] });
    const grants = [{ project: "blog", source: "*", locale: "*", permissions: ["glossary:read"] }];
    const { key } = (await call("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })).body as { key: { secret: string } };
    const bundle = () => call("/api/v1/glossaries/blog/default", undefined, { authorization: `Bearer ${key.secret}` });
    const served = await bundle();
    expect(served.status).toBe(200);

    /** Asks to publish a new entry, and returns the request's id. */
    const ask = async (name: string) => {
      await save(...terms(name, 1));
      await call("/api/requests", { refs: [`term:${name}-0`], note: name });
      return (await state()).requests.find((r) => r.note === name)?.id ?? "";
    };
    const [approved, returned, recent, pending] = [await ask("approved"), await ask("returned"), await ask("recent"), await ask("pending")];
    await call(`/api/requests/${approved}/approve`, {});
    await call(`/api/requests/${returned}/return`, { comment: "No" });
    await call(`/api/requests/${recent}/approve`, {});
    // Everything happened long ago, except that `recent` was settled only now.
    await db.batch([
      { sql: "DROP TRIGGER requests_settle_once" },
      { sql: "UPDATE requests SET at = '2020-01-01T00:00:00.000Z'" },
      { sql: "UPDATE requests SET settled_at = '2020-01-02T00:00:00.000Z' WHERE id IN (?, ?)", params: [approved, returned] },
      { sql: "UPDATE requests SET settled_at = '2999-01-02T00:00:00.000Z' WHERE id = ?", params: [recent] },
      { sql: "UPDATE events SET at = '2020-01-01T00:00:00.000Z'" },
    ]);
    await call("/api/people", { email: "roberta@example.com", name: "Roberta", grants: [] });
    await db.batch([{ sql: "UPDATE events SET at = '2999-01-01T00:00:00.000Z' WHERE at <> '2020-01-01T00:00:00.000Z'" }]);
    const before = await state();

    await db.batch(statements);

    const after = await state();
    expect(after.requests.map((r) => r.id).sort()).toEqual([pending, recent].sort());
    expect(after.requests.find((r) => r.id === pending)).toEqual(before.requests.find((r) => r.id === pending));
    expect(after.events.map((e) => e.title)).toEqual(["Inger updated Roberta's publish rights"]);
    const { requests: _requests, events: _events, database: _database, ...rest } = after;
    expect(before).toMatchObject(rest);
    expect(rest.releases.length).toBeGreaterThan(1);
    expect((await bundle()).status).toBe(200);
    expect(await call("/api/v1/glossaries/blog/default/releases/1", undefined, { authorization: `Bearer ${key.secret}` })).toMatchObject({
      status: 200,
      body: served.body,
    });
    // The pending request can still be approved, and publishing goes on from the right release.
    expect((await call(`/api/requests/${pending}/approve`, {})).status).toBe(200);
    expect((await state()).releases.length).toBe(rest.releases.length + 1);
  });
});
