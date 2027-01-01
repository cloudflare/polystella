// Web APIs only: tests/database-size.test.ts runs this on the source with SQLite, and tests/workerd/database-size.test.ts on
// the built package with D1 and R2.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Constellation, ConstellationOptions, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { asSeenNow, previewing, readingEverything, type EverythingAnswer } from "../fixtures.js";
import { conforming } from "./conforming.js";

export interface DatabaseSizeHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";
const DAY_MS = 24 * 3_600_000;
const NO_ROOM = "Constellation has no room left, so this wasn't saved. Discard drafts nobody needs, or ask an admin to make room.";

/** Node's error when a file no longer fits on the disk. */
const DISK_FULL = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

const OUT_OF_ROOM: [name: string, error: Error][] = [
  ["SQLite", new Error("database or disk is full")],
  ["SQLite through D1", new Error("D1_ERROR: database or disk is full: SQLITE_FULL")],
  ["D1's size limit", new Error("D1_ERROR: Exceeded maximum DB size.")],
  [
    "D1's account limit",
    new Error("D1_ERROR: Your account has exceeded D1's maximum account storage limit, please contact Cloudflare to raise your limit"),
  ],
  ["a full disk", DISK_FULL],
];

const OTHER_ERRORS: [name: string, error: Error][] = [
  ["D1's daily limit", new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit.")],
  ["an overloaded D1", new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.")],
  ["too large a row", new Error("D1_ERROR: string or blob too big: SQLITE_TOOBIG")],
  ["a disk error", new Error("disk I/O error")],
  ["a text that only quotes it", new Error('Couldn\'t read "database or disk is full"')],
  ["another file error", Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })],
];

const PROJECT = {
  id: "bookshop",
  name: "Bookshop",
  locales: ["pt-PT"],
  sourceLocale: "en-GB",
  useShared: { rules: true, dnt: true, terms: true },
  sources: [{ id: "default", name: "Default" }],
};
const RULE = { id: "r1", ruleId: "r1", category: "r1", instruction: "Be warm.", send: "always", terms: [], pattern: "" };
const ruleItem = (project: string) => ({ after: { kind: "rule", value: { ...RULE, scope: { project, source: "all", locale: "pt-PT" } } } });

export function defineDatabaseSizeScenario(host: DatabaseSizeHost, where: string): void {
  const create = readingEverything(previewing(conforming(host.createConstellation)));
  describe(`the size of the database ${where}`, () => {
    let db: SqlDatabase;
    let snapshots: SnapshotStore;
    let email: string | null;
    let warnings: string[];
    let records: { status: number; error?: string | undefined }[];

    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      create({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => (email === null ? null : { email }),
        log: (record) => records.push(record),
        ...options,
      });

    async function call(
      on: Constellation,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<{ status: number; body: Record<string, unknown> }> {
      body = await asSeenNow(body, async () => (await call(on, "/api/everything", undefined, headers)).body);
      const init =
        body === undefined
          ? { headers }
          : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
      const response = await on.fetch(new Request(`https://constellation.test${path}`, init));
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    }
    const sizeFor = async (who: string, on: Constellation) => {
      email = who;
      const { status, body } = await call(on, "/api/everything");
      expect(status).toBe(200);
      return (body as unknown as EverythingAnswer).database;
    };
    /** Adds about 1.8 MB, in rows D1 takes. */
    const fill = () => db.batch([1, 2].map(() => ({ sql: "INSERT INTO filler (text) VALUES (?)", params: ["x".repeat(900_000)] })));

    /** A database whose writes fail once `fail` is set. */
    function failing(options: Partial<ConstellationOptions> = {}) {
      const state: { fail: Error | null } = { fail: null };
      const usedBytes = db.usedBytes?.bind(db);
      const wrapped: SqlDatabase = {
        all: (sql, params) => db.all(sql, params),
        // The app sets up its tables with every start, which writes nothing once they are there.
        batch: (statements) => (state.fail ? Promise.reject(state.fail) : db.batch(statements)),
        ...(usedBytes ? { usedBytes } : {}),
      };
      return { state, app: build({ db: wrapped, ...options }) };
    }

    async function serviceAccount(on: Constellation): Promise<Record<string, string>> {
      email = ADMIN;
      await call(on, "/api/drafts", { items: [{ after: { kind: "project", value: PROJECT } }] });
      await call(on, "/api/publish", { refs: ["project:bookshop"] });
      const grants = [{ project: "bookshop", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }];
      const { status, body } = await call(on, "/api/service-accounts", { name: "CI", grants, key: { name: "CI" } });
      expect(status).toBe(200);
      return { authorization: `Bearer ${(body.key as { secret: string }).secret}` };
    }

    beforeEach(async () => {
      ({ db, snapshots } = host.storage());
      email = ADMIN;
      warnings = [];
      records = [];
      vi.spyOn(console, "error").mockImplementation((line: string) => void warnings.push(line));
      await db.batch([{ sql: "CREATE TABLE IF NOT EXISTS filler (text TEXT)" }, { sql: "DELETE FROM filler" }]);
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("counts what is stored, and no longer what was deleted", async () => {
      const app = build();
      const before = (await sizeFor(ADMIN, app))?.usedBytes ?? 0;
      expect(before).toBeGreaterThan(10_000);
      await fill();
      const full = (await sizeFor(ADMIN, app))?.usedBytes ?? 0;
      expect(full - before).toBeGreaterThan(1_800_000);
      expect(full - before).toBeLessThan(1_900_000);
      await db.batch([{ sql: "DELETE FROM filler" }]);
      expect((await sizeFor(ADMIN, app))?.usedBytes).toBeLessThan(before + 20_000);
    });

    it("warns admins from 80% of the maximum on, and stops once there is room again", async () => {
      const app = build({ maxDatabaseBytes: 2_000_000 });
      expect(await sizeFor(ADMIN, app)).toMatchObject({ maxBytes: 2_000_000, almostFull: false });
      expect(warnings).toEqual([]);
      await fill();
      expect(await sizeFor(ADMIN, app)).toMatchObject({ almostFull: true });
      await db.batch([{ sql: "DELETE FROM filler" }]);
      expect(await sizeFor(ADMIN, app)).toMatchObject({ almostFull: false });
    });

    it("starts at exactly 80%", async () => {
      const at = (usedBytes: number) =>
        build({
          maxDatabaseBytes: 1_000_000,
          db: { all: (sql, params) => db.all(sql, params), batch: (s) => db.batch(s), usedBytes: () => usedBytes },
        });
      expect(await sizeFor(ADMIN, at(799_999))).toEqual({ usedBytes: 799_999, maxBytes: 1_000_000, almostFull: false });
      expect(await sizeFor(ADMIN, at(800_000))).toEqual({ usedBytes: 800_000, maxBytes: 1_000_000, almostFull: true });
    });

    it("prints one line a day, whoever calls", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const app = build({ maxDatabaseBytes: 2_000_000 });
      await sizeFor(ADMIN, app);
      await fill();
      // No database is asked for this one.
      await call(app, "/health");
      expect(warnings).toEqual([]);
      email = null;
      expect((await call(app, "/api/everything")).status).toBe(401);
      await sizeFor(EDITOR, app);
      await sizeFor(ADMIN, app);
      expect(warnings).toEqual([expect.stringMatching(/^The database is almost full: \d{7} of 2000000 bytes \(maxDatabaseBytes\)\./)]);
      vi.setSystemTime(Date.now() + DAY_MS);
      await sizeFor(ADMIN, app);
      await sizeFor(ADMIN, app);
      expect(warnings).toHaveLength(2);
    });

    it("shows the size but never warns without a maximum", async () => {
      await fill();
      expect(await sizeFor(ADMIN, build())).toEqual({ usedBytes: expect.any(Number) as number, maxBytes: null, almostFull: false });
      expect(warnings).toEqual([]);
    });

    it("shows nothing and doesn't warn when the size isn't known", async () => {
      const usedBytes: (SqlDatabase["usedBytes"] | undefined)[] = [
        undefined,
        () => undefined,
        () => 0,
        () => Number.NaN,
        () => {
          throw new Error("no size today");
        },
      ];
      for (const read of usedBytes) {
        const custom: SqlDatabase = { all: (sql, params) => db.all(sql, params), batch: (statements) => db.batch(statements) };
        expect(await sizeFor(ADMIN, build({ maxDatabaseBytes: 1_000_000, db: read ? { ...custom, usedBytes: read } : custom }))).toBeNull();
      }
      expect(warnings).toEqual([]);
    });

    it("tells only admins the size, never another person, a service account or a signed-out caller", async () => {
      const app = build({ maxDatabaseBytes: 2_000_000 });
      const key = await serviceAccount(app);
      await fill();
      expect(await sizeFor(ADMIN, app)).toMatchObject({ almostFull: true });
      expect(await sizeFor(EDITOR, app)).toBeNull();

      const others = [
        await call(app, "/api/v1/glossaries/bookshop/default", undefined, key),
        await call(app, "/api/v1/requests", { items: [ruleItem("bookshop")] }, key),
        await call(app, "/ready"),
      ];
      expect(others.map(({ status }) => status)).toEqual([200, 200, 200]);
      email = null;
      others.push(await call(app, "/api/everything"), await call(app, "/api/everything", undefined, key));
      expect(others.map(({ status }) => status).slice(3)).toEqual([401, 401]);
      for (const { body } of others) expect(JSON.stringify(body)).not.toMatch(/usedBytes|maxBytes|almostFull|2000000/);
    });

    it("lets several admins read at once, prints one line, and hides the size from the others", async () => {
      const who = (request: Request) => ({ email: request.headers.get("x-who") ?? "" });
      const app = build({ admins: [ADMIN, "ulrich@example.com"], identity: async (request) => who(request), maxDatabaseBytes: 2_000_000 });
      await fill();
      const answers = await Promise.all(
        [ADMIN, "ulrich@example.com", ADMIN, EDITOR, "ulrich@example.com", EDITOR].map((name) =>
          call(app, "/api/everything", undefined, { "x-who": name }),
        ),
      );
      expect(answers.map(({ body }) => (body as unknown as EverythingAnswer).database?.almostFull ?? null)).toEqual([
        true,
        true,
        true,
        null,
        true,
        null,
      ]);
      expect(warnings).toHaveLength(1);
    });

    it("answers writes with the size for admins and without it for others", async () => {
      const app = build({
        admins: [ADMIN],
        identity: async (request) => ({ email: request.headers.get("x-who") ?? "" }),
        maxDatabaseBytes: 2_000_000,
      });
      const as = (name: string) => ({ "x-who": name });
      const draft = await call(app, "/api/drafts", { items: [ruleItem("shared")] }, as(ADMIN));
      const discarded = await call(app, "/api/drafts/discard", { refs: ["rule:r1"] }, as(EDITOR));
      const granted = await call(app, "/api/people", { email: EDITOR, name: "Roberta", grants: [] }, as(ADMIN));
      expect([draft.status, discarded.status, granted.status]).toEqual([200, 200, 200]);
      expect((granted.body as unknown as EverythingAnswer).database?.maxBytes).toBe(2_000_000);
      expect((discarded.body as unknown as EverythingAnswer).database).toBeNull();
    });

    it.each(OUT_OF_ROOM)("tells people that there is no room left: %s", async (_name, error) => {
      const { state, app } = failing();
      for (const who of [ADMIN, EDITOR]) await sizeFor(who, app);
      state.fail = error;
      for (const who of [ADMIN, EDITOR]) {
        email = who;
        const answer = await call(app, "/api/drafts", { items: [ruleItem("shared")] });
        expect(answer).toEqual({ status: 507, body: { error: NO_ROOM, code: "STORAGE_FULL", requestId: expect.any(String) as string } });
        expect(records.at(-1)).toMatchObject({ status: 507, error: expect.stringContaining(error.message.slice(0, 30)) as string });
      }
      // Reading goes on, and so does the readiness check.
      expect((await call(app, "/api/everything")).status).toBe(200);
      expect((await call(app, "/ready")).status).toBe(200);
    });

    it("never says that something wasn't saved when only reading failed", async () => {
      const usedUpDisk: SqlDatabase = {
        all: (sql, params) => (/FROM drafts/.test(sql) ? Promise.reject(new Error("database or disk is full")) : db.all(sql, params)),
        batch: (statements) => db.batch(statements),
      };
      const answer = await call(build({ db: usedUpDisk }), "/api/everything");
      expect(answer).toMatchObject({ status: 500, body: { error: "Something went wrong" } });
      expect(records.at(-1)?.error).toContain("database or disk is full");
    });

    it.each(OTHER_ERRORS)("keeps the 500 for %s", async (_name, error) => {
      const { state, app } = failing();
      await sizeFor(ADMIN, app);
      state.fail = error;
      const answer = await call(app, "/api/drafts", { items: [ruleItem("shared")] });
      expect(answer).toMatchObject({ status: 500, body: { error: "Something went wrong" } });
      expect(records.at(-1)?.error).toContain(error.message.slice(0, 20));
    });

    it("gives service accounts and signed-out callers the 500 of any other error", async () => {
      const { state, app } = failing();
      const key = await serviceAccount(app);
      state.fail = new Error("D1_ERROR: Exceeded maximum DB size.");
      const generic = { status: 500, body: { error: "Something went wrong", requestId: expect.any(String) as string } };
      expect(await call(app, "/api/v1/requests", { items: [ruleItem("bookshop")] }, key)).toEqual(generic);
      expect(records.at(-1)?.error).toContain("Exceeded maximum DB size");
      // An identity that writes to the same database, before anyone is known.
      const signedOut = build({
        identity: async () => {
          throw state.fail as Error;
        },
      });
      expect(await call(signedOut, "/api/drafts", { items: [ruleItem("shared")] })).toEqual(generic);
    });

    describe("records of use without room", () => {
      const FULL = new Error("D1_ERROR: Exceeded maximum DB size.");
      const BUNDLE = "/api/v1/glossaries/bookshop/default";
      const stateOf = async (on: Constellation) => {
        email = ADMIN;
        return (await call(on, "/api/everything")).body as unknown as EverythingAnswer;
      };
      /** What a download leaves behind. */
      const traces = async (on: Constellation) => {
        const { credentials, sourceDelivery, events } = await stateOf(on);
        return { credentials, sourceDelivery, events };
      };

      it.each([
        ["the latest release", BUNDLE],
        ["a pinned release", "/api/v1/glossaries/bookshop/default/releases/1"],
      ])("serves %s without them, and records again once there is room", async (_name, path) => {
        const { state, app } = failing();
        const key = await serviceAccount(app);
        const before = await traces(app);
        state.fail = FULL;
        const full = await call(app, path, undefined, key);
        expect(full.status).toBe(200);
        expect(records.at(-1)).toMatchObject({ status: 200, error: expect.stringContaining("Exceeded maximum DB size") as string });
        expect(warnings).toEqual([]);
        expect(await traces(app)).toEqual(before);

        state.fail = null;
        expect(await call(app, path, undefined, key)).toEqual(full);
        expect(records.at(-1)?.error).toBeUndefined();
        const after = await traces(app);
        expect(after.credentials).not.toEqual(before.credentials);
        expect(after.sourceDelivery).not.toEqual(before.sourceDelivery);
      });

      it("lets someone new in, tells them when a save finds no room, and lists them once there is", async () => {
        const { state, app } = failing();
        await sizeFor(ADMIN, app);
        const visitor = `visitor-${crypto.randomUUID()}@example.com`;
        const listed = async () => (await stateOf(app)).people.some((p) => p.email === visitor);
        state.fail = FULL;
        expect(await sizeFor(visitor, app)).toBeNull();
        expect(records.at(-1)).toMatchObject({ status: 200, error: expect.stringContaining("Exceeded maximum DB size") as string });
        // Being new gives no rights, and a save still says why it failed.
        expect((await call(app, "/api/people", { email: visitor, name: "V", grants: [] })).status).toBe(403);
        expect((await call(app, "/api/drafts", { items: [ruleItem("shared")] })).status).toBe(507);
        expect(await listed()).toBe(false);
        state.fail = null;
        await sizeFor(visitor, app);
        expect(await listed()).toBe(true);
      });

      it("refuses everyone it refuses with room, with the same answer", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const { state, app } = failing();
        const good = await serviceAccount(app);
        const create = async (permissions: string[], key: object = { name: "CI" }) => {
          const grants = [{ project: "bookshop", source: "*", locale: "*", permissions }];
          const { body } = await call(app, "/api/service-accounts", { name: "Refused", grants, key });
          const { id, key: created } = body as { id: string; key: { id: string; secret: string } };
          return { path: `/api/service-accounts/${id}`, keyId: created.id, grants, headers: { authorization: `Bearer ${created.secret}` } };
        };
        const expired = await create(["glossary:read"], { name: "CI", expiresAt: new Date(Date.now() + DAY_MS).toISOString() });
        const revoked = await create(["glossary:read"]);
        const disabled = await create(["glossary:read"]);
        const unentitled = await create(["glossary:draft"]);
        const settled = [
          await call(app, `${revoked.path}/credentials/${revoked.keyId}/revoke`, {}),
          await call(app, disabled.path, { name: "Refused", grants: disabled.grants, disabled: true }),
        ];
        expect(settled.map(({ status }) => status)).toEqual([200, 200]);
        vi.setSystemTime(Date.now() + 2 * DAY_MS);
        email = null;

        const refusals: [name: string, status: number, path: string, headers: Record<string, string>][] = [
          ["a wrong key", 401, BUNDLE, { authorization: `Bearer cst_${"A".repeat(43)}` }],
          ["no key", 401, BUNDLE, {}],
          ["an expired key", 401, BUNDLE, expired.headers],
          ["a revoked key", 401, BUNDLE, revoked.headers],
          ["a disabled account", 401, BUNDLE, disabled.headers],
          ["missing rights", 404, BUNDLE, unentitled.headers],
          ["a project that doesn't exist", 404, "/api/v1/glossaries/nowhere/default", good],
          ["an unknown person", 401, "/api/everything", {}],
        ];
        for (const [name, status, path, headers] of refusals) {
          state.fail = FULL;
          const full = await call(app, path, undefined, headers);
          state.fail = null;
          const roomy = await call(app, path, undefined, headers);
          expect(full.status, name).toBe(status);
          expect({ ...full.body, requestId: "" }, name).toEqual({ ...roomy.body, requestId: "" });
        }
      });

      it("still fails a download and a first visit on any other error", async () => {
        const { state, app } = failing();
        const key = await serviceAccount(app);
        state.fail = new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        expect((await call(app, BUNDLE, undefined, key)).status).toBe(500);
        email = `visitor-${crypto.randomUUID()}@example.com`;
        expect((await call(app, "/api/everything")).status).toBe(500);
      });
    });

    it("tells a publisher when a release's file finds no room, and publishes nothing", async () => {
      email = ADMIN;
      const app = build({ snapshots: { get: (key) => snapshots.get(key), put: () => Promise.reject(DISK_FULL) } });
      const project = { ...PROJECT, id: "stationery" };
      await call(app, "/api/drafts", { items: [{ after: { kind: "project", value: project } }] });
      expect(await call(app, "/api/publish", { refs: ["project:stationery"] })).toMatchObject({ status: 507, body: { error: NO_ROOM } });
      const state = (await call(app, "/api/everything")).body as unknown as EverythingAnswer;
      expect(state.workspace.projects.stationery).toBeUndefined();
      expect(state.drafts.map((d) => d.ref)).toContain("project:stationery");
    });

    it("publishes nothing when a release's files are saved but the database has no room, and publishes once there is", async () => {
      const files: string[] = [];
      const { state, app } = failing({
        snapshots: { get: (key) => snapshots.get(key), put: (key, value) => (files.push(key), snapshots.put(key, value)) },
      });
      email = ADMIN;
      // D1 keeps what earlier tests published, so this project is new to it.
      const project = { ...PROJECT, id: "paperclips" };
      await call(app, "/api/drafts", { items: [{ after: { kind: "project", value: project } }] });
      state.fail = new Error("D1_ERROR: Exceeded maximum DB size.");
      expect(await call(app, "/api/publish", { refs: ["project:paperclips"] })).toMatchObject({ status: 507, body: { error: NO_ROOM } });
      expect(files.length).toBeGreaterThan(0);
      const stuck = (await call(app, "/api/everything")).body as unknown as EverythingAnswer;
      expect(stuck.workspace.projects.paperclips).toBeUndefined();
      expect(stuck.releases.filter((r) => r.project === "paperclips")).toEqual([]);
      expect(stuck.drafts.map((d) => d.ref)).toContain("project:paperclips");

      state.fail = null;
      expect((await call(app, "/api/publish", { refs: ["project:paperclips"] })).status).toBe(200);
      const done = (await call(app, "/api/everything")).body as unknown as EverythingAnswer;
      expect(done.workspace.projects.paperclips).toBeDefined();
      expect(done.releases.filter((r) => r.project === "paperclips")).toMatchObject([{ number: 1 }]);
      expect(done.drafts.map((d) => d.ref)).not.toContain("project:paperclips");
    });

    it("tells people about a full database on every kind of write", async () => {
      const { state, app } = failing();
      await call(app, "/api/drafts", { items: [{ after: { kind: "project", value: PROJECT } }] });
      await call(app, "/api/publish", { refs: ["project:bookshop"] });
      await call(app, "/api/drafts", { items: [ruleItem("bookshop")] });
      await call(app, "/api/requests", { refs: ["rule:r1"], note: "Please" });
      const requestId = ((await call(app, "/api/everything")).body as unknown as EverythingAnswer).requests[0]?.id;
      state.fail = new Error("database or disk is full");
      const writes: [string, unknown][] = [
        [`/api/requests/${requestId}/approve`, {}],
        [`/api/requests/${requestId}/return`, { comment: "Warmer" }],
        ["/api/people", { email: EDITOR, name: "Roberta", grants: [] }],
        ["/api/service-accounts", { name: "CI", grants: [], key: { name: "CI" } }],
        ["/api/drafts/discard", { refs: ["rule:r1"] }],
      ];
      for (const [path, body] of writes) expect(await call(app, path, body), path).toMatchObject({ status: 507, body: { error: NO_ROOM } });
      const { requests } = (await call(app, "/api/everything")).body as unknown as EverythingAnswer;
      expect(requests.find((r) => r.id === requestId)?.status).toBe("pending");
    });

    it("stops the app on a maximum that isn't a number of bytes", () => {
      for (const bad of [0, -1, 1.5, 500, 999_999, Number.NaN, Number.POSITIVE_INFINITY, "500000000"])
        expect(() => build({ maxDatabaseBytes: bad as number }), String(bad)).toThrow(/maxDatabaseBytes must be a whole number of bytes/);
      expect(() => build({ maxDatabaseBytes: undefined })).not.toThrow();
    });
  });
}
