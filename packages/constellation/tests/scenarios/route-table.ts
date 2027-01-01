// Web APIs only: tests/route-table.test.ts runs this on the source with SQLite, and tests/workerd/route-table.test.ts on the
// built package with D1 and R2.
//
// How every route answers: each row says what GET and POST get. HEAD gets what GET does, without the body, and a cell not
// written is a 405, or a 404 where the address is no route's: both whoever asks. Change a cell only when the answer is meant to change.
import { beforeAll, describe, expect, it, vi } from "vitest";

import openapi from "../../openapi.json" with { type: "json" };
import type { Constellation, ConstellationOptions } from "../../src/server/index.js";
import { sha256 } from "../../src/sha256.js";
import {
  ADMIN,
  BROKE,
  type Cell,
  type Harness,
  JSON_HEADERS,
  NOBODY,
  NOT_FOUND,
  NO_KEY,
  OLD_PAGE,
  ORIGIN,
  type RouteHost,
  SIGN_IN,
  SUBJECT,
  type Sent,
  WRONG_KEY,
  fail,
  harness,
  line,
  ok,
  withoutBody,
} from "./route-harness.js";
import { conforming } from "./conforming.js";

/** Pinned here, so a new limit is a change to this table. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE"] as const;
type Method = (typeof METHODS)[number];

export interface Row {
  path: string;
  /** The route the log names, or "other" for no route. The path without its query, unless the path holds an id. */
  route?: string;
  GET?: Cell;
  /** Where HEAD does less than GET. */
  HEAD?: Cell;
  POST?: Cell;
  /** Where a person with no grants gets another answer than an admin. */
  noGrants?: Partial<Record<Method, Cell>>;
}

const OVERVIEW =
  "credentials,database,drafts,events,formats,layers,me,modelPrices,modelSettings,models,people,publish,releases,requests,retiredSources,reviews,serviceAccounts,signIn,sourceDelivery,sourcesWithEntries,workspace";
const DOWNLOAD =
  '200 (file) <cache-control: no-store; content-disposition: attachment; filename="bookshop-pt-PT.yaml"; content-type: application/yaml; charset=utf-8; x-content-type-options: nosniff>';
const DRAFT_GONE = fail(404, "This draft is no longer there.", "DRAFT_NOT_FOUND");
const NO_REQUEST = fail(404, "No such request", "REQUEST_NOT_FOUND");
const NO_ACCOUNT = fail(404, "No such service account");
const ADMINS_ONLY = fail(403, "Only admins can manage service accounts");
const NO_PRICES = fail(403, "You can't change model prices: that needs publish rights on Shared · all locales");
const NO_ITEMS = fail(400, "Send between 1 and 5000 items");
const CREDENTIAL_ROUTE = "/api/service-accounts/{id}/credentials/{credential}/revoke";
const GLOSSARY = "/api/v1/glossaries/{project}/{source}";
const RELEASE = `${GLOSSARY}/releases/{release}`;
const NO_PIN_SOURCE = fail(400, "source must be a string of at most 100 characters");
const HEALTHY = ok("status");
export const NOT_READY: Cell = { ...fail(503, "Not ready"), log: "error" };
const FOUND = ok("locales,project,release,source");
const BUNDLE: Cell = { ...FOUND, writes: ["+events", "+source_delivery"] };
const DOCUMENT = ok("components,info,openapi,paths");
const NO_GLOSSARY = (source: string): Cell => fail(404, `No glossary bookshop/${source} for this service account`);

/** Workspace routes: what a signed-in admin gets. Signed out, a wrong key and a service account get 401. */
const SIGNED_IN: Row[] = [
  { path: "/api/overview", GET: { ...ok(OVERVIEW), writes: ["+model_price_refreshes", "+model_prices", "~model_price_refreshes"] } },
  {
    path: "/api/workspace",
    GET: {
      ...ok("layers,me,projects,publish,sourcesWithEntries"),
      writes: ["+model_price_refreshes", "+model_prices", "~model_price_refreshes"],
    },
  },
  { path: "/api/glossary?layer=bookshop:all:pt-PT", GET: ok("access,drafts,entries,layers,people,publish,reviews") },
  { path: "/api/glossary/same?entry=dnt:d1&project=shared&locale=global", GET: ok("drafts,entries,publish") },
  { path: "/api/rules/tone/overrides", route: "/api/rules/{rule}/overrides", GET: ok("layers") },
  { path: "/api/export?format=polystella-yaml&project=bookshop&locale=pt-PT", GET: { says: DOWNLOAD } },
  { path: "/api/import", POST: fail(400, "No format undefined that can import") },
  { path: "/api/drafts", GET: ok("layers"), POST: NO_ITEMS },
  // No draft can have these two names.
  { path: "/api/drafts/discard", POST: OLD_PAGE },
  { path: "/api/drafts/headlines", POST: fail(400, "Send between 1 and 100 refs") },
  { path: "/api/drafts/dnt:d2", route: "/api/drafts/{ref}", GET: ok("draft,overrides") },
  { path: "/api/preview", POST: fail(400, "Send one of drafts, request and project") },
  { path: "/api/publish", POST: OLD_PAGE },
  { path: "/api/requests", POST: OLD_PAGE },
  { path: "/api/requests/abc", route: "/api/requests/{id}", GET: NO_REQUEST },
  { path: "/api/requests/abc/approve", route: "/api/requests/{id}/approve", POST: NO_REQUEST },
  { path: "/api/requests/abc/return", route: "/api/requests/{id}/return", POST: NO_REQUEST },
  { path: "/api/requests/abc/withdraw", route: "/api/requests/{id}/withdraw", POST: NO_REQUEST },
  { path: "/api/projects/bookshop/pin", route: "/api/projects/{project}/pin", POST: NO_PIN_SOURCE },
  { path: "/api/people", POST: fail(400, "grants must be a list"), noGrants: { POST: fail(403, "Only admins can manage people") } },
  { path: "/api/reviews/keep", POST: fail(400, "Send between 1 and 5000 flags") },
  { path: "/api/model-settings", POST: fail(400, "scope must be an object") },
  { path: "/api/model-prices", POST: fail(400, "model must be a string of at most 200 characters"), noGrants: { POST: NO_PRICES } },
  {
    path: "/api/model-prices/refresh",
    POST: { ...ok("failed"), writes: ["+events", "+model_price_refreshes", "+model_prices", "~model_price_refreshes"] },
    noGrants: { POST: NO_PRICES },
  },
  { path: "/api/service-accounts", POST: fail(400, "grants must be a list"), noGrants: { POST: ADMINS_ONLY } },
  { path: "/api/service-accounts/abc", route: "/api/service-accounts/{id}", POST: NO_ACCOUNT, noGrants: { POST: ADMINS_ONLY } },
  { path: "/api/service-accounts/abc/keys", route: "/api/service-accounts/{id}/keys", POST: NO_ACCOUNT, noGrants: { POST: ADMINS_ONLY } },
  {
    path: "/api/service-accounts/abc/identities",
    route: "/api/service-accounts/{id}/identities",
    POST: NO_ACCOUNT,
    noGrants: { POST: ADMINS_ONLY },
  },
  { path: "/api/service-accounts/abc/credentials/def/revoke", route: CREDENTIAL_ROUTE, POST: NO_ACCOUNT, noGrants: { POST: ADMINS_ONLY } },
];

const OVERVIEW_ROW = SIGNED_IN.find((row) => row.path === "/api/overview") as Row;

/** Service account routes: what an account gets, by key or linked identity. Everyone else gets 401. */
const MACHINE: Row[] = [
  { path: "/api/v1/requests", POST: NO_ITEMS },
  {
    path: "/api/v1/requests/abc/withdraw",
    route: "/api/v1/requests/{id}/withdraw",
    POST: fail(404, "This service account has no such request"),
  },
  {
    path: "/api/v1/translate",
    POST: {
      ...fail(400, "content: Invalid input: expected nonoptional, received undefined", "INVALID_REQUEST"),
      log: "translation=INVALID_REQUEST",
    },
  },
  { path: "/api/v1/glossaries/bookshop/default", route: GLOSSARY, GET: BUNDLE, HEAD: FOUND },
  { path: "/api/v1/glossaries/bookshop/help/releases/1", route: RELEASE, GET: BUNDLE, HEAD: FOUND },
];

/** Routes where who asks changes nothing, and addresses that are no route's. */
const ANYONE: Row[] = [
  { path: "/health", GET: HEALTHY },
  { path: "/ready", GET: HEALTHY },
  { path: "/api/v1/openapi.json", GET: DOCUMENT },
  { path: "/", route: "other" },
  { path: "/nope", route: "other" },
  { path: "/api/", route: "other" },
  { path: "/api/nope", route: "other" },
  { path: "/api/v1/nope", route: "other" },
  // Pages from before an update may still ask for it.
  { path: "/api/state", route: "other" },
  { path: "/glossaries/bookshop/default.json", route: "other" },
  // Without passkeys there are no sign-in routes.
  { path: "/api/auth/status", route: "other" },
  { path: "/api/auth/sign-out", route: "other" },
];

/** With `identity: passkeys()`. A person here is signed in by a session cookie. */
const PASSKEY: Row[] = [
  { path: "/api/auth/status", GET: ok("setup") },
  { path: "/api/auth/register/options", POST: fail(400, "email must be a string of at most 320 characters") },
  { path: "/api/auth/register/verify", POST: fail(400, "credential must be an object") },
  { path: "/api/auth/sign-in/options", POST: { ...ok("options"), writes: ["+challenges", "-challenges"] } },
  { path: "/api/auth/sign-in/verify", POST: fail(400, "credential must be an object") },
  { path: "/api/auth/nope", route: "other" },
];
const EMAIL_NEEDED = fail(400, "email must be a string of at most 320 characters");
const signedOutCookie: Cell = {
  says: "200 {ok} <cache-control: no-store; content-type: application/json; charset=utf-8; set-cookie: __Host-constellation-session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure>",
};

const ALL_PASSKEY: Row[] = [
  ...PASSKEY,
  { path: "/api/auth/sign-out", POST: signedOutCookie },
  { path: "/api/auth/links", POST: EMAIL_NEEDED },
  { path: "/api/auth/revoke", POST: EMAIL_NEEDED },
];

/** Every route in these tables, such as "GET /health". */
export const TABLE_ROUTES = [...SIGNED_IN, ...MACHINE, ...ANYONE, ...ALL_PASSKEY].flatMap((row) =>
  (["GET", "POST"] as const).filter((method) => row[method]).map((method) => `${method} ${routeOf(row)}`),
);

function routeOf(row: Row): string {
  return row.route ?? row.path.replace(/\?.*/, "");
}

const ACTORS = ["signedOut", "wrongKey", "account", "identity", "admin", "noGrants"] as const;
type Actor = (typeof ACTORS)[number];
type Block = "signedIn" | "machine" | "anyone";

const isPerson = (actor: Actor): boolean => actor === "admin" || actor === "noGrants";
const isAccount = (actor: Actor): boolean => actor === "account" || actor === "identity";

/** What anyone gets for a method that `row` has no answer for. */
function refusal(row: Row): Cell {
  if (routeOf(row) === "other") return NOT_FOUND;
  const allow = [...(row.GET ? ["GET, HEAD"] : []), ...(row.POST ? ["POST"] : [])].join(", ");
  return { says: `405 "Method not allowed" <allow: ${allow}; ${JSON_HEADERS}>` };
}

const cellOf = (row: Row, method: Method): Cell | undefined =>
  method === "HEAD" ? (row.HEAD ?? row.GET) : method === "GET" || method === "POST" ? row[method] : undefined;

/** The answer the tables give `actor`, with the writes that come from being let in. */
function answerTo(block: Block, row: Row, method: Method, actor: Actor): string {
  const route = routeOf(row);
  const cell = cellOf(row, method);
  if (!cell) return line(refusal(row), route);
  if (block === "signedIn") {
    if (!isPerson(actor)) return line(SIGN_IN, route);
    // A person's first visit is recorded, and these tables forget every person before each request.
    return line((actor === "noGrants" && row.noGrants?.[method]) || cell, route, { writes: ["+people"] });
  }
  if (block === "machine") {
    if (!isAccount(actor)) return line(NO_KEY, route);
    return line(cell, route, { writes: ["~credentials"], account: true });
  }
  return line(cell, route);
}

/** A request with a small JSON body wherever one can be sent. A POST asks for the overview, as the web app does. */
function requestFor(method: Method, path: string, headers: Record<string, string>): Sent {
  if (method === "GET" || method === "HEAD") return { method, path, headers };
  const asked = method === "POST" ? `${path}${path.includes("?") ? "&" : "?"}answer=overview` : path;
  return { method, path: asked, headers: { "content-type": "application/json", ...headers }, body: "{}" };
}

const MODELS = { available: [{ id: "alpha" }] };
const OPTIONS: Partial<ConstellationOptions> = {
  models: MODELS,
  translator: (modelId) => ({ modelId, translate: () => Promise.reject(new Error("no model is called here")) }),
  modelPrices: { workersAI: { binding: { models: async () => [] } } },
};

export function defineRouteTableScenario(host: RouteHost, where: string): void {
  const checked: RouteHost = { ...host, createConstellation: conforming(host.createConstellation, "workspace") };
  describe(`how every route answers ${where}`, () => {
    let h: Harness;
    let app: Constellation;
    let passkeyApp: Constellation;
    let headers: Record<Actor, Record<string, string>>;
    let cookies: Record<Actor, Record<string, string>>;
    const SESSIONS = [
      ["admin", ADMIN],
      ["noGrants", NOBODY],
    ] as const;

    beforeAll(async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      h = harness(checked);
      app = h.app(OPTIONS);
      const { key } = await h.seed(app);
      const person = (email: string) => ({ "x-test-person": email });
      headers = {
        signedOut: {},
        wrongKey: { authorization: `Bearer ${WRONG_KEY}` },
        account: { authorization: `Bearer ${key}` },
        identity: { "x-test-machine": SUBJECT },
        admin: person(ADMIN),
        noGrants: person(NOBODY),
      };
      passkeyApp = h.app({ ...OPTIONS, identity: host.passkeys({ origin: ORIGIN }) });
      cookies = { ...headers };
      for (const [actor, email] of SESSIONS) {
        cookies[actor] = { cookie: `__Host-constellation-session=${email}` };
      }
    });

    async function signIn(): Promise<void> {
      await h.forget();
      for (const [, email] of SESSIONS) {
        await h.db.batch([
          {
            sql: "INSERT OR REPLACE INTO sessions (hash, email, expires_at) VALUES (?, ?, ?)",
            params: [await sha256(email), email, "2999-01-01T00:00:00.000Z"],
          },
        ]);
      }
    }

    /** Lines for `actors` on `row`, sent to `on`, next to the ones `expected` gives. */
    async function compare(
      row: Row,
      actors: readonly Actor[],
      expected: (method: Method, actor: Actor) => string,
      { on = app, as = headers, methods = METHODS as readonly Method[], before = h.forget } = {},
    ) {
      const got: string[] = [];
      const want: string[] = [];
      for (const method of methods) {
        for (const actor of actors) {
          await before();
          const answer = await h.ask(on, requestFor(method, row.path, as[actor]));
          const name = `${method} ${row.path} ${actor}:`;
          got.push(`${name} ${answer.line}`);
          want.push(`${name} ${method === "HEAD" ? withoutBody(expected(method, actor)) : expected(method, actor)}`);
        }
      }
      expect(got).toEqual(want);
    }

    const BLOCKS = [
      ["signedIn", SIGNED_IN],
      ["machine", MACHINE],
      ["anyone", ANYONE],
    ] as const;
    const ALL_ROWS = BLOCKS.flatMap(([block, rows]) => rows.map((row) => [row.path, block, row] as const));

    describe.each(BLOCKS)("%s routes", (block, rows) => {
      it.each(rows.map((row) => [row.path, row] as const))("%s", async (_path, row) => {
        await compare(row, ACTORS, (method, actor) => answerTo(block, row, method, actor));
      });
    });

    describe("path shapes", () => {
      const encoded = (segment: string): string => `%${segment.charCodeAt(0).toString(16)}${segment.slice(1)}`;

      /** Ways to write a route's path that reach no route. */
      function variants(row: Row): string[] {
        const path = row.path.replace(/\?.*/, "");
        const parts = path.slice(1).split("/");
        const shape = routeOf(row).slice(1).split("/");
        const literal = shape.findLastIndex((part, i) => i > 0 && !part.includes("{") && parts[i] !== "");
        const replaced = (index: number, change: (part: string) => string) =>
          `/${parts.map((part, i) => (i === index ? change(part) : part)).join("/")}`;
        const cut = path.lastIndexOf("/");
        return [
          path.endsWith("/") ? "" : `${path}/`,
          `/${path}`,
          cut > 0 ? `${path.slice(0, cut)}/${path.slice(cut)}` : "",
          replaced(0, encoded),
          literal > 0 ? replaced(literal, encoded) : "",
          replaced(0, (part) => part.toUpperCase()),
        ].filter((variant) => variant !== "" && variant !== path);
      }

      const SHAPED = [...SIGNED_IN, ...MACHINE, ...ANYONE.slice(0, 3)];

      it.each(SHAPED.map((row) => [row.path.replace(/\?.*/, ""), row] as const))(
        "a trailing or double slash, an encoded letter or capitals don't reach %s",
        async (_path, row) => {
          for (const path of variants(row)) {
            const variant: Row = { path, route: "other" };
            await compare(variant, ["signedOut", "account", "admin"], (method, actor) => answerTo("anyone", variant, method, actor));
          }
        },
      );

      // One method each: what a signed-out caller, the account and an admin get, and the route the log names.
      const SPECIAL: [method: "GET" | "POST", path: string, block: Block, cell: Cell, route: string][] = [
        // A name is decoded once, then has to be one that can exist.
        ["GET", "/api/drafts/dnt%3Ad2", "signedIn", ok("draft,overrides"), "/api/drafts/{ref}"],
        ["GET", "/api/drafts/dnt:nope", "signedIn", DRAFT_GONE, "/api/drafts/{ref}"],
        ["GET", "/api/requests/%61bc", "signedIn", NO_REQUEST, "/api/requests/{id}"],
        ["GET", "/api/rules/ton%65/overrides", "signedIn", ok("layers"), "/api/rules/{rule}/overrides"],
        ["POST", "/api/projects/book%73hop/pin", "signedIn", NO_PIN_SOURCE, "/api/projects/{project}/pin"],
        ["POST", "/api/service-accounts/%61bc", "signedIn", NO_ACCOUNT, "/api/service-accounts/{id}"],
        ["POST", "/api/service-accounts/abc/credentials/d%65f/revoke", "signedIn", NO_ACCOUNT, CREDENTIAL_ROUTE],
        ["POST", "/api/v1/requests/%61bc/withdraw", "machine", MACHINE[1]?.POST as Cell, "/api/v1/requests/{id}/withdraw"],
        ["GET", "/api/v1/glossaries/book%73hop/%64efault", "machine", BUNDLE, GLOSSARY],
        ["GET", "/api/v1/glossaries/bookshop/help/releases/%31", "machine", BUNDLE, RELEASE],
        ["GET", "/api/drafts/a%2Fb", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/dnt:a%2Fb", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/dnt%253Ad2", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/%ZZ", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/dnt:d2%", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/dnt:%E0%A4%A", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/dnt:%00", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/drafts/%64iscard", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/requests/a.b", "anyone", NOT_FOUND, "other"],
        ["GET", `/api/rules/${"a".repeat(101)}/overrides`, "anyone", NOT_FOUND, "other"],
        ["GET", "/api/rules/a%2Foverrides", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/rules//overrides", "anyone", NOT_FOUND, "other"],
        ["POST", "/api/service-accounts/abc%2Fkeys", "anyone", NOT_FOUND, "other"],
        ["GET", "/%61pi/overview", "anyone", NOT_FOUND, "other"],
        ["GET", "/%2561pi/overview", "anyone", NOT_FOUND, "other"],
        ["GET", "/api%2Foverview", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/%761/requests", "anyone", NOT_FOUND, "other"],
        ["GET", "/api//v1/requests", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/v1/%72equests", "anyone", NOT_FOUND, "other"],
        ["GET", "/api", "anyone", NOT_FOUND, "other"],
        ["GET", "/api/v1/glossaries/bookshop", "anyone", NOT_FOUND, "other"],
        // The URL resolves dot segments, encoded ones too, before any route sees the path.
        ["GET", "/api/%2e%2e/health", "anyone", HEALTHY, "/health"],
        ["GET", "/api/drafts/../nope", "anyone", NOT_FOUND, "other"],
      ];
      it.each(SPECIAL)("%s %s", async (method, path, block, cell, route) => {
        const row = { path, route, [method]: cell };
        await compare(row, ["signedOut", "account", "admin"], (asked, actor) => answerTo(block, row, asked, actor), {
          methods: [method],
        });
      });

      it("answers OPTIONS, PATCH and a method it doesn't know like any other that a route doesn't have", async () => {
        const got: string[] = [];
        const want: string[] = [];
        for (const method of ["OPTIONS", "PATCH", "PROPFIND"]) {
          for (const row of [ANYONE[0], ANYONE[3], OVERVIEW_ROW, MACHINE[0], MACHINE[3]] as Row[]) {
            for (const actor of ["signedOut", "account", "admin"] as const) {
              await h.forget();
              const { line: answer } = await h.ask(app, { method, path: row.path, headers: headers[actor] });
              got.push(`${method} ${row.path} ${actor}: ${answer.replace(" logged as OTHER", "")}`);
              want.push(`${method} ${row.path} ${actor}: ${answerTo("anyone", row, "PUT", actor)}`);
              expect(h.records.at(-1)?.method).toBe(method === "PROPFIND" ? "OTHER" : method);
            }
          }
        }
        expect(got).toEqual(want);
      });
    });

    describe("headers a caller sends", () => {
      it("adds no CORS headers and takes no request id from the caller", async () => {
        const sent = { origin: "https://elsewhere.test", "x-request-id": "mine", "access-control-request-method": "POST" };
        const health = await h.ask(app, { path: "/health", headers: sent });
        expect(health.line).toBe(line(HEALTHY, "/health"));
        expect(health.headers.get("x-request-id")).not.toBe("mine");
        const preflight = await h.ask(app, { method: "OPTIONS", path: "/api/overview", headers: sent });
        expect(preflight.line).toBe(line(refusal(OVERVIEW_ROW), "/api/overview"));
      });

      it("reads the authorization and sign-in headers as before", async () => {
        const bearer = { authorization: String(headers.account.authorization).replace("Bearer", "bearer") };
        const row = { path: "/api/v1/glossaries/bookshop/nope", route: GLOSSARY, GET: NO_GLOSSARY("nope") };
        const lower = await h.ask(app, { path: row.path, headers: bearer });
        expect(lower.line).toBe(answerTo("machine", row, "GET", "account"));
        // Any authorization header counts, so another scheme never falls back to the machine identity.
        const basic = { authorization: "Basic abc", ...headers.identity };
        expect((await h.ask(app, { path: row.path, headers: basic })).line).toBe(line(NO_KEY, GLOSSARY));
        const named = { "x-test-person": "Service-Account:abc" };
        expect((await h.ask(app, { path: "/api/overview", headers: named })).line).toBe(line(SIGN_IN, "/api/overview"));
        // An admin however their email is written.
        const shouted = { "content-type": "application/json", "x-test-person": ADMIN.toUpperCase() };
        const people = await h.ask(app, { method: "POST", path: "/api/people?answer=overview", headers: shouted, body: "{}" });
        expect(people.body.error).toBe("grants must be a list");
      });
    });

    describe("behind the answers", () => {
      const fails = (): Promise<never> => Promise.reject(new Error("no sign-in here"));

      it("migrates once, and only for a request that needs the database, without asking who sent a public one", async () => {
        let migrations = 0;
        const counted = h.app({
          ...OPTIONS,
          identity: fails,
          db: {
            all: (sql, params) => h.db.all(sql, params),
            batch: (statements) => {
              if (statements.some((s) => s.sql.includes("IF NOT EXISTS schema_version"))) migrations += 1;
              return h.db.batch(statements);
            },
          },
        });
        for (const path of ["/health", "/api/v1/openapi.json"]) {
          for (const method of ["GET", "HEAD"]) expect((await h.ask(counted, { method, path })).status).toBe(200);
        }
        // What no route takes needs neither the database nor a sign-in.
        expect((await h.ask(counted, { path: "/api/nope" })).status).toBe(404);
        expect((await h.ask(counted, { method: "PUT", path: "/api/overview" })).status).toBe(405);
        expect(migrations).toBe(0);
        const sent = { method: "POST", path: "/api/v1/translate", headers: headers.wrongKey };
        expect((await h.ask(counted, sent)).status).toBe(401);
        expect((await h.ask(counted, sent)).status).toBe(401);
        expect(migrations).toBe(1);
      });

      it.each(["/api/overview", "/api/v1/translate"])("tries to migrate again after it failed for %s", async (path) => {
        let down = true;
        const failing = () => Promise.reject(new Error("storage is down"));
        const recovering = h.app({
          ...OPTIONS,
          db: { all: (sql, p) => (down ? failing() : h.db.all(sql, p)), batch: (s) => (down ? failing() : h.db.batch(s)) },
        });
        const sent = { method: path.endsWith("translate") ? "POST" : "GET", path, headers: headers.wrongKey };
        expect((await h.ask(recovering, sent)).status).toBe(500);
        down = false;
        expect((await h.ask(recovering, sent)).status).toBe(401);
      });

      it.each(["/api/overview", "/api/v1/translate"])("warns that the database is almost full after %s", async (path) => {
        const max = 10_000_000_000;
        const full = h.app({
          ...OPTIONS,
          maxDatabaseBytes: max,
          db: { all: (sql, p) => h.db.all(sql, p), batch: (s) => h.db.batch(s), usedBytes: () => max },
        });
        const printed = vi.spyOn(console, "error").mockImplementation(() => {});
        printed.mockClear();
        await h.ask(full, { method: path.endsWith("translate") ? "POST" : "GET", path, headers: headers.wrongKey });
        expect(printed.mock.calls.join()).toContain("The database is almost full");
      });

      it("answers when the log throws or never finishes", async () => {
        const logs = [
          () => {
            throw new Error("log is broken");
          },
          () => new Promise<void>(() => {}),
        ];
        for (const log of logs) {
          const response = await h.app({ ...OPTIONS, log }).fetch(new Request(`${ORIGIN}/health`));
          expect(response.status).toBe(200);
        }
      });
    });

    describe("glossary names", () => {
      const none = (number: number): Cell => fail(404, `bookshop/help has no release ${number}`);
      // Only an address that can be a glossary's asks for a key. Those have a route.
      const NAMES: [path: string, account: Cell, route?: string][] = [
        ["bookshop/help", BUNDLE, GLOSSARY],
        ["bookshop/help/releases/1", BUNDLE, RELEASE],
        ["bookshop/help/releases/42", none(42), RELEASE],
        ["bookshop/gone", NO_GLOSSARY("gone"), GLOSSARY],
        ["bookshop/gone/releases/1", NO_GLOSSARY("gone"), RELEASE],
        ["bookshop/releases/releases/1", NO_GLOSSARY("releases"), RELEASE],
        ["bookshop/help/releases/0", none(0), RELEASE],
        ["bookshop/help/releases/01", BUNDLE, RELEASE],
        ["bookshop/help/releases/1.0", NOT_FOUND],
        ["bookshop/help/releases/-1", NOT_FOUND],
        ["bookshop/help/releases/abc", NOT_FOUND],
        ["bookshop/help/releases", NOT_FOUND],
        ["bookshop/help/releases/", NOT_FOUND],
        ["bookshop/help/releases/1/", NOT_FOUND],
        ["bookshop/help.json", NOT_FOUND],
        ["bookshop/help@1", NOT_FOUND],
        ["bookshop/help%2Freleases%2F1", NOT_FOUND],
        ["bookshop%2Fhelp/releases", NOT_FOUND],
        ["bookshop/hel%2570", NOT_FOUND],
        ["bookshop/help%", NOT_FOUND],
        [`bookshop/${"a".repeat(101)}`, NOT_FOUND],
        [`${"a".repeat(101)}/help`, NOT_FOUND],
      ];
      it.each(NAMES)("%s", async (name, account, route = "other") => {
        const row: Row = { path: `/api/v1/glossaries/${name}`, route, GET: account };
        const block = route === "other" ? "anyone" : "machine";
        await compare(row, ["signedOut", "account", "admin"], (method, actor) => answerTo(block, row, method, actor), { methods: ["GET"] });
      });

      it("never records a download for HEAD, only that the key was used", async () => {
        await h.forget();
        const before = await h.db.all("SELECT COUNT(*) AS n FROM events");
        await h.db.batch([{ sql: "DELETE FROM source_delivery" }]);
        for (const path of ["/api/v1/glossaries/bookshop/default", "/api/v1/glossaries/bookshop/default/releases/1"]) {
          const head = await h.ask(app, { method: "HEAD", path, headers: headers.account });
          expect([head.status, head.text]).toEqual([200, ""]);
        }
        expect(await h.db.all("SELECT * FROM source_delivery")).toEqual([]);
        expect(await h.db.all("SELECT COUNT(*) AS n FROM events")).toEqual(before);
        expect(await h.db.all("SELECT id FROM credentials WHERE last_used_at IS NOT NULL")).toHaveLength(1);
        // The same request as GET does record one, so the check above could see it.
        const get = await h.ask(app, { path: "/api/v1/glossaries/bookshop/default", headers: headers.account });
        expect(get.status).toBe(200);
        expect(await h.db.all("SELECT fetched_release FROM source_delivery")).toEqual([{ fetched_release: 1 }]);
      });
    });

    it("says the same in what it sends back", async () => {
      await h.forget();
      const GLOBAL = { project: "shared", source: "all", locale: "global" };
      const dnt = (id: string, term: string) => ({ kind: "dnt", value: { id, scope: GLOBAL, term } });
      const tone = { id: "tone", ruleId: "tone", scope: GLOBAL, category: "tone", instruction: "Be warm.", send: "always" };
      const published = [
        { position: 1000001, entity: { kind: "rule", value: { ...tone, terms: [], pattern: "" } } },
        { position: 1000002, entity: dnt("d1", "Bookshop") },
      ];
      const draft = { ref: "dnt:d2", scope: GLOBAL, before: null, after: dnt("d2", "Draft"), by: ADMIN };
      const read = async (path: string, as = headers.admin) => (await h.ask(app, { path, headers: as })).body;

      expect(await read("/health", {})).toEqual({ status: "ok" });
      expect(await read("/ready", {})).toEqual({ status: "ready" });
      expect(await read("/api/v1/openapi.json", {})).toEqual(openapi);
      expect(await read("/api/auth/status")).toMatchObject({ error: "Not found" });
      expect((await h.ask(passkeyApp, { path: "/api/auth/status" })).body).toEqual({ setup: true });
      expect(await read("/api/glossary?layer=shared:all:global")).toMatchObject({
        publish: 1,
        layers: { "shared:all:global": { drafts: 1 } },
        entries: published,
        drafts: [draft],
      });
      expect(await read("/api/glossary/same?entry=dnt:d1&project=shared&locale=global")).toEqual({
        publish: 1,
        entries: [published[1]],
        drafts: [],
      });
      expect(await read("/api/rules/tone/overrides")).toEqual({ layers: ["shared:all:global"] });
      expect(await read("/api/drafts")).toEqual({
        layers: [{ scope: GLOBAL, by: [ADMIN], drafts: [["dnt:d2", expect.any(String)]], conflicts: [] }],
      });
      expect(await read("/api/drafts/dnt:d2")).toMatchObject({ draft, overrides: null });
      const styleRules = [{ category: "tone", instruction: "Be warm." }];
      const locale = { version: "1", doNotTranslate: ["Bookshop"], preferredTranslations: {}, styleRules };
      expect(await read("/api/v1/glossaries/bookshop/default", headers.account)).toEqual({
        project: "bookshop",
        source: "default",
        release: 1,
        locales: { "pt-PT": locale, "fr-FR": locale },
      });
      const file = await h.ask(app, { path: "/api/export?format=polystella-yaml&project=bookshop&locale=pt-PT", headers: headers.admin });
      expect(file.text).toBe(
        [
          "# bookshop release 1, pt-PT",
          '"version": "1"',
          '"doNotTranslate":',
          '  - "Bookshop"',
          '"preferredTranslations": {}',
          '"styleRules":',
          '  - "category": "tone"',
          '    "instruction": "Be warm."',
          "",
        ].join("\n"),
      );
    });

    describe("bodies", () => {
      const json = { "content-type": "application/json" };
      const bytes = (text: string) => new TextEncoder().encode(text);
      const NOT_JSON = fail(400, "The body is not valid JSON");
      const SEND_JSON = fail(415, "Send JSON");
      const NOT_AN_OBJECT = fail(400, "body must be an object");
      const BAD: [name: string, headers: Record<string, string>, body: string | Uint8Array<ArrayBuffer>, cell: Cell][] = [
        ["broken JSON", json, "{", NOT_JSON],
        ["an empty body", json, "", NOT_JSON],
        ["a list", json, "[]", NOT_AN_OBJECT],
        ["text/plain", { "content-type": "text/plain" }, "{}", SEND_JSON],
        // Bytes, because a string body would bring a content type of its own.
        ["no content type", {}, bytes("{}"), SEND_JSON],
      ];
      // Any content type that starts like JSON's passes.
      const GOOD = ["application/json; charset=utf-8", "Application/JSON", "application/jsonp"];

      const READING = [
        ...SIGNED_IN.filter((row) => row.POST).map((row) => [row.path, "signedIn", row] as const),
        ["/api/v1/requests", "machine", MACHINE[0] as Row] as const,
      ];

      it.each(READING)("POST %s", async (path, block, row) => {
        const actor = block === "machine" ? "account" : "admin";
        const got: string[] = [];
        const want: string[] = [];
        const asked = requestFor("POST", path, {}).path;
        const send = async (
          name: string,
          contentType: Record<string, string>,
          body: Sent["body"],
          who: Actor,
          expected: string,
          to = asked,
        ) => {
          await h.forget();
          const sent = { method: "POST", path: to, headers: { ...headers[who], ...contentType }, body };
          got.push(`${name} ${who}: ${(await h.ask(app, sent)).line}`);
          want.push(`${name} ${who}: ${expected}`);
        };
        for (const [name, contentType, body, cell] of BAD) {
          await send(name, contentType, body, actor, answerTo(block, { ...row, POST: cell }, "POST", actor));
          await send(name, contentType, body, "signedOut", answerTo(block, row, "POST", "signedOut"));
        }
        // The body is refused before a page from before an update is told to reload.
        const broken = answerTo(block, { ...row, POST: NOT_JSON }, "POST", actor);
        await send("broken JSON, without ?answer", json, "{", actor, broken, path);
        for (const contentType of GOOD) {
          await send(contentType, { "content-type": contentType }, "{}", actor, answerTo(block, row, "POST", actor));
        }
        expect(got).toEqual(want);
      });

      it("POST /api/v1/translate refuses a bad body with a translation code, except for the content type", async () => {
        const coded = (cell: Cell, code: string): Cell => ({ says: `${cell.says} [${code}]`, log: `translation=${code}` });
        const row = MACHINE[2] as Row;
        const got: string[] = [];
        const want: string[] = [];
        for (const [name, contentType, body, cell] of BAD) {
          await h.forget();
          const sent = { method: "POST", path: row.path, headers: { ...headers.account, ...contentType }, body };
          got.push(`${name}: ${(await h.ask(app, sent)).line}`);
          const refused = cell === SEND_JSON ? cell : coded(cell, "INVALID_REQUEST");
          want.push(`${name}: ${answerTo("machine", { ...row, POST: refused }, "POST", "account")}`);
        }
        expect(got).toEqual(want);
      });

      it("POST /api/v1/requests/abc/withdraw reads no body", async () => {
        const row = MACHINE[1] as Row;
        const { path } = row;
        await h.forget();
        const sent = { method: "POST", path, headers: { ...headers.account, "content-type": "text/plain" }, body: "{" };
        expect((await h.ask(app, sent)).line).toBe(answerTo("machine", row, "POST", "account"));
      });

      /** More than any body may hold, a megabyte at a time, counting what was read. */
      function endless() {
        const read = { megabytes: 0 };
        const body = new ReadableStream<Uint8Array>({
          pull: (stream) => {
            read.megabytes += 1;
            stream.enqueue(new Uint8Array(1024 * 1024).fill(32));
          },
        });
        return { body, read };
      }
      const TOO_LARGE = fail(413, `The request has more than ${MAX_BODY_BYTES} bytes. Send less at a time`);
      const passkeyRow: Row = { path: "/api/auth/sign-in/options" };
      const OVERSIZED: [path: string, block: Block, row: Row, actor: Actor, passkey: boolean][] = [
        ["/api/drafts", "signedIn", { path: "/api/drafts" }, "admin", false],
        ["/api/v1/requests", "machine", { path: "/api/v1/requests" }, "account", false],
        ["/api/auth/sign-in/options", "anyone", passkeyRow, "signedOut", true],
      ];
      it.each(OVERSIZED)("stops an oversized body to %s with 413", async (path, block, row, actor, passkey) => {
        await h.forget();
        const { body, read } = endless();
        const sent = { method: "POST", path, headers: { ...headers[actor], ...json }, body };
        const answer = await h.ask(passkey ? passkeyApp : app, sent);
        expect(answer.line).toBe(answerTo(block, { ...row, POST: TOO_LARGE }, "POST", actor));
        expect(read.megabytes).toBeLessThan(20);
      });

      it("takes a body of exactly the limit, and not one byte more", async () => {
        const row: Row = { path: "/api/drafts" };
        for (const [bytes, cell] of [
          [MAX_BODY_BYTES, NO_ITEMS],
          [MAX_BODY_BYTES + 1, TOO_LARGE],
        ] as const) {
          await h.forget();
          const sent = { ...requestFor("POST", row.path, headers.admin), body: "{}".padEnd(bytes) };
          expect((await h.ask(app, sent)).line).toBe(answerTo("signedIn", { ...row, POST: cell }, "POST", "admin"));
        }
      });

      it("holds a translation request to its own byte limit", async () => {
        await h.forget();
        const small = h.app({ ...OPTIONS, translationLimits: { bytes: 100 } });
        const sent = { method: "POST", path: "/api/v1/translate", headers: { ...headers.account, ...json }, body: " ".repeat(101) };
        const refused: Cell = {
          ...fail(413, "The request has more than 100 bytes. Send less at a time", "REQUEST_TOO_LARGE"),
          log: "translation=REQUEST_TOO_LARGE",
        };
        expect((await h.ask(small, sent)).line).toBe(answerTo("machine", { path: "/api/v1/translate", POST: refused }, "POST", "account"));
      });

      it("reads no body from someone signed out", async () => {
        const { body, read } = endless();
        const answer = await h.ask(app, { method: "POST", path: "/api/drafts", headers: json, body });
        expect(answer.line).toBe(line(SIGN_IN, "/api/drafts"));
        expect(read.megabytes).toBeLessThan(3);
      });

      it.each([
        ["/api/nope", 404],
        ["/api/overview", 405],
        ["/api/v1/glossaries/bookshop/default", 405],
      ])("reads no body that no route takes: %s", async (path, status) => {
        for (const who of [headers.admin, headers.account]) {
          const { body, read } = endless();
          expect((await h.ask(app, { method: "POST", path, headers: { ...who, ...json }, body })).status).toBe(status);
          expect(read.megabytes).toBeLessThan(3);
        }
      });

      it("asks who sent a request before looking at its declared size", async () => {
        const declared = { ...json, "content-length": String(MAX_BODY_BYTES + 1) };
        const sent = { method: "POST", path: "/api/drafts", headers: declared, body: "{}" };
        expect((await h.ask(app, sent)).line).toBe(line(SIGN_IN, "/api/drafts"));
      });

      // The content type is what keeps another site's form from posting with the sign-in cookie.
      it.each(["register/options", "register/verify", "sign-in/options", "sign-in/verify", "sign-out", "links", "revoke"])(
        "POST /api/auth/%s takes only JSON",
        async (name) => {
          await signIn();
          const path = `/api/auth/${name}`;
          const sent = { method: "POST", path, headers: { ...cookies.admin, "content-type": "text/plain" }, body: "{}" };
          const writes = name === "links" || name === "revoke" ? ["+people"] : [];
          expect((await h.ask(passkeyApp, sent)).line).toBe(line(SEND_JSON, path, { writes }));
        },
      );
    });

    describe("storage down", () => {
      const down = (): Promise<never> => Promise.reject(new Error("storage is down"));
      const snapshots = { put: down, get: down };
      const SOME = ["signedOut", "wrongKey", "account", "admin"] as const;
      /** What needs no storage: two public routes, and whatever no route takes. */
      const isPublic = (row: Row, method: Method) => !cellOf(row, method) || row.path === "/health" || row.path === "/api/v1/openapi.json";
      const isReady = (row: Row, method: Method) => row.path === "/ready" && cellOf(row, method) !== undefined;

      it.each(ALL_ROWS)("from the start: %s (%s)", async (_path, block, row) => {
        await compare(
          row,
          SOME,
          (method, actor) => {
            if (isPublic(row, method)) return answerTo(block, row, method, actor);
            return line(isReady(row, method) ? NOT_READY : BROKE, routeOf(row));
          },
          // A new app each time, so none has migrated.
          {
            on: { fetch: (request) => h.app({ ...OPTIONS, db: h.recording({ all: down, batch: down }), snapshots }).fetch(request) },
            before: async () => {},
          },
        );
      });

      it.each(ALL_ROWS)("gone after the app started: %s (%s)", async (_path, block, row) => {
        let gone = false;
        const started = h.app({
          ...OPTIONS,
          db: h.recording({ all: (sql, p) => (gone ? down() : h.db.all(sql, p)), batch: (s) => (gone ? down() : h.db.batch(s)) }),
          snapshots,
        });
        // Any route that needs the database migrates it, once.
        await h.ask(started, { path: "/ready" });
        gone = true;
        // Only what has to look someone up breaks: a person on workspace routes, a key on service account routes.
        const needsDatabase = (actor: Actor) =>
          block === "signedIn" ? actor === "admin" : block === "machine" && (actor === "wrongKey" || actor === "account");
        await compare(
          row,
          SOME,
          (method, actor) => {
            if (isReady(row, method)) return line(NOT_READY, routeOf(row));
            return needsDatabase(actor) && !isPublic(row, method) ? line(BROKE, routeOf(row)) : answerTo(block, row, method, actor);
          },
          { on: started, before: async () => {} },
        );
      });

      it.each(ALL_ROWS)("only the snapshot store: %s (%s)", async (_path, block, row) => {
        await compare(
          row,
          SOME,
          (method, actor) => {
            if (isReady(row, method)) return line(NOT_READY, routeOf(row));
            // Only a download reads a snapshot here, and a HEAD for one.
            if (row.GET === BUNDLE && cellOf(row, method) && actor === "account")
              return line(BROKE, routeOf(row), { writes: ["~credentials"], account: true });
            return answerTo(block, row, method, actor);
          },
          { on: h.app({ ...OPTIONS, snapshots }) },
        );
      });
    });

    describe("storage down with passkey sign-in", () => {
      const down = (): Promise<never> => Promise.reject(new Error("storage is down"));
      const NAMES = ["status", "register/options", "register/verify", "sign-in/options", "sign-in/verify", "sign-out", "links", "revoke"];

      /** With the database gone later, a request fails only where it has to read or write it. */
      function lost(name: string, actor: Actor): Cell {
        if (name === "status" || name === "sign-in/options") return BROKE;
        if (name === "sign-out") return actor === "admin" ? { ...BROKE, writes: ["-sessions"] } : signedOutCookie;
        if (name === "links" || name === "revoke") return actor === "admin" ? BROKE : SIGN_IN;
        return PASSKEY.find((row) => row.path === `/api/auth/${name}`)?.POST ?? NOT_FOUND;
      }

      it.each(NAMES)("from the start and after: /api/auth/%s", async (name) => {
        const row = ALL_PASSKEY.find(({ path }) => path === `/api/auth/${name}`) as Row;
        let gone = true;
        const on = h.app({
          ...OPTIONS,
          identity: host.passkeys({ origin: ORIGIN }),
          db: h.recording({ all: (sql, p) => (gone ? down() : h.db.all(sql, p)), batch: (s) => (gone ? down() : h.db.batch(s)) }),
        });
        const options = { on, as: cookies, before: async () => {} };
        const answer = (method: Method, cell: Cell) => line(cellOf(row, method) ? cell : refusal(row), routeOf(row));
        await compare(row, ["signedOut", "admin"], (method) => answer(method, BROKE), options);
        gone = false;
        await signIn();
        await h.ask(on, { path: "/ready" });
        gone = true;
        await compare(row, ["signedOut", "admin"], (method, actor) => answer(method, lost(name, actor)), options);
      });
    });

    describe("with passkey sign-in", () => {
      const PEOPLE = ["signedOut", "wrongKey", "account", "admin", "noGrants"] as const;

      const check = (row: Row, expected: (method: Method, actor: Actor) => string) =>
        compare(row, PEOPLE, expected, { on: passkeyApp, as: cookies, before: signIn });

      it.each(PASSKEY.map((row) => [row.path, row] as const))("%s", async (_path, row) => {
        await check(row, (method, actor) => answerTo("anyone", row, method, actor));
      });

      it("/api/auth/sign-out", async () => {
        const row = { path: "/api/auth/sign-out", POST: signedOutCookie };
        await check(row, (method, actor) =>
          method === "POST"
            ? line(signedOutCookie, row.path, { writes: isPerson(actor) ? ["-sessions"] : [] })
            : answerTo("anyone", row, method, actor),
        );
      });

      it.each([
        ["/api/auth/links", EMAIL_NEEDED],
        ["/api/auth/revoke", fail(403, "Only admins can remove access")],
      ])("%s", async (path, refused) => {
        const row: Row = { path, POST: EMAIL_NEEDED, noGrants: { POST: refused } };
        await check(row, (method, actor) => answerTo("signedIn", row, method, actor));
      });

      it("takes the session cookie, and no other sign-in, on workspace and service account routes", async () => {
        const workspace = OVERVIEW_ROW;
        await check(workspace, (method, actor) => answerTo("signedIn", workspace, method, actor));
        const requests = MACHINE[0] as Row;
        await check(requests, (method, actor) => answerTo("machine", requests, method, actor));
        await h.forget();
        for (const header of [{ "x-test-person": ADMIN }, { "x-test-machine": SUBJECT }]) {
          expect((await h.ask(passkeyApp, { path: "/api/overview", headers: header })).line).toBe(line(SIGN_IN, "/api/overview"));
          const glossary = { path: "/api/v1/glossaries/bookshop/default", headers: header };
          expect((await h.ask(passkeyApp, glossary)).line).toBe(line(NO_KEY, GLOSSARY));
        }
      });
    });
  });
}
