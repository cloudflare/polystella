// Web APIs only: tests/request-log.test.ts runs this on the source with SQLite, and tests/workerd/request-log.test.ts on the
// built package with D1 and R2.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Constellation, ConstellationOptions, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";

export interface RequestLogHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ORIGIN = "https://constellation.test";
const ADMIN = "inger@example.com";
const SECRET = "hunter2-very-private";
const EMAIL = "leak@private.example";

const down = (): Promise<never> => Promise.reject(new Error("storage is down"));
const DOWN_DB: SqlDatabase = { all: down, batch: down };
const DOWN_STORE: SnapshotStore = { put: down, get: down };

const PROJECT = {
  id: "bookshop",
  name: "Bookshop",
  locales: ["pt-PT"],
  sourceLocale: "en-GB",
  useShared: { rules: true, dnt: true, terms: true },
  sources: [{ id: "default", name: "Default" }],
};

export function defineRequestLogScenario(host: RequestLogHost, where: string): void {
  describe(`request ids, log records, health and readiness ${where}`, () => {
    let db: SqlDatabase;
    let snapshots: SnapshotStore;
    let app: Constellation;
    let email: string | null = ADMIN;
    let identityError: Error | null = null;
    let lines: string[] = [];
    let key: string;
    let accountId: string;

    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      host.createConstellation({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => {
          if (identityError) throw identityError;
          return email === null ? null : { email };
        },
        ...options,
      });

    /** One call, checked against the single log line it prints. */
    async function call(path: string, init: RequestInit = {}, on: Constellation = app) {
      lines = [];
      const response = await on.fetch(new Request(`${ORIGIN}${path}`, init));
      const bytes = new Uint8Array(await response.arrayBuffer());
      const id = response.headers.get("x-request-id") ?? "";
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
      expect(record).toMatchObject({ requestId: id, status: response.status, durationMs: expect.any(Number) as number });
      const text = new TextDecoder().decode(bytes);
      const body = response.headers.get("content-type")?.startsWith("application/json")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {};
      if (response.status >= 400) expect(body.requestId).toBe(id);
      return { status: response.status, id, body, text, record, headers: response.headers };
    }

    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

    beforeAll(async () => {
      ({ db, snapshots } = host.storage());
      app = build();
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      const send = async (path: string, body: unknown) => {
        const headers = { "content-type": "application/json" };
        const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
        expect(response.status).toBe(200);
        return (await response.json()) as Record<string, unknown>;
      };
      const scope = { project: "shared", source: "all", locale: "global" };
      const state = await send("/api/drafts", {
        items: [
          { after: { kind: "project", value: PROJECT } },
          { after: { kind: "dnt", value: { id: "d1", scope, term: "Bookshop", action: "add" } } },
        ],
      });
      await send("/api/publish", { refs: (state.drafts as { ref: string }[]).map((d) => d.ref), note: "" });
      const grants = [{ project: "bookshop", source: "default", locale: "*", permissions: ["glossary:read"] }];
      const account = await send("/api/service-accounts", { name: "Build", grants, key: { name: "CI" } });
      accountId = String(account.id);
      key = (account.key as { secret: string }).secret;
      spy.mockRestore();
    });

    beforeEach(() => {
      email = ADMIN;
      identityError = null;
      vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    });
    afterEach(() => void vi.restoreAllMocks());

    it("gives a success an id in the header only, and logs its route", async () => {
      const state = await call("/api/state?secret=1");
      expect(state.status).toBe(200);
      expect(state.body).not.toHaveProperty("requestId");
      expect(state.record).toEqual({
        requestId: state.id,
        method: "GET",
        route: "/api/state",
        status: 200,
        durationMs: expect.any(Number) as number,
      });
      expect((await call("/api/state")).id).not.toBe(state.id);
    });

    it("puts the id in a 400, a 401 and a 404, whichever way the error is made", async () => {
      const bad = await post("/api/drafts", {});
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: "Send between 1 and 5000 items", requestId: bad.id });
      expect(bad.record).toMatchObject({ method: "POST", route: "/api/drafts" });

      email = null;
      expect((await call("/api/state")).status).toBe(401);
      email = ADMIN;

      const unknown = await call(`/api/nope/${SECRET}`);
      expect(unknown.status).toBe(404);
      expect(unknown.record.route).toBe("other");

      const bundle = await call("/glossaries/bookshop/missing.json", { headers: { authorization: `Bearer ${key}` } });
      expect(bundle.status).toBe(404);
      expect(bundle.record).toMatchObject({ route: "/glossaries/{project}/{source}.json", serviceAccountId: accountId });
    });

    it("answers an unexpected error with a 500 without details, and logs it under the same id", async () => {
      identityError = new Error(`lookup of ${EMAIL} with cst_${"a".repeat(43)} failed`);
      const failed = await call("/api/state");
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: "Something went wrong", requestId: failed.id });
      expect(failed.record.error).toContain("Error: lookup of … with … failed");

      identityError = new SyntaxError(`Unexpected token in ${SECRET}`);
      expect((await call("/api/state")).record.error).not.toContain(SECRET);
    });

    it("sends a bundle's stored bytes unchanged, and names the service account in the log", async () => {
      const bundle = await call("/glossaries/bookshop/default.json", { headers: { authorization: `Bearer ${key}` } });
      expect(bundle.status).toBe(200);
      const [release] = await db.all("SELECT snapshot FROM releases");
      expect(bundle.text).toBe(await snapshots.get(String(release?.snapshot)));
      expect(bundle.record).toMatchObject({ route: "/glossaries/{project}/{source}.json", serviceAccountId: accountId });
    });

    it("adds the id to downloads and empty answers", async () => {
      const file = await call("/api/export?format=polystella-yaml&project=bookshop&locale=pt-PT");
      expect(file.status).toBe(200);
      expect(file.headers.get("content-disposition")).toContain("attachment");
      expect(file.record.route).toBe("/api/export");
      expect((await call("/health", { method: "HEAD" })).record).toMatchObject({ method: "HEAD", route: "/health" });
    });

    it("ignores a caller's own id, and keeps content out of the log", async () => {
      const secretive = await post(
        `/api/service-accounts/${SECRET}?email=${EMAIL}`,
        { name: SECRET, email: EMAIL, grants: [] },
        { "x-request-id": SECRET, cookie: `session=${SECRET}`, authorization: `Bearer ${SECRET}` },
      );
      expect(secretive.id).not.toBe(SECRET);
      expect(secretive.record.route).toBe("/api/service-accounts/{id}");
      const machine = await post("/api/v1/requests", { note: `${SECRET} ${EMAIL}` }, { authorization: `Bearer ${key}` });
      expect(machine.status).toBe(400);
      for (const line of [JSON.stringify(secretive.record), JSON.stringify(machine.record)]) {
        for (const text of [SECRET, EMAIL, ADMIN, key]) expect(line).not.toContain(text);
      }
      expect((await call("/api/state", { method: "PROPFIND" })).record.method).toBe("OTHER");
    });

    it("passes records to the log option when one is given", async () => {
      const records: unknown[] = [];
      const response = await build({ log: (record) => records.push(record) }).fetch(new Request(`${ORIGIN}/health`));
      expect(records).toMatchObject([{ requestId: response.headers.get("x-request-id"), route: "/health", status: 200 }]);
    });

    it("keeps the answer when the log option throws or rejects, printing only the error's name", async () => {
      const printed = vi.spyOn(console, "error").mockImplementation(() => {});
      const broken = () => {
        throw new TypeError(SECRET);
      };
      for (const log of [broken, async () => broken()]) {
        printed.mockClear();
        const response = await build({ log }).fetch(new Request(`${ORIGIN}/health`));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: "ok" });
        const id = response.headers.get("x-request-id");
        await vi.waitFor(() => expect(printed.mock.calls).toEqual([[`The log failed for request ${id}: TypeError`]]));
      }
    });

    it("says it's alive without touching storage or sign-in", async () => {
      identityError = new Error("no sign-in");
      const all = vi.fn(down);
      const batch = vi.fn(down);
      const get = vi.fn(down);
      const health = await call("/health", {}, build({ db: { all, batch }, snapshots: { put: down, get } }));
      expect(health).toMatchObject({ status: 200, body: { status: "ok" } });
      for (const spy of [all, batch, get]) expect(spy).not.toHaveBeenCalled();
    });

    it("is ready without sign-in or models, as an installation that only serves glossaries", async () => {
      identityError = new Error("no sign-in");
      for (const on of [app, build()]) expect(await call("/ready", {}, on)).toMatchObject({ status: 200, body: { status: "ready" } });
    });

    it("is not ready while the database, the snapshot store or a setting is missing, and only the log says which", async () => {
      const cases: [Partial<ConstellationOptions>, string][] = [
        [{ db: DOWN_DB }, "database: Error: storage is down"],
        [{ snapshots: DOWN_STORE }, "snapshot store: Error: storage is down"],
        [{ admins: [""] }, "settings: Error: admins is empty"],
      ];
      for (const [options, failed] of cases) {
        const on = build(options);
        const answer = await call("/ready", {}, on);
        expect(answer.status).toBe(503);
        expect(answer.body).toEqual({ error: "Not ready", requestId: answer.id });
        expect(answer.record.error).toContain(failed);
      }
    });

    it("is ready again once a database that was down at the first request is back", async () => {
      let broken = true;
      const flaky: SqlDatabase = {
        all: (sql, params) => (broken ? down() : db.all(sql, params)),
        batch: (statements) => (broken ? down() : db.batch(statements)),
      };
      const on = build({ db: flaky });
      expect((await call("/ready", {}, on)).status).toBe(503);
      expect((await call("/api/state", {}, on)).status).toBe(500);
      broken = false;
      expect((await call("/ready", {}, on)).status).toBe(200);
    });
  });
}
