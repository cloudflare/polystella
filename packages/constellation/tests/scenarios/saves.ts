// Web APIs only: tests/saves.test.ts runs this on the source with SQLite, and tests/workerd/saves.test.ts on the built package
// with D1 and R2.
//
// What a save answers, what it refuses and with which code, and what is stored then. How every request is routed is in
// route-table.ts and route-flows.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Constellation, ConstellationOptions, SqlDatabase } from "../../src/server/index.js";
import { REFUSALS, type RefusalCode } from "../../src/server/refusals.js";
import { sha256 } from "../../src/sha256.js";
import { conforming } from "./conforming.js";
import { ADMIN, type Answered, type Harness, NOBODY, ORIGIN, type RouteHost, type Sent, harness } from "./route-harness.js";

type Body = Record<string, unknown>;
type Statements = Parameters<SqlDatabase["batch"]>[0];
type Seen = { ref: string; version: string };

const LAYER = { project: "bookshop", source: "all", locale: "pt-PT" };
const SHARED = { project: "shared", source: "all", locale: "global" };
const dnt = (id: string, term = id, scope: object = SHARED) => ({ kind: "dnt", value: { id, scope, term } });
const marker = (id: string) => ({ kind: "marker", value: { id, scope: LAYER, list: "dnt", key: "Bookshop", state: "off" } });
const GRANTS = [{ project: "bookshop", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft"] }];
const NO_ROOM = "D1_ERROR: database or disk is full: SQLITE_FULL";

/** What the two lists below say of a request. `fields` are the ones it answers itself. */
interface Save {
  name: string;
  request: () => Promise<[path: string, body: unknown]>;
  fields?: string;
}

/** Codes only signing in answers, each with its case in sign-in.ts. */
export const SIGN_IN_ONLY = [
  ...(["LINK_GONE", "CHALLENGE_GONE", "PASSKEY_NOT_VERIFIED", "PASSKEY_NOT_REGISTERED", "ADMIN_EMAIL_NEEDED", "ALREADY_SET_UP"] as const),
  ...(["PASSKEY_ALREADY_REGISTERED", "TOO_MANY_SIGN_INS"] as const),
] satisfies RefusalCode[];
/** Codes no save answers: the reads' own. */
const READS_ONLY: RefusalCode[] = ["NOTHING_TO_EXPORT", "RULE_NOT_FOUND", "DRAFT_NOT_FOUND", "PUBLISHING_NOW"];

/** `rowsRead` counts what the database says it read, where it says so. */
export function defineSavesScenario(host: RouteHost & { rowsRead?: () => number }, where: string): void {
  const checked: RouteHost = { ...host, createConstellation: conforming(host.createConstellation, "workspace") };
  describe(`saves ${where}`, () => {
    let h: Harness;
    let app: Constellation;
    let key: string;
    let accountId: string;
    let project: { kind: string; value: Body & { sources: Body[]; locales: string[] } };
    /** Runs right before a write reaches the database, and again for every write until it is taken away. */
    let beforeWrite: ((statements: Statements) => Promise<unknown>) | undefined;
    /** Runs right after a write is stored, before the app hears of it. */
    let afterWrite: (() => Promise<unknown>) | undefined;
    /** Runs before every read. */
    let beforeRead: ((sql: string) => Promise<unknown>) | undefined;
    let count = 0;
    /** A name nothing here has used yet. */
    const fresh = (): string => `n${++count}`;

    const person = (email = ADMIN): Record<string, string> => ({ "x-test-person": email });
    const post = (path: string, body: unknown, headers: Record<string, string> = person()): Promise<Answered> => {
      const sent: Sent = { method: "POST", path, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
      return h.ask(app, sent);
    };
    const must = (path: string, body?: unknown, headers = person()) => h.must(app, path, body, headers);

    /** Saves entries over whatever is there, and gives their drafts as the person saw them. */
    async function drafted(entities: unknown[], headers = person(), base: unknown = null): Promise<Seen[]> {
      const { drafts } = await must("/api/drafts", { items: entities.map((after) => ({ after, base })) }, headers);
      return (drafts as Seen[]).map(({ ref, version }) => ({ ref, version }));
    }
    const publishing = async (drafts: Seen[]): Promise<Body> => (await must("/api/preview", { drafts })).publish as Body;
    async function requested(entities: unknown[], headers = person(), base: unknown = null): Promise<string> {
      const note = fresh();
      const drafts = await drafted(entities, headers, base);
      const { requests } = await must("/api/requests", { drafts, note }, headers);
      return String((requests as { id: string; note: string }[]).find((r) => r.note === note)?.id);
    }
    /** What publishing takes when nobody previews it, as for someone who may not publish. */
    const anyFingerprint = async () => `${String((await must("/api/overview")).publish)}.${"0".repeat(64)}`;

    /** Every table as it is, without what any request can touch: when a key was used and when prices were read. */
    async function stored(): Promise<Record<string, unknown[]>> {
      const tables = await h.db.all(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 1) <> '_' AND name NOT LIKE 'sqlite%' AND name NOT LIKE 'd1_%' ORDER BY name",
      );
      const all: Record<string, unknown[]> = {};
      for (const { name } of tables) {
        if (name === "model_price_refreshes") continue;
        const rows = await h.db.all(`SELECT * FROM ${String(name)}`);
        all[String(name)] = rows.map(({ last_used_at: _used, ...row }) => row);
      }
      return all;
    }

    beforeAll(async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      h = harness(checked);
      const db = h.recording({
        async all(sql, params) {
          await beforeRead?.(sql);
          return h.db.all(sql, params);
        },
        async batch(statements) {
          await beforeWrite?.(statements);
          const done = await h.db.batch(statements);
          // A visit is no save.
          if (!statements.every(({ sql }) => sql.includes("INTO people"))) await afterWrite?.();
          return done;
        },
      });
      const options: Partial<ConstellationOptions> = {
        db,
        formats: [
          {
            id: "terms",
            label: "Terms",
            import: ({ content, target }) => content.split("\n").map((id) => ({ kind: "dnt", value: { id, scope: target, term: id } })),
          },
        ],
        models: { available: [{ id: "alpha" }, { id: "beta" }] },
        modelPrices: { workersAI: { binding: { models: async () => [] } } },
      };
      // One app for each way to sign in: a session cookie, or the header the other scenarios use.
      const withPasskeys = h.app({ ...options, identity: host.passkeys({ origin: ORIGIN }) });
      const withHeaders = h.app(options);
      app = {
        fetch: (request) => (new URL(request.url).pathname.startsWith("/api/auth/") ? withPasskeys : withHeaders).fetch(request),
      };
      ({ key, accountId } = await h.seed(app));
      for (const email of [ADMIN, NOBODY]) {
        await must("/api/overview", undefined, person(email));
        await h.db.batch([
          {
            sql: "INSERT INTO sessions (hash, email, expires_at) VALUES (?, ?, '2999-01-01T00:00:00.000Z')",
            params: [await sha256(email), email],
          },
        ]);
      }
      const { workspace } = (await must("/api/overview")) as { workspace: { projects: Record<string, Body> } };
      project = { kind: "project", value: workspace.projects.bookshop as never };
    });

    beforeEach(async () => {
      await h.db.batch([
        { sql: "DELETE FROM drafts" },
        { sql: "UPDATE requests SET status = 'withdrawn' WHERE status = 'pending'" },
        { sql: "DELETE FROM model_price_refreshes" },
      ]);
      // So no answer below starts to read the prices.
      await must("/api/overview");
    });

    afterEach(() => {
      beforeWrite = undefined;
      afterWrite = undefined;
      beforeRead = undefined;
    });

    const session = (email = ADMIN) => ({ cookie: `__Host-constellation-session=${email}` });
    const flag = async () => {
      const at = fresh();
      await h.db.batch([{ sql: "INSERT OR REPLACE INTO reviews (ref, reason, at) VALUES ('dnt:d1', 'changed', ?)", params: [at] }]);
      return { ref: "dnt:d1", at };
    };
    const addedKey = async () => String((await must(`/api/service-accounts/${accountId}/keys`, { name: fresh() })).id);

    /** The requests that answer the overview. One that stops doing so leaves this list for the next. */
    const OVERVIEW_SAVES: Save[] = [
      { name: "import", request: async () => ["/api/import", { format: "terms", scope: LAYER, content: fresh() }] },
      { name: "discard", request: async () => ["/api/drafts/discard", { drafts: await drafted([dnt(fresh())]) }] },
      { name: "publish", request: async () => ["/api/publish", await publishing(await drafted([dnt(fresh())]))] },
      { name: "ask for approval", request: async () => ["/api/requests", { drafts: await drafted([dnt(fresh())]), note: "" }] },
      { name: "approve", request: async () => [`/api/requests/${await requested([dnt(fresh())])}/approve`, {}] },
      { name: "return", request: async () => [`/api/requests/${await requested([dnt(fresh())])}/return`, { comment: "No" }] },
      { name: "withdraw", request: async () => [`/api/requests/${await requested([dnt(fresh())])}/withdraw`, {}] },
      { name: "pin", request: async () => ["/api/projects/bookshop/pin", { source: "default", release: 1 }] },
      { name: "people", request: async () => ["/api/people", { email: `${fresh()}@example.com`, name: "New", grants: [] }] },
      { name: "keep", request: async () => ["/api/reviews/keep", { flags: [await flag()] }] },
      {
        name: "model settings",
        request: async () => {
          const { modelSettings } = (await must("/api/overview")) as { modelSettings: { scope: Body; revision: number }[] };
          const revision = modelSettings.find((row) => row.scope.project === "bookshop")?.revision ?? 0;
          return ["/api/model-settings", { scope: LAYER, settings: { chain: ["alpha"] }, revision }];
        },
      },
      {
        name: "a model's price",
        request: async () => ["/api/model-prices", { model: "alpha", price: { inputPerMillion: ++count, outputPerMillion: 2 } }],
      },
      {
        name: "change a service account",
        request: async () => [`/api/service-accounts/${accountId}`, { name: fresh(), grants: GRANTS, disabled: false }],
      },
      {
        name: "link an identity",
        request: async () => [`/api/service-accounts/${accountId}/identities`, { name: "CI", subject: `${fresh()}.access` }],
      },
      {
        name: "revoke a key or identity",
        request: async () => [`/api/service-accounts/${accountId}/credentials/${await addedKey()}/revoke`, {}],
      },
      { name: "remove access", request: async () => ["/api/auth/revoke", { email: `${fresh()}@example.com` }] },
    ];

    /** The requests with an answer of their own, which never holds the overview. */
    const OWN_ANSWERS: Save[] = [
      {
        name: "save drafts",
        request: async () => ["/api/drafts", { items: [{ after: dnt(fresh()), base: null }] }],
        fields: "drafts,gone,layers,publish,sourcesWithEntries",
      },
      {
        name: "headlines",
        request: async () => ["/api/drafts/headlines", { refs: (await drafted([dnt(fresh())])).map(({ ref }) => ref) }],
        fields: "headlines",
      },
      {
        name: "preview",
        request: async () => ["/api/preview", { drafts: await drafted([dnt(fresh())]) }],
        fields: "conflicts,discarded,lines,publish,request,sources,titles,unchanged",
      },
      {
        name: "price refresh",
        request: async () => {
          await h.db.batch([{ sql: "DELETE FROM model_price_refreshes" }]);
          return ["/api/model-prices/refresh", {}];
        },
        fields: "failed",
      },
      { name: "new service account", request: async () => ["/api/service-accounts", { name: fresh(), grants: [] }], fields: "id" },
      { name: "new key", request: async () => [`/api/service-accounts/${accountId}/keys`, { name: fresh() }], fields: "id,secret" },
      { name: "new sign-in link", request: async () => ["/api/auth/links", { email: NOBODY }], fields: "url" },
      // The two that verify a passkey answer only { ok }, which route-flows.ts checks.
      { name: "register", request: async () => ["/api/auth/register/options", { email: ADMIN }], fields: "options" },
      { name: "sign in", request: async () => ["/api/auth/sign-in/options", {}], fields: "options" },
      { name: "sign out", request: async () => ["/api/auth/sign-out", {}], fields: "ok" },
    ];

    /** One request with what it read and how long its answer is. */
    async function measured(ask: () => Promise<Answered>) {
      const before = host.rowsRead?.() ?? 0;
      const answer = await ask();
      return { ...answer, rows: (host.rowsRead?.() ?? 0) - before };
    }
    const headersFor = (path: string) => (path.startsWith("/api/auth/") ? session() : person());

    describe("answer", () => {
      /** Enough history that an overview can't pass for a small answer. */
      beforeAll(async () => {
        const events = Array.from({ length: 200 }, (_, i) => ({ id: `old-${i}`, at: `2020-01-01T00:00:${i}` }));
        await h.db.batch([
          {
            sql: "INSERT INTO events (id, at, by, type, title, detail) SELECT value ->> 'id', value ->> 'at', ?, 'publish', 'Old', '' FROM json_each(?)",
            params: [ADMIN, JSON.stringify(events)],
          },
          {
            sql: "INSERT INTO passkeys (id, email, public_key, algorithm, counter, created_at) VALUES ('taken', ?, '', -7, 0, '')",
            params: [ADMIN],
          },
        ]);
      });

      it.each(OVERVIEW_SAVES.map((save, i) => [save.name, i] as const))("the overview of who sent it: %s", async (_name, i) => {
        const [path, body] = await (OVERVIEW_SAVES[i] as Save).request();
        const save = await measured(() => post(path, body, headersFor(path)));
        expect(save.status, save.text.slice(0, 300)).toBe(200);
        const overview = await measured(() => h.ask(app, { path: "/api/overview", headers: person() }));
        const { imported, conflicts, theirs, ...answer } = save.body;
        expect([imported, conflicts, theirs]).toEqual(path === "/api/import" ? [1, [], []] : [undefined, undefined, undefined]);
        // The way to sign in is the app's: the removal of access runs on the one with passkeys.
        expect({ ...answer, signIn: "" }).toEqual({ ...overview.body, signIn: "" });
        // Only the overview itself then looks whether the prices are due, in two rows.
        if (host.rowsRead) expect(save.rows).toBeGreaterThanOrEqual(overview.rows - 2);
      });

      it("the overview only as that person may see it", async () => {
        const seen = await drafted([dnt(fresh())], person(NOBODY));
        const answer = await post("/api/drafts/discard", { drafts: seen }, person(NOBODY));
        const overview = await h.ask(app, { path: "/api/overview", headers: person(NOBODY) });
        expect(answer.body).toEqual(overview.body);
        expect(answer.body).toMatchObject({ me: { email: NOBODY, admin: false }, database: null });
      });

      it.each(OWN_ANSWERS.map((save, i) => [save.name, i] as const))("only what it is about: %s", async (_name, i) => {
        const { request, fields } = OWN_ANSWERS[i] as Save;
        const [path, body] = await request();
        const own = await measured(() => post(path, body, path === "/api/auth/sign-out" ? {} : headersFor(path)));
        if (path === "/api/auth/register/options") {
          // Set up already, so this one only ever refuses here. route-flows.ts has its answer.
          expect([own.status, own.body.code]).toEqual([409, "ALREADY_SET_UP"]);
        } else {
          expect(own.status, own.text.slice(0, 300)).toBe(200);
          expect(Object.keys(own.body).sort().join()).toBe(fields);
        }
        const overview = await measured(() => h.ask(app, { path: "/api/overview", headers: person() }));
        expect(own.text.length * 5).toBeLessThan(overview.text.length);
        if (host.rowsRead) expect(own.rows * 2).toBeLessThan(overview.rows);
      });

      it("the overview for 16 requests and something of their own for the others", () => {
        expect(OVERVIEW_SAVES).toHaveLength(16);
        expect(OWN_ANSWERS).toHaveLength(10);
      });
    });

    /** Sends a request that has to be refused, and proves that nothing was stored. */
    async function refused(
      [status, code]: readonly [number, RefusalCode],
      path: string,
      body: unknown,
      headers: Record<string, string> = person(),
      as: (sent: Sent) => Sent = (sent) => sent,
    ): Promise<Answered> {
      let before = await stored();
      // What someone else did at the same moment is theirs, so what is stored is compared with the moment after it.
      const [interfere, interrupt] = [beforeWrite, beforeRead];
      const unchanged = async () => expect(await stored(), `${path} stored something`).toEqual(before);
      if (interfere)
        beforeWrite = async (statements) => {
          await unchanged();
          await interfere(statements);
          before = await stored();
        };
      if (interrupt)
        beforeRead = async (sql) => {
          await interrupt(sql);
          if (!beforeRead) before = await stored();
        };
      const sent: Sent = { method: "POST", path, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
      const answer = await h.ask(app, as(sent));
      expect([answer.status, answer.body.code], `${path}: ${answer.text.slice(0, 300)}`).toEqual([status, code]);
      expect(answer.body.error).toEqual(expect.any(String));
      [beforeWrite, beforeRead] = [undefined, undefined];
      await unchanged();
      return answer;
    }
    const item = (after: unknown, base: unknown = null) => ({ items: [{ after, base }] });
    const machine = () => ({ authorization: `Bearer ${key}` });
    const ofBookshop = (change: Body) => ({ ...project, value: { ...project.value, ...change } });
    /** Someone publishes, as far as the guards can tell. */
    const publishNow = () => h.db.batch([{ sql: "INSERT INTO publishes (number) SELECT COALESCE(MAX(number), 0) + 1 FROM publishes" }]);
    /** Runs `during` once, right before the write that saves something. */
    const once = (during: () => Promise<unknown>) => {
      beforeWrite = async () => {
        beforeWrite = async () => undefined;
        await during();
      };
    };

    /** Runs `during` once, right before the first read of `table`. */
    const onceReading = (table: string, during: () => Promise<unknown>) => {
      beforeRead = async (sql) => {
        if (!sql.includes(`FROM ${table}`)) return;
        beforeRead = undefined;
        await during();
      };
    };

    const CASES: Partial<Record<RefusalCode, () => Promise<unknown>>> = {
      SIGN_IN_REQUIRED: () => refused([401, "SIGN_IN_REQUIRED"], "/api/drafts", item(dnt("x")), {}),
      async INVALID_REQUEST() {
        await refused([400, "INVALID_REQUEST"], "/api/drafts", { items: [] });
        await refused([400, "INVALID_REQUEST"], "/api/people", { email: "x" });
        await refused([400, "INVALID_REQUEST"], "/api/auth/links", {}, session());
        await refused([400, "INVALID_REQUEST"], "/api/projects/bookshop/pin", { source: "default", release: 99 });
        await refused([400, "INVALID_REQUEST"], "/api/publish", {}, person(), (sent) => ({ ...sent, body: "{" }));
        // What isn't a list of pins is refused, never taken for none.
        const publish = await publishing(await drafted([dnt(fresh())]));
        const approve = `/api/requests/${await requested([dnt(fresh())])}/approve`;
        for (const movePins of [null, {}, "bookshop", 1])
          for (const [path, body] of [["/api/publish", publish] as const, [approve, {}] as const]) {
            const answer = await refused([400, "INVALID_REQUEST"], path, { ...body, movePins });
            expect(answer.body.error).toBe("movePins must be a list");
          }
        const rules = { ...marker("m1"), value: { ...marker("m1").value, list: "rules", key: "tone", ignoreCase: true } };
        await refused([400, "INVALID_REQUEST"], "/api/drafts", item(rules));
        await refused([400, "INVALID_REQUEST"], "/api/v1/requests", {}, machine());
      },
      async PROJECT_NOT_FOUND() {
        const nowhere = { ...LAYER, project: "nope" };
        await refused([400, "PROJECT_NOT_FOUND"], "/api/drafts", item(dnt("x", "x", nowhere)));
        await refused([400, "PROJECT_NOT_FOUND"], "/api/import", { format: "terms", scope: nowhere, content: "x" });
        await refused([400, "PROJECT_NOT_FOUND"], "/api/model-settings", { scope: nowhere, settings: { chain: ["alpha"] } });
        await refused([404, "PROJECT_NOT_FOUND"], "/api/projects/nope/pin", { source: "default", release: null });
        const draft = { ...project, value: { ...project.value, id: "later" } };
        const [, word] = await drafted([draft, dnt("x", "x", { ...LAYER, project: "later" })]);
        await refused([409, "PROJECT_NOT_FOUND"], "/api/publish", await publishing([word as Seen]));
      },
      async SOURCE_NOT_FOUND() {
        const nowhere = { ...LAYER, source: "app" };
        await refused([400, "SOURCE_NOT_FOUND"], "/api/drafts", item(dnt("x", "x", nowhere)));
        await refused([404, "SOURCE_NOT_FOUND"], "/api/projects/bookshop/pin", { source: "app", release: null });
        await drafted([ofBookshop({ sources: [...project.value.sources, { id: "app", name: "App" }] })], person(), project);
        const seen = await drafted([dnt("x", "x", nowhere)]);
        await refused([409, "SOURCE_NOT_FOUND"], "/api/publish", await publishing(seen));
      },
      async LOCALE_NOT_USED() {
        const nowhere = { ...LAYER, locale: "ja-JP" };
        await refused([400, "LOCALE_NOT_USED"], "/api/drafts", item(dnt("x", "x", nowhere)));
        const shared = { ...SHARED, locale: "ja-JP" };
        await refused([400, "LOCALE_NOT_USED"], "/api/model-settings", { scope: shared, settings: { chain: ["alpha"] } });
        await drafted([ofBookshop({ locales: [...project.value.locales, "ja-JP"] })], person(), project);
        const id = await requested([dnt("x", "x", nowhere)]);
        await refused([409, "LOCALE_NOT_USED"], `/api/requests/${id}/approve`, {});
      },
      async ID_RETIRED() {
        const again = { ...project, value: { ...project.value, id: "retired" } };
        const publish = await publishing(await drafted([again]));
        await h.db.batch([{ sql: "INSERT INTO retired_sources (project, source) VALUES ('retired', 'default')" }]);
        await refused([409, "ID_RETIRED"], "/api/publish", publish);
        await refused([400, "ID_RETIRED"], "/api/drafts", item(again, again));
      },
      async STATE_ALREADY_SET() {
        const id = await requested([marker("m1")]);
        const seen = await drafted([marker("m2")]);
        await refused([400, "STATE_ALREADY_SET"], "/api/drafts", item(marker("m3")));
        await must("/api/publish", await publishing(seen));
        await refused([409, "STATE_ALREADY_SET"], `/api/requests/${id}/approve`, {});
      },
      async PUBLISH_NOT_ALLOWED() {
        const noor = person(NOBODY);
        const drafts = await drafted([dnt("x")]);
        await refused([403, "PUBLISH_NOT_ALLOWED"], "/api/publish", { drafts, fingerprint: await anyFingerprint() }, noor);
        const id = await requested([dnt("y")]);
        await refused([403, "PUBLISH_NOT_ALLOWED"], `/api/requests/${id}/approve`, {}, noor);
        await refused([403, "PUBLISH_NOT_ALLOWED"], `/api/requests/${id}/return`, {}, noor);
        await refused([403, "PUBLISH_NOT_ALLOWED"], "/api/reviews/keep", { flags: [await flag()] }, noor);
        await refused([403, "PUBLISH_NOT_ALLOWED"], "/api/model-settings", { scope: LAYER, settings: null }, noor);
        await refused([403, "PUBLISH_NOT_ALLOWED"], "/api/model-prices", { model: "alpha", price: null }, noor);
        await refused([403, "PUBLISH_NOT_ALLOWED"], "/api/model-prices/refresh", {}, noor);
      },
      async PIN_NOT_ALLOWED() {
        await refused([403, "PIN_NOT_ALLOWED"], "/api/projects/bookshop/pin", { source: "default", release: 1 }, person(NOBODY));
        const movePins = [{ project: "bookshop", source: "default" }];
        const drafts = await drafted([dnt("x")]);
        const body = { drafts, fingerprint: await anyFingerprint(), movePins };
        await refused([403, "PIN_NOT_ALLOWED"], "/api/publish", body, person(NOBODY));
      },
      async ADMINS_ONLY() {
        const noor = person(NOBODY);
        await refused([403, "ADMINS_ONLY"], "/api/people", {}, noor);
        await refused([403, "ADMINS_ONLY"], "/api/service-accounts", {}, noor);
        await refused([403, "ADMINS_ONLY"], `/api/service-accounts/${accountId}`, {}, noor);
        await refused([403, "ADMINS_ONLY"], `/api/service-accounts/${accountId}/keys`, {}, noor);
        await refused([403, "ADMINS_ONLY"], `/api/service-accounts/${accountId}/identities`, {}, noor);
        await refused([403, "ADMINS_ONLY"], `/api/service-accounts/${accountId}/credentials/x/revoke`, {}, noor);
        await refused([403, "ADMINS_ONLY"], "/api/auth/links", { email: ADMIN }, session(NOBODY));
        await refused([403, "ADMINS_ONLY"], "/api/auth/revoke", { email: ADMIN }, session(NOBODY));
      },
      async NOT_YOUR_REQUEST() {
        const id = await requested([dnt("x")]);
        await refused([403, "NOT_YOUR_REQUEST"], `/api/requests/${id}/withdraw`, {}, person(NOBODY));
      },
      async DRAFT_NOT_ALLOWED() {
        // One outside its rights and one that isn't there look the same, down to the code.
        const outside = await refused(
          [403, "DRAFT_NOT_ALLOWED"],
          "/api/v1/requests",
          { items: [{ ref: "dnt:d1", after: null }] },
          machine(),
        );
        const missing = await refused(
          [403, "DRAFT_NOT_ALLOWED"],
          "/api/v1/requests",
          { items: [{ ref: "dnt:no", after: null }] },
          machine(),
        );
        expect({ ...outside.body, requestId: "" }).toEqual({
          ...missing.body,
          requestId: "",
          error: String(missing.body.error).replace("dnt:no", "dnt:d1"),
        });
        // Rights come first, so a project that isn't there says nothing either.
        const nowhere = item(dnt("x", "x", { ...LAYER, project: "nope" }));
        await refused([403, "DRAFT_NOT_ALLOWED"], "/api/v1/requests", nowhere, machine());
        await refused([400, "SOURCE_NOT_FOUND"], "/api/v1/requests", item(dnt("x", "x", { ...LAYER, source: "app" })), machine());
      },
      async ENTRY_NOT_FOUND() {
        await refused([404, "ENTRY_NOT_FOUND"], "/api/drafts", { items: [{ ref: "dnt:no", after: null, base: null }] });
      },
      async REQUEST_NOT_FOUND() {
        for (const action of ["approve", "return", "withdraw"])
          await refused([404, "REQUEST_NOT_FOUND"], `/api/requests/nope/${action}`, {});
        await refused([404, "REQUEST_NOT_FOUND"], "/api/preview", { request: "nope" });
        // Someone else's request and one that isn't there look the same to a service account.
        const theirs = await requested([dnt("x")]);
        const other = await refused([404, "REQUEST_NOT_FOUND"], `/api/v1/requests/${theirs}/withdraw`, {}, machine());
        const missing = await refused([404, "REQUEST_NOT_FOUND"], "/api/v1/requests/nope/withdraw", {}, machine());
        expect({ ...other.body, requestId: "" }).toEqual({ ...missing.body, requestId: "" });
      },
      async REQUEST_CLOSED() {
        const id = await requested([dnt("x")]);
        await must(`/api/requests/${id}/return`, {});
        for (const action of ["approve", "return", "withdraw"]) await refused([409, "REQUEST_CLOSED"], `/api/requests/${id}/${action}`, {});
        await refused([409, "REQUEST_CLOSED"], "/api/preview", { request: id });
        // Someone else approves it while this approval is checked: there is nothing left to review.
        for (const table of ["publishes", "entities", "releases"]) {
          const path = `/api/requests/${await requested([dnt(fresh())])}/approve`;
          onceReading(table, () => must(path, {}));
          const lost = await refused([409, "REQUEST_CLOSED"], path, {});
          // The sentence is the code's own, not the one of the conflict that was found first.
          expect(lost.body.error, table).toBe("This request is already closed");
        }
        const { id: own } = await must("/api/v1/requests", item(dnt("x", fresh(), LAYER)), machine());
        await must(`/api/v1/requests/${String(own)}/withdraw`, {}, machine());
        await refused([409, "REQUEST_CLOSED"], `/api/v1/requests/${String(own)}/withdraw`, {}, machine());
      },
      async SERVICE_ACCOUNT_NOT_FOUND() {
        for (const rest of ["", "/keys", "/identities", "/credentials/x/revoke"])
          await refused([404, "SERVICE_ACCOUNT_NOT_FOUND"], `/api/service-accounts/nope${rest}`, {});
      },
      CREDENTIAL_NOT_FOUND: () => refused([404, "CREDENTIAL_NOT_FOUND"], `/api/service-accounts/${accountId}/credentials/nope/revoke`, {}),
      async CREDENTIAL_REVOKED() {
        const revoke = `/api/service-accounts/${accountId}/credentials/${await addedKey()}/revoke`;
        await must(revoke, {});
        await refused([409, "CREDENTIAL_REVOKED"], revoke, {});
        // Two admins at once: the second write is stopped by the database.
        const both = `/api/service-accounts/${accountId}/credentials/${await addedKey()}/revoke`;
        once(() => h.db.batch([{ sql: "UPDATE credentials SET revoked_at = 'now' WHERE revoked_at IS NULL AND name <> 'CI'" }]));
        await refused([409, "CREDENTIAL_REVOKED"], both, {});
      },
      async IDENTITY_ALREADY_LINKED() {
        const identity = { name: "CI", subject: `${fresh()}.access` };
        await must(`/api/service-accounts/${accountId}/identities`, identity);
        await refused([409, "IDENTITY_ALREADY_LINKED"], `/api/service-accounts/${accountId}/identities`, identity);
      },
      async ENTRIES_CHANGED() {
        await drafted([dnt("x", "theirs")], person(NOBODY));
        const drafted1 = await refused([409, "ENTRIES_CHANGED"], "/api/drafts", item(dnt("x", "mine")));
        expect(drafted1.body).toMatchObject({ drafts: [{ ref: "dnt:x", after: dnt("x", "theirs") }], gone: [] });
        const published = await refused([409, "ENTRIES_CHANGED"], "/api/drafts", item(dnt("d1", "mine"), dnt("d1", "never seen")));
        expect(published.body).toMatchObject({ drafts: [], gone: [{ ref: "dnt:d1", published: dnt("d1", "Bookshop") }] });
      },
      async DRAFTS_CHANGED() {
        const drafts = [{ ref: (await drafted([dnt("x")]))[0]?.ref, version: "old" }];
        await refused([409, "DRAFTS_CHANGED"], "/api/drafts/discard", { drafts });
        await refused([409, "DRAFTS_CHANGED"], "/api/requests", { drafts });
        await refused([409, "DRAFTS_CHANGED"], "/api/publish", { drafts, fingerprint: await anyFingerprint() });
        await refused([409, "DRAFTS_CHANGED"], "/api/preview", { drafts });
        // The same when it changes between the check and the write.
        for (const path of ["/api/requests", "/api/publish"]) {
          const seen = await drafted([dnt(fresh())]);
          const body = path === "/api/publish" ? await publishing(seen) : { drafts: seen };
          once(() => h.db.batch([{ sql: "UPDATE drafts SET version = 'newer'" }]));
          await refused([409, "DRAFTS_CHANGED"], path, body);
        }
        // Someone publishes the same drafts while this publish is checked: there is nothing left to edit.
        const both = await publishing(await drafted([dnt(fresh())]));
        onceReading("entities", () => must("/api/publish", both));
        const lost = await refused([409, "DRAFTS_CHANGED"], "/api/publish", both);
        expect(lost.body.error).toContain("some of these drafts changed or are gone");
        // And before the pins someone may not move.
        const body = { drafts, fingerprint: await anyFingerprint(), movePins: [{ project: "bookshop", source: "default" }] };
        await refused([409, "DRAFTS_CHANGED"], "/api/publish", body, person(NOBODY));
      },
      async PUBLISHED_SINCE() {
        const publish = await publishing(await drafted([dnt("x")]));
        await publishNow();
        await refused([409, "PUBLISHED_SINCE"], "/api/publish", publish);
        const again = await publishing(await drafted([dnt("y")]));
        once(publishNow);
        await refused([409, "PUBLISHED_SINCE"], "/api/publish", again);
      },
      async PREVIEW_OUTDATED() {
        const drafts = await drafted([dnt("x")]);
        await refused([409, "PREVIEW_OUTDATED"], "/api/publish", { drafts, fingerprint: await anyFingerprint() });
        // Someone drafts something in a part that is being removed, right before the write: this needs a new preview too.
        const removal = await drafted([ofBookshop({ locales: ["pt-PT"] })], person(), project);
        const publish = await publishing(removal);
        once(async () => {
          const { layer: _layer, ...row } = (await h.db.all("SELECT * FROM drafts WHERE ref = 'dnt:x'"))[0] ?? {};
          const scope = JSON.stringify({ ...LAYER, locale: "fr-FR" });
          const added = { ...row, ref: "dnt:late", scope, after: JSON.stringify(dnt("late", "late", { ...LAYER, locale: "fr-FR" })) };
          await h.db.batch([
            {
              sql: `INSERT INTO drafts (${Object.keys(added).join(", ")}) VALUES (${Object.keys(added)
                .map(() => "?")
                .join(", ")})`,
              params: Object.values(added) as never,
            },
          ]);
        });
        await refused([409, "PREVIEW_OUTDATED"], "/api/publish", publish);
      },
      async REQUEST_OUTDATED() {
        const id = await requested([dnt("x")]);
        await refused([409, "REQUEST_OUTDATED"], `/api/requests/${id}/approve`, { confirm: "something else" });
      },
      async PUBLISHED_OVER() {
        const published = (term: string) => dnt("over", term);
        await must("/api/publish", await publishing(await drafted([published("one")])));
        const id = await requested([published("two")], person(), published("one"));
        const mine = await drafted([published("three")], person(), published("one"));
        await must("/api/publish", await publishing(mine));
        await refused([409, "PUBLISHED_OVER"], `/api/requests/${id}/approve`, {});
      },
      async REMOVAL_BLOCKED() {
        await requested([dnt("x", "x", { ...LAYER, source: "help" }), dnt("y")]);
        const publish = await publishing(await drafted([ofBookshop({ sources: project.value.sources.slice(0, 1) })], person(), project));
        await refused([409, "REMOVAL_BLOCKED"], "/api/publish", publish);
      },
      async CHANGED_MEANWHILE() {
        const whileOthersPublish = async (path: string, body: unknown, headers?: Record<string, string>) => {
          beforeWrite = (statements) => (statements.some(({ sql }) => sql.includes("people")) ? Promise.resolve() : publishNow());
          await refused([409, "CHANGED_MEANWHILE"], path, body, headers);
        };
        await whileOthersPublish("/api/drafts", item(dnt("x")));
        await whileOthersPublish("/api/import", { format: "terms", scope: LAYER, content: fresh() });
        await whileOthersPublish("/api/requests", { drafts: await drafted([dnt("x")]) });
        await whileOthersPublish("/api/projects/bookshop/pin", { source: "default", release: 1 });
        await whileOthersPublish("/api/v1/requests", item(dnt("x", fresh(), LAYER)), machine());
        await whileOthersPublish("/api/model-settings", { scope: { ...LAYER, locale: "fr-FR" }, settings: { chain: ["alpha"] } });
        expect((await must("/api/overview")).drafts).toEqual([]);
        // The same request works once the others are done, also when a draft under the request changed.
        const change = () => h.db.batch([{ sql: "UPDATE drafts SET version = lower(hex(randomblob(8)))" }]);
        for (const action of ["return", "withdraw", "approve"]) {
          const name = fresh();
          const id = await requested([dnt(name)]);
          await drafted([dnt(name, "newer")]);
          beforeWrite = change;
          await refused([409, "CHANGED_MEANWHILE"], `/api/requests/${id}/${action}`, {});
          expect((await h.db.all("SELECT status FROM requests WHERE id = ?", [id]))[0]?.status).toBe("pending");
          once(change);
          await must(`/api/requests/${id}/${action}`, {});
          beforeWrite = undefined;
        }
      },
      async REVIEW_FLAG_CHANGED() {
        const { ref } = await flag();
        await refused([409, "REVIEW_FLAG_CHANGED"], "/api/reviews/keep", { flags: [{ ref, at: "before" }] });
      },
      async MODEL_SETTINGS_CHANGED() {
        const body = { scope: LAYER, settings: { chain: ["alpha"] }, revision: 9999 };
        await refused([409, "MODEL_SETTINGS_CHANGED"], "/api/model-settings", body);
        // Someone saves the same layer right before the write: the same request could never work again.
        const scope = { ...LAYER, source: "default", locale: "fr-FR" };
        once(() =>
          h.db.batch([
            {
              sql: "INSERT INTO model_setting_changes (number, publish) SELECT COALESCE(MAX(number), 0) + 1, 0 FROM model_setting_changes",
            },
            {
              sql: `INSERT INTO model_settings (project, source, locale, settings, revision)
                    SELECT ?, ?, ?, '{"chain":["beta"]}', MAX(number) FROM model_setting_changes`,
              params: [scope.project, scope.source, scope.locale],
            },
          ]),
        );
        await refused([409, "MODEL_SETTINGS_CHANGED"], "/api/model-settings", { scope, settings: { chain: ["alpha"] } });
      },
      async MODEL_SETTINGS_BREAK() {
        await must("/api/model-settings", { scope: { ...LAYER, source: "help" }, settings: { chain: ["beta"] } });
        const body = { scope: SHARED, settings: { allowed: ["alpha"] } };
        const answer = await refused([409, "MODEL_SETTINGS_BREAK"], "/api/model-settings", body);
        expect(answer.body.breaks).not.toHaveLength(0);
      },
      async DRAFTS_FULL() {
        const id = await requested([dnt("x")]);
        await drafted([dnt("big")]);
        // Written past the app, in rows small enough for the database.
        for (let i = 0; i < 6; i++)
          await h.db.batch([
            {
              sql: "INSERT INTO drafts (ref, id, scope, before, after, by, at) SELECT ?, id, scope, before, ?, by, at FROM drafts WHERE ref = 'dnt:big'",
              params: [`dnt:big${i}`, JSON.stringify(dnt(`big${i}`, "x".repeat(1_700_000)))],
            },
          ]);
        await refused([413, "DRAFTS_FULL"], "/api/drafts", item(dnt("one-more")));
        await refused([413, "DRAFTS_FULL"], "/api/import", { format: "terms", scope: LAYER, content: fresh() });
        await refused([413, "DRAFTS_FULL"], `/api/requests/${id}/return`, {});
        await refused([413, "DRAFTS_FULL"], `/api/requests/${id}/withdraw`, {});
      },
      async REQUEST_TOO_LARGE() {
        const content = Array.from({ length: 5001 }, (_, i) => `w${i}`).join("\n");
        await refused([413, "REQUEST_TOO_LARGE"], "/api/import", { format: "terms", scope: LAYER, content });
        const large = (sent: Sent): Sent => ({ ...sent, body: `{"a":"${"x".repeat(16 * 1024 * 1024)}"}` });
        await refused([413, "REQUEST_TOO_LARGE"], "/api/people", {}, person(), large);
      },
      async UNSUPPORTED_MEDIA_TYPE() {
        const asText = (sent: Sent): Sent => ({ ...sent, headers: { ...sent.headers, "content-type": "text/plain" } });
        await refused([415, "UNSUPPORTED_MEDIA_TYPE"], "/api/drafts", {}, person(), asText);
        await refused([415, "UNSUPPORTED_MEDIA_TYPE"], "/api/people", {}, person(), asText);
        await refused([415, "UNSUPPORTED_MEDIA_TYPE"], "/api/v1/requests", {}, machine(), asText);
      },
      async PRICES_REFRESH_TOO_SOON() {
        await h.db.batch([{ sql: "DELETE FROM model_price_refreshes" }]);
        await must("/api/model-prices/refresh", {});
        const answer = await refused([429, "PRICES_REFRESH_TOO_SOON"], "/api/model-prices/refresh", {});
        expect(Number(answer.headers.get("retry-after"))).toBeGreaterThan(0);
      },
      async TOO_MANY_REQUESTS() {
        const { id, key } = (await must("/api/service-accounts", { name: "Busy", grants: GRANTS, key: { name: "CI" } })) as {
          id: string;
          key: { secret: string };
        };
        const busy = { authorization: `Bearer ${key.secret}` };
        await must("/api/v1/requests", item(dnt("x", fresh(), LAYER)), busy);
        const copies = Array.from({ length: 19 }, () => ({
          sql: "INSERT INTO requests SELECT lower(hex(randomblob(16))) AS id, by, at, note, changes, status, settled_by, settled_at, comment, preview, summary FROM requests WHERE by = ? LIMIT 1",
          params: [`service-account:${id}`],
        }));
        await h.db.batch(copies);
        await refused([429, "TOO_MANY_REQUESTS"], "/api/v1/requests", item(dnt("x", fresh(), LAYER)), busy);
      },
      async STORAGE_FULL() {
        for (const save of OVERVIEW_SAVES.concat(OWN_ANSWERS.slice(0, 1), OWN_ANSWERS.slice(4, 7))) {
          const [path, body] = await save.request();
          const before = await stored();
          beforeWrite = () => Promise.reject(new Error(NO_ROOM));
          await refused([507, "STORAGE_FULL"], path, body, headersFor(path));
          expect(await stored(), save.name).toEqual(before);
        }
      },
    };

    describe("are refused, with nothing stored, as", () => {
      it.each(Object.keys(CASES) as RefusalCode[])("%s", async (code) => {
        await CASES[code]?.();
      });

      it("every code there is for them", () => {
        expect([...Object.keys(CASES), ...READS_ONLY, ...SIGN_IN_ONLY].sort()).toEqual(Object.keys(REFUSALS).sort());
      });

      it("nothing at all when the database refuses the write for a reason nobody expected", async () => {
        for (const save of OVERVIEW_SAVES.concat(OWN_ANSWERS.slice(0, 1), OWN_ANSWERS.slice(4, 7))) {
          const [path, body] = await save.request();
          const before = await stored();
          beforeWrite = (statements) =>
            statements.every(({ sql }) => sql.includes("INTO people"))
              ? Promise.resolve()
              : Promise.reject(new Error("D1_ERROR: UNIQUE constraint failed: events.id: SQLITE_CONSTRAINT"));
          const answer = await post(path, body, headersFor(path));
          beforeWrite = undefined;
          expect([answer.status, "code" in answer.body], save.name).toEqual([500, false]);
          expect(await stored(), save.name).toEqual(before);
        }
      });

      it("the conflict that was found, when what changed meanwhile can't be read", async () => {
        const id = await requested([dnt("d1", "mine")], person(), dnt("d1", "Bookshop"));
        await must("/api/publish", await publishing(await drafted([dnt("d1", "theirs")], person(), dnt("d1", "Bookshop"))));
        let reads = 0;
        beforeRead = (sql) => (sql.includes("FROM requests") && ++reads > 1 ? Promise.reject(new Error(NO_ROOM)) : Promise.resolve());
        await refused([409, "PUBLISHED_OVER"], `/api/requests/${id}/approve`, {});
        expect(reads).toBe(2);
      });

      it("nothing at all to a service account whose key is wrong, as in the public API", async () => {
        const answer = await post("/api/v1/requests", item(dnt("x")), { authorization: "Bearer nope" });
        expect([answer.status, "code" in answer.body]).toEqual([401, false]);
      });
    });

    describe("that change what they are checked against", () => {
      it("a pin is refused as for a project that is gone, and leaves no row, when its project is deleted at the same moment", async () => {
        // Right before the write, or right before one of the reads it is checked with.
        const moments = ["the write", "entities", "retired_sources", "releases"];
        const cases = [ADMIN, NOBODY].flatMap((email) =>
          moments.flatMap((moment) => [1, null].map((release) => ({ email, moment, release }))),
        );
        for (const { email, moment, release } of cases) {
          // Following the latest release reads no releases.
          if (moment === "releases" && release === null) continue;
          const id = fresh();
          const gone = { ...project, value: { ...project.value, id, name: id } };
          const grants = [{ project: id, source: "*", locale: "*" }];
          if (email === NOBODY) await must("/api/people", { email, name: "Noor", grants });
          await must("/api/publish", await publishing(await drafted([gone])));
          const deletion = async () => {
            const { drafts } = await must("/api/drafts", { items: [{ ref: `project:${id}`, after: null, base: gone }] });
            await must("/api/publish", await publishing((drafts as Seen[]).map(({ ref, version }) => ({ ref, version }))));
          };
          const [path, pin] = [`/api/projects/${id}/pin`, { source: "default", release }];
          let deleted = false;
          const during = async () => {
            await deletion();
            deleted = true;
          };
          if (moment === "the write") once(during);
          else onceReading(moment, during);
          const raced = await post(path, pin, person(email));
          beforeWrite = undefined;
          expect(deleted, moment).toBe(true);
          const late = await post(path, pin, person(email));
          expect(raced.status, `${email}, ${moment}: ${raced.text.slice(0, 200)}`).toBeGreaterThanOrEqual(400);
          expect([raced.status, { ...raced.body, requestId: "" }]).toEqual([late.status, { ...late.body, requestId: "" }]);
          expect(await h.db.all("SELECT * FROM source_delivery WHERE project = ?", [id])).toEqual([]);
          expect(await h.db.all("SELECT * FROM events WHERE type = 'delivery' AND title LIKE ?", [`%${id}%`])).toEqual([]);
        }
        await must("/api/people", { email: NOBODY, name: "Noor", grants: [] });
      });

      it("a pin is refused as for a content source that is gone when it is deleted right before the write", async () => {
        const id = fresh();
        const sources = [
          { id: "default", name: "Default" },
          { id: "help", name: "Help" },
        ];
        const whole = { ...project, value: { ...project.value, id, name: id, sources } };
        await must("/api/publish", await publishing(await drafted([whole])));
        const publishProject = async (after: object | null, base: object) => {
          const { drafts } = await must("/api/drafts", { items: [{ ref: `project:${id}`, after, base }] });
          await must("/api/publish", await publishing((drafts as Seen[]).map(({ ref, version }) => ({ ref, version }))));
        };
        const without = { ...whole, value: { ...whole.value, sources: sources.slice(0, 1) } };
        once(() => publishProject(without, whole));
        for (const _ of ["raced", "late"])
          await refused([404, "SOURCE_NOT_FOUND"], `/api/projects/${id}/pin`, { source: "help", release: null });
        expect(await h.db.all("SELECT * FROM source_delivery WHERE project = ? AND source = 'help'", [id])).toEqual([]);
        // Later tests count the releases of every project.
        await publishProject(null, without);
      });

      it("a pin is written once, and tries again only when a publish landed between its read and its write", async () => {
        const body = await publishing(await drafted([dnt(fresh())]));
        await publishNow();
        const races: [name: string, tries: number, during: (() => Promise<unknown>)[]][] = [
          ["one publish", 2, [publishNow]],
          ["two publishes before one try", 2, [async () => (await publishNow(), await publishNow())]],
          ["a publish before each of two tries", 3, [publishNow, publishNow]],
          ["a refused publish", 1, [() => refused([409, "PUBLISHED_SINCE"], "/api/publish", body)]],
        ];
        for (const [name, tries, during] of races) {
          await must("/api/projects/bookshop/pin", { source: "default", release: null });
          const count = async (table: string) => (await h.db.all(`SELECT * FROM ${table}`)).length;
          const [publishes, events] = [await count("publishes"), await count("events")];
          let tried = 0;
          const counting: typeof beforeWrite = async (statements) => {
            if (!statements.some(({ sql }) => sql.includes("INTO source_delivery"))) return;
            await during[tried++]?.();
            // `refused` takes it away.
            beforeWrite = counting;
          };
          beforeWrite = counting;
          await must("/api/projects/bookshop/pin", { source: "default", release: 1 });
          const landed = (await count("publishes")) - publishes;
          beforeWrite = undefined;
          expect([tried, landed], name).toEqual([tries, name === "a refused publish" ? 0 : name === "one publish" ? 1 : 2]);
          expect(await count("events"), name).toBe(events + 1);
          expect(await h.db.all("SELECT pin FROM source_delivery WHERE project = 'bookshop' AND source = 'default'"), name).toEqual([
            { pin: 1 },
          ]);
        }
        await must("/api/drafts/discard", { drafts: body.drafts });
      });

      it("an admin who changes themselves gets what the overview says of them from then on", async () => {
        const grants = [{ project: "bookshop", source: "*", locale: "pt-PT" }];
        for (const name of ["Inger the Second", "Inger"]) {
          const answer = await post("/api/people", { email: ADMIN.toUpperCase(), name, grants });
          expect([answer.status, answer.body.me]).toEqual([200, expect.objectContaining({ email: ADMIN, name, admin: true })]);
          expect(answer.body).toEqual((await h.ask(app, { path: "/api/overview", headers: person() })).body);
        }
      });
    });

    describe("that go through before their answer fails", () => {
      const FAILURES = {
        "for lack of room": () => Promise.reject(new Error(NO_ROOM)),
        "for another reason": () => Promise.reject(new Error("D1_ERROR: Network connection lost.")),
      };
      const saves = [...OVERVIEW_SAVES, OWN_ANSWERS[0] as Save];
      const cases = saves.flatMap(({ name }, i) => Object.keys(FAILURES).map((why) => [name, why as keyof typeof FAILURES, i] as const));

      it.each(cases)("answer a 500 without a code, and are stored once: %s, %s", async (name, why, i) => {
        const [path, body] = await (saves[i] as Save).request();
        const before = await stored();
        let writes = 0;
        beforeWrite = async (statements) => {
          // Their visit, which isn't the save.
          if (statements.every(({ sql }) => sql.includes("INTO people"))) return;
          writes += 1;
          beforeRead = FAILURES[why];
        };
        const answer = await post(path, body, headersFor(path));
        [beforeWrite, beforeRead] = [undefined, undefined];
        expect([answer.status, answer.body]).toEqual([500, { error: "Something went wrong", requestId: expect.any(String) as string }]);
        expect(answer.headers.has("retry-after")).toBe(false);
        expect(writes).toBe(1);
        const error = String(h.records[0]?.error);
        expect(error).toContain("This was saved, but its answer couldn't be read");
        expect(error).toContain({ "for lack of room": "is full", "for another reason": "connection lost" }[why]);

        const after = await stored();
        const added = (table: string) => (after[table]?.length ?? 0) - (before[table]?.length ?? 0);
        expect(after).not.toEqual(before);
        // Drafts have no activity entry, every other save exactly one.
        expect(added("events"), name).toBe(["import", "discard", "save drafts"].includes(name) ? 0 : 1);
        if (name === "publish" || name === "approve") {
          expect(added("entities")).toBe(1);
          // One for each of the two content sources.
          expect(added("releases")).toBe(2);
        }
        if (name === "save drafts" || name === "import") expect(added("drafts")).toBe(1);
      });

      // These read nothing after their write, so only the write itself can fail once it is stored.
      it.each(OWN_ANSWERS.slice(3, 7).map(({ name }, i) => [name, i + 3] as const))(
        "answer a 500 without a code, and are stored once: %s, when the database loses the answer",
        async (name, i) => {
          const [path, body] = await (OWN_ANSWERS[i] as Save).request();
          const before = await stored();
          afterWrite = () => Promise.reject(new Error("D1_ERROR: Network connection lost."));
          const answer = await post(path, body, headersFor(path));
          afterWrite = undefined;
          expect([answer.status, answer.body]).toEqual([500, { error: "Something went wrong", requestId: expect.any(String) as string }]);
          const after = await stored();
          const added = (table: string) => (after[table]?.length ?? 0) - (before[table]?.length ?? 0);
          const counts = [added("service_accounts"), added("credentials"), added("sign_in_links")];
          expect(counts).toEqual(
            { "new service account": [1, 0, 0], "new key": [0, 1, 0], "new sign-in link": [0, 0, 1] }[name] ?? [0, 0, 0],
          );
          expect(added("events"), name).toBe(1);
          if (name !== "new key") return;
          // What an admin finds: the key by its name, never used, and nothing that shows the key itself. They revoke it.
          const { credentials } = (await must("/api/overview")) as { credentials: Body[] };
          const lost = credentials.filter((credential) => credential.name === (body as Body).name);
          expect(lost).toMatchObject([{ kind: "key", lastUsedAt: null, revokedAt: null }]);
          expect(
            Object.keys(lost[0] ?? {})
              .sort()
              .join(),
          ).toBe("account,createdAt,createdBy,expiresAt,id,kind,lastUsedAt,name,revokedAt,subject");
          await must(`/api/service-accounts/${accountId}/credentials/${String(lost[0]?.id)}/revoke`, {});
        },
      );
    });
  });
}
