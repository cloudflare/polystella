// Web APIs only: tests/request-log.test.ts runs this on the source with SQLite, and tests/workerd/request-log.test.ts on the
// built package with D1 and R2.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Constellation,
  ConstellationOptions,
  SnapshotStore,
  SqlDatabase,
  createConstellation,
  passkeys,
} from "../../src/server/index.js";
import { asSeenNow, type EverythingAnswer } from "../fixtures.js";

export interface RequestLogHost {
  createConstellation: typeof createConstellation;
  passkeys: typeof passkeys;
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

/** Every route's path with one address that fits it; route-table.test.ts checks that the app has no others. */
export const ROUTE_PATHS: [shape: string, path: string][] = [
  ["/health", "/health"],
  ["/ready", "/ready"],
  ["/api/v1/glossaries/{project}/{source}", "/api/v1/glossaries/bookshop/default"],
  ["/api/v1/glossaries/{project}/{source}/releases/{release}", "/api/v1/glossaries/bookshop/default/releases/1"],
  ["/api/v1/openapi.json", "/api/v1/openapi.json"],
  ["/api/v1/translate", "/api/v1/translate"],
  ["/api/v1/requests", "/api/v1/requests"],
  ["/api/v1/requests/{id}/withdraw", "/api/v1/requests/abc/withdraw"],
  ...["status", "register/options", "register/verify", "sign-in/options", "sign-in/verify", "sign-out", "links", "revoke"].map(
    (route): [string, string] => [`/api/auth/${route}`, `/api/auth/${route}`],
  ),
  ...[
    "workspace",
    "overview",
    "glossary",
    "glossary/same",
    "export",
    "import",
    "drafts",
    "drafts/discard",
    "drafts/headlines",
    "preview",
    "publish",
    "requests",
    "people",
    "reviews/keep",
    "model-settings",
    "model-prices",
    "model-prices/refresh",
  ].map((route): [string, string] => [`/api/${route}`, `/api/${route}`]),
  ["/api/drafts/{ref}", "/api/drafts/dnt:d1"],
  ["/api/rules/{rule}/overrides", "/api/rules/tone/overrides"],
  ["/api/requests/{id}", "/api/requests/abc"],
  ["/api/requests/{id}/approve", "/api/requests/abc/approve"],
  ["/api/requests/{id}/return", "/api/requests/abc/return"],
  ["/api/requests/{id}/withdraw", "/api/requests/abc/withdraw"],
  ["/api/projects/{project}/pin", "/api/projects/bookshop/pin"],
  ["/api/service-accounts", "/api/service-accounts"],
  ["/api/service-accounts/{id}", "/api/service-accounts/abc"],
  ["/api/service-accounts/{id}/keys", "/api/service-accounts/abc/keys"],
  ["/api/service-accounts/{id}/identities", "/api/service-accounts/abc/identities"],
  ["/api/service-accounts/{id}/credentials/{credential}/revoke", "/api/service-accounts/abc/credentials/def/revoke"],
];

const RULE = { id: "r1", ruleId: "r1", category: "r1", instruction: "Be warm.", send: "always", terms: [], pattern: "" };
const BOOKSHOP_PT = { project: "bookshop", source: "all", locale: "pt-PT" };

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
      if (init.method === "HEAD") expect(text).toBe("");
      const body =
        text !== "" && response.headers.get("content-type")?.startsWith("application/json")
          ? (JSON.parse(text) as Record<string, unknown>)
          : {};
      if (response.status >= 400 && init.method !== "HEAD") expect(body.requestId).toBe(id);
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
          { after: { kind: "project", value: PROJECT }, base: null },
          { after: { kind: "dnt", value: { id: "d1", scope, term: "Bookshop", action: "add" } }, base: null },
        ],
      });
      const preview = await send("/api/preview", { drafts: state.drafts });
      await send("/api/publish?answer=overview", preview.publish as object);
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
      const state = await call("/api/overview?secret=1");
      expect(state.status).toBe(200);
      expect(state.body).not.toHaveProperty("requestId");
      expect(state.record).toEqual({
        requestId: state.id,
        method: "GET",
        route: "/api/overview",
        status: 200,
        durationMs: expect.any(Number) as number,
      });
      expect((await call("/api/overview")).id).not.toBe(state.id);
    });

    it("puts the id in a 400, a 401 and a 404, whichever way the error is made", async () => {
      const bad = await post("/api/drafts", {});
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: "Send between 1 and 5000 items", requestId: bad.id });
      expect(bad.record).toMatchObject({ method: "POST", route: "/api/drafts" });

      email = null;
      expect((await call("/api/overview")).status).toBe(401);
      email = ADMIN;

      const unknown = await call(`/api/nope/${SECRET}`);
      expect(unknown.status).toBe(404);
      expect(unknown.record.route).toBe("other");

      const bundle = await call("/api/v1/glossaries/bookshop/missing", { headers: { authorization: `Bearer ${key}` } });
      expect(bundle.status).toBe(404);
      expect(bundle.record).toMatchObject({ route: "/api/v1/glossaries/{project}/{source}", serviceAccountId: accountId });
    });

    it("answers an unexpected error with a 500 without details, and logs it under the same id", async () => {
      identityError = new Error(`lookup of ${EMAIL} with cst_${"a".repeat(43)} failed`);
      const failed = await call("/api/overview");
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: "Something went wrong", requestId: failed.id });
      expect(failed.record.error).toContain("Error: lookup of … with … failed");

      identityError = new SyntaxError(`Unexpected token in ${SECRET}`);
      expect((await call("/api/overview")).record.error).not.toContain(SECRET);

      // The stack repeats the message, so a line of it shaped like a frame mustn't come through as one.
      identityError = new Error(`lookup failed\n    at ${EMAIL} cst_${"a".repeat(43)}`);
      const framed = String((await call("/api/overview")).record.error);
      expect(framed).not.toContain(EMAIL);
      expect(framed).not.toContain("a".repeat(43));
      expect(framed).toMatch(/\n\s+at /);

      // Its stack may still quote the message it was made with, so none of it is kept.
      identityError = new Error(`lookup failed\n    at ${EMAIL}`);
      // The stack is built when first read.
      expect(identityError.stack).toContain(EMAIL);
      identityError.message = "replaced";
      expect((await call("/api/overview")).record.error).toBe("Error: replaced");

      const root = new Error(`no address for ${EMAIL}`);
      identityError = new TypeError("fetch failed", { cause: root });
      root.cause = identityError;
      const caused = String((await call("/api/overview")).record.error);
      expect(caused).toContain("\nCaused by: Error: no address for …\n");
      expect(caused.match(/Caused by:/g)).toHaveLength(2);
      expect(caused).not.toContain(EMAIL);

      identityError = Object.assign(new Error(), { message: undefined, stack: 42 });
      const odd = await call("/api/overview");
      expect(odd.status).toBe(500);
      expect(odd.record.error).toBe("Error: undefined");
    });

    it("sends a bundle's stored bytes unchanged, and names the service account in the log", async () => {
      const bundle = await call("/api/v1/glossaries/bookshop/default", { headers: { authorization: `Bearer ${key}` } });
      expect(bundle.status).toBe(200);
      const [release] = await db.all("SELECT snapshot FROM releases");
      expect(bundle.text).toBe(await snapshots.get(String(release?.snapshot)));
      expect(bundle.record).toMatchObject({ route: "/api/v1/glossaries/{project}/{source}", serviceAccountId: accountId });
    });

    it("sends an export and stored glossary text as they are, without writing them again", async () => {
      // Bytes that reading and writing again would change: a byte order mark, a space, a number as 1.0.
      const content = '\uFEFF{"a": 1.0}\r\n';
      const exact = { id: "exact", label: "Exact", export: () => ({ content, name: "a.json", contentType: "application/json" }) };
      const on = build({ formats: [exact as never] });
      const file = await on.fetch(new Request(`${ORIGIN}/api/export?format=exact&project=bookshop&locale=pt-PT`));
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(new TextEncoder().encode(content));

      const change = (entity: string) => db.batch([{ sql: `UPDATE entities SET entity = ${entity} WHERE ref = 'dnt:d1'`, params: [] }]);
      await change("entity || ' '");
      try {
        const [stored] = await db.all("SELECT entity FROM entities WHERE ref = 'dnt:d1'");
        for (const path of ["/api/glossary/same?entry=dnt:d1&project=shared&locale=global", "/api/glossary?layer=shared:all:global"]) {
          expect((await call(path)).text, path).toContain(String(stored?.entity));
        }
      } finally {
        await change("rtrim(entity)");
      }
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
      expect((await call("/api/overview", { method: "PROPFIND" })).record.method).toBe("OTHER");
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

    it("logs every route under its shape, and anything else as other", async () => {
      const withPasskeys = build({ identity: host.passkeys({ origin: ORIGIN }) });
      for (const [shape, path] of ROUTE_PATHS) {
        for (const method of ["GET", "POST"]) {
          const body = method === "GET" ? null : "{}";
          const on = path.startsWith("/api/auth/") ? withPasskeys : app;
          const answer = await call(path, { method, headers: { "content-type": "application/json" }, body }, on);
          expect(answer.record, `${method} ${path}`).toMatchObject({ route: shape });
          expect(answer.status, `${method} ${path}`).toBeLessThan(500);
        }
      }
      for (const path of ["/api", "/api/overview/x", "/api/service-accounts/a/b", "/api/service-accounts/a/keys/x", "/glossaries/a/b"]) {
        expect((await call(path)).record.route, path).toBe("other");
      }
    });

    it("keeps discard and headlines apart from a draft's address, in what runs and what is logged", async () => {
      for (const [path, error] of [
        ["/api/drafts/discard", "This page is from before an update. Reload it, then try again."],
        ["/api/drafts/headlines", "Send between 1 and 100 refs"],
      ] as const) {
        const posted = await post(path, { drafts: [] });
        expect([posted.status, posted.body.error, posted.record.route], path).toEqual([400, error, path]);
        const read = await call(path);
        expect([read.status, read.headers.get("allow"), read.record.route], path).toEqual([405, "POST", path]);
      }
      const draft = await call("/api/drafts/dnt:d1");
      expect([draft.status, draft.body.error, draft.record.route]).toEqual([404, "This draft is no longer there.", "/api/drafts/{ref}"]);
    });

    it("stops reading a body of unknown length once it is over 16 MB", async () => {
      let sent = 0;
      const endless = new ReadableStream<Uint8Array>({
        pull: (stream) => {
          sent += 1;
          stream.enqueue(new Uint8Array(1024 * 1024).fill(32));
        },
      });
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: endless, duplex: "half" };
      const big = await call("/api/drafts", init);
      expect(big).toMatchObject({
        status: 413,
        body: { error: "The request has more than 16777216 bytes. Send less at a time", requestId: big.id },
      });
      expect(sent).toBeLessThan(20);
    });

    it("logs an error before it waits for anything else, since a Worker can end there", async () => {
      const order: string[] = [];
      const reading = vi.spyOn(Response.prototype, "json").mockImplementation(async function (this: Response) {
        order.push("wait");
        return JSON.parse(await this.text()) as unknown;
      });
      try {
        await build({ log: () => order.push("log") }).fetch(new Request(`${ORIGIN}/api/nope`));
      } finally {
        reading.mockRestore();
      }
      expect(order).toEqual(["log", "wait"]);
    });

    it("puts the id in a 409, a 410, a 413, a 415 and a 429, and logs their routes", async () => {
      const identity = { name: "Deploy", subject: `${"a".repeat(32)}.access` };
      expect((await post(`/api/service-accounts/${accountId}/identities?answer=overview`, identity)).status).toBe(200);
      const taken = await post(`/api/service-accounts/${accountId}/identities?answer=overview`, identity);
      expect(taken.status).toBe(409);
      expect(taken.record.route).toBe("/api/service-accounts/{id}/identities");

      const text = await call("/api/drafts", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
      expect(text).toMatchObject({ status: 415, body: { error: "Send JSON", requestId: text.id } });

      const many = { id: "many", label: "Many", import: () => Array.from({ length: 5001 }, () => ({})) };
      const importing = { method: "POST", headers: { "content-type": "application/json" } };
      const big = await call(
        "/api/import?answer=overview",
        { ...importing, body: JSON.stringify({ format: "many", scope: BOOKSHOP_PT, content: "" }) },
        build({ formats: [many as never] }),
      );
      expect(big.status, JSON.stringify(big.body)).toBe(413);
      expect(big.record.route).toBe("/api/import");

      const cafe = { ...PROJECT, id: "cafe", sources: [PROJECT.sources[0], { id: "old", name: "Old" }] };
      const publish = async (value: object) => {
        const read = async () => (await call("/api/overview")).body as unknown as EverythingAnswer;
        await post("/api/drafts", (await asSeenNow({ items: [{ after: { kind: "project", value } }] }, read)) as object);
        const state = await read();
        const preview = await post("/api/preview", { drafts: state.drafts });
        expect((await post("/api/publish?answer=overview", preview.body.publish)).status).toBe(200);
      };
      await publish(cafe);
      const grants = [{ project: "cafe", source: "old", locale: "*", permissions: ["glossary:read"] }];
      const reader = await post("/api/service-accounts", { name: "Old", grants, key: { name: "CI" } });
      await publish({ ...cafe, sources: [cafe.sources[0]] });
      const authorization = `Bearer ${(reader.body.key as { secret: string }).secret}`;
      const gone = await call("/api/v1/glossaries/cafe/old", { headers: { authorization } });
      expect(gone).toMatchObject({ status: 410, body: { error: "cafe/old was deleted" } });
      expect(gone.record.serviceAccountId).toEqual(expect.any(String));
    });

    it("logs the machine endpoints under their shapes with the account, and without it when the key is wrong", async () => {
      const grants = [{ project: "bookshop", source: "*", locale: "pt-PT", permissions: ["glossary:draft"] }];
      const bot = await post("/api/service-accounts", { name: "Bot", grants, key: { name: "CI" } });
      const authorization = `Bearer ${(bot.body.key as { secret: string }).secret}`;
      const submit = (id: string) =>
        post(
          "/api/v1/requests",
          { items: [{ after: { kind: "rule", value: { ...RULE, id, ruleId: id, scope: BOOKSHOP_PT } } }] },
          { authorization },
        );

      const first = await submit("m0");
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.record).toMatchObject({ route: "/api/v1/requests", serviceAccountId: String(bot.body.id) });
      const withdrawn = await post(`/api/v1/requests/${String(first.body.id)}/withdraw`, {}, { authorization });
      expect(withdrawn.record).toMatchObject({
        status: 200,
        route: "/api/v1/requests/{id}/withdraw",
        serviceAccountId: String(bot.body.id),
      });

      const wrong = await post("/api/v1/requests", { items: [] }, { authorization: `Bearer cst_${"b".repeat(43)}` });
      expect(wrong.status).toBe(401);
      expect(wrong.record).not.toHaveProperty("serviceAccountId");

      // 20 requests that are pending or less than an hour old: the withdrawn one still counts.
      for (let i = 1; i < 20; i++) expect((await submit(`m${i}`)).status).toBe(200);
      const over = await submit("m20");
      expect(over).toMatchObject({ status: 429, body: { requestId: over.id } });
      expect(over.record.serviceAccountId).toBe(String(bot.body.id));
    });

    it("answers sign-in routes with an id, keeps Set-Cookie, and logs no cookie", async () => {
      const on = build({ identity: host.passkeys({ origin: ORIGIN }) });
      expect((await call("/api/auth/status", {}, on)).body).toEqual({ setup: true });
      const headers = { "content-type": "application/json" };
      const start = (address: string) => ({ method: "POST", headers, body: JSON.stringify({ email: address }) });
      const stranger = await call("/api/auth/register/options", start(EMAIL), on);
      expect(stranger).toMatchObject({ status: 403, body: { requestId: stranger.id } });
      const options = await call("/api/auth/register/options", start(ADMIN), on);
      expect(options).toMatchObject({ status: 200, record: { route: "/api/auth/register/options" } });
      expect(options.body).not.toHaveProperty("requestId");

      const cookie = `__Host-constellation-session=${SECRET}`;
      const out = await call("/api/auth/sign-out", { method: "POST", headers: { ...headers, cookie }, body: "{}" }, on);
      expect(out.status).toBe(200);
      expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
      for (const line of [JSON.stringify(out.record), JSON.stringify(stranger.record), JSON.stringify(options.record)]) {
        for (const text of [SECRET, EMAIL, ADMIN]) expect(line).not.toContain(text);
      }
    });

    it("keeps content out of the log when the database, the snapshot store, sign-in or a format throws", async () => {
      const leaky = new Error(`failed for ${EMAIL} with cst_${"c".repeat(43)}`);
      const rejecting = () => Promise.reject(leaky);
      const brokenDb: SqlDatabase = { all: rejecting, batch: rejecting };
      const bundle = { headers: { authorization: `Bearer ${key}` } };
      const content = {
        get content(): string {
          throw new SyntaxError(`Unexpected token ${SECRET}`);
        },
        name: "a.txt",
        contentType: "text/plain",
      };
      const leakyFormat = { id: "leaky", label: "Leaky", export: () => content };
      const cases: [string, RequestInit, Partial<ConstellationOptions>][] = [
        ["/api/overview", {}, { db: brokenDb }],
        ["/api/v1/glossaries/bookshop/default", bundle, { snapshots: { put: rejecting, get: rejecting } }],
        ["/api/auth/status", {}, { identity: host.passkeys({ origin: ORIGIN }), db: brokenDb }],
        ["/api/export?format=leaky&project=bookshop&locale=pt-PT", {}, { formats: [leakyFormat as never] }],
      ];
      for (const [path, init, options] of cases) {
        const failed = await call(path, init, build(options));
        expect(failed, path).toMatchObject({ status: 500, body: { error: "Something went wrong", requestId: failed.id } });
        const everything = failed.text + JSON.stringify(failed.record);
        for (const text of [EMAIL, "c".repeat(43), SECRET]) expect(everything, path).not.toContain(text);
        expect(failed.record.error, path).toEqual(expect.any(String));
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

    it("asks the translator for every model, calling no provider, and is not ready while it refuses one", async () => {
      const models = { available: [{ id: "alpha" }, { id: "beta" }] };
      const made: string[] = [];
      const translate = vi.fn(down);
      const working = build({ models, translator: (modelId) => (made.push(modelId), { modelId, translate }) });
      expect((await call("/ready", {}, working)).status).toBe(200);
      expect(made).toEqual(["alpha", "beta"]);
      expect(translate).not.toHaveBeenCalled();

      class BadKeyError extends Error {}
      // Too short for any masking to catch.
      const key = "abc123";
      const refusing = build({
        models,
        translator: (modelId) => {
          if (modelId === "beta") throw new BadKeyError(`key ${key} was refused`, { cause: new Error(key) });
          return { modelId, translate };
        },
      });
      const answer = await call("/ready", {}, refusing);
      expect(answer.body).toEqual({ error: "Not ready", requestId: answer.id });
      expect(answer.record.error).toContain('translator: Error: translator threw BadKeyError for model "beta"');
      expect(answer.record.error).not.toContain(key);
    });

    it("is ready again once a database that was down at the first request is back", async () => {
      let broken = true;
      const flaky: SqlDatabase = {
        all: (sql, params) => (broken ? down() : db.all(sql, params)),
        batch: (statements) => (broken ? down() : db.batch(statements)),
      };
      const on = build({ db: flaky });
      expect((await call("/ready", {}, on)).status).toBe(503);
      expect((await call("/api/overview", {}, on)).status).toBe(500);
      broken = false;
      expect((await call("/ready", {}, on)).status).toBe(200);
    });
  });
}
