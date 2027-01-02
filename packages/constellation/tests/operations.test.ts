import { Validator } from "@seriousme/openapi-schema-validator";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";

import openapi from "../openapi.json" with { type: "json" };
import type { Person } from "../src/model.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { MAX_BODY_BYTES } from "../src/server/http.js";
import { WORKSPACE, openapiDocument } from "../src/server/openapi.js";
import { OPERATIONS } from "../src/server/operations/index.js";
import { type Operation, type Route, defineOperation } from "../src/server/operations/operation.js";
import { TRANSLATION_STATUS } from "../src/server/operations/translate.js";
import { DEFAULT_TRANSLATION_LIMITS, callTimes } from "../src/translation/limits.js";
import { routesOf, withRoutes } from "./routes-of.js";
import { ROUTE_PATHS } from "./scenarios/request-log.js";
import { type Sent, harness } from "./scenarios/route-harness.js";

// How the routes answer on both hosts, HEAD and storage that is down included, is in tests/scenarios/route-table.ts.

const host = (create: typeof createConstellation) =>
  harness({
    createConstellation: create,
    passkeys: () => {
      throw new Error("no passkeys here");
    },
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
  });

const ADDRESSES = new Map(ROUTE_PATHS);
const JSON_TYPE = { "content-type": "application/json" };
const ADMIN = { "x-test-person": "inger@example.com" };

/** A request that reaches a route, a POST with `{}` as its body. */
const requestTo = ({ method, path }: Route, headers: Record<string, string>, body: Sent["body"] = "{}"): Sent => ({
  method,
  path: String(ADDRESSES.get(path)),
  ...(method === "GET" ? { headers } : { headers: { ...JSON_TYPE, ...headers }, body }),
});

const operationOf = (id: string) => OPERATIONS.find((operation) => operation.id === id) as Operation;

/** An app with a model, whose every operation went through `change`. */
async function changedApp(change: (operation: Operation) => unknown) {
  vi.resetModules();
  vi.doMock("../src/server/operations/index.js", () => ({ OPERATIONS: OPERATIONS.map(change) }));
  const h = host((await import("../src/server/handler.js")).createConstellation);
  const app = h.app({
    models: { available: [{ id: "alpha" }] },
    translator: (modelId) => ({ modelId, translate: () => Promise.reject(new Error("no model is called here")) }),
  });
  // Seeded by another app: a changed definition can take the address of a request that seeding sends.
  const { key } = await h.seed(host(createConstellation).app({ db: h.db, snapshots: h.snapshots }));
  return { h, app, account: { authorization: `Bearer ${key}` } };
}

/** What every route answers a signed-out caller, a service account and an admin once `change` has changed every definition. */
async function answersWith(change: (route: Route) => unknown): Promise<string[]> {
  const h = host(await withRoutes(change));
  // Another app fills the storage, because the changed one may let nobody in.
  const { key } = await h.seed(host(createConstellation).app({ db: h.db, snapshots: h.snapshots }));
  const app = h.app();
  const callers = { signedOut: {}, account: { authorization: `Bearer ${key}` }, admin: ADMIN };
  const lines: string[] = [];
  for (const route of await routesOf({ identity: async () => null })) {
    for (const [caller, headers] of Object.entries(callers)) {
      await h.forget();
      lines.push(`${route.method} ${route.path} ${caller}: ${(await h.ask(app, requestTo(route, headers))).line}`);
    }
  }
  return lines;
}

afterEach(() => {
  vi.doUnmock("../src/server/operations/index.js");
  vi.resetModules();
});

describe("route definitions", () => {
  it("each have a sign-in rule, and an operation an id of its own", async () => {
    expect(new Set(OPERATIONS.map(({ id }) => id)).size).toBe(OPERATIONS.length);
    for (const { path, signIn } of await routesOf()) {
      expect(["none", "person", "serviceAccount"], path).toContain(signIn);
      // A name is a whole part, which is all the router can read.
      expect(path).toMatch(/^(\/([a-z0-9.-]+|\{\w+\}))+$/);
    }
  });

  it("are the only one for their method and path, whatever the names in it are called", async () => {
    const addresses = (await routesOf()).map(({ method, path }) => `${method} ${path.replace(/\{\w+\}/g, "{}")}`);
    expect(addresses.filter((address, i) => addresses.indexOf(address) !== i)).toEqual([]);
  });

  it("don't compile without a sign-in rule, or without saying what a name in the path may be", () => {
    const rest = { id: "x", summary: "x", method: "GET", audience: "public", answers: {}, handle: async () => new Response() } as const;
    // @ts-expect-error no signIn
    defineOperation({ ...rest, path: "/health", params: {} });
    // @ts-expect-error `rule` has no pattern
    defineOperation({ ...rest, path: "/api/rules/{rule}/overrides", params: {}, signIn: "person" });
    const forPeople = async ({ me }: { me: Person }) => Response.json(me);
    defineOperation({ ...rest, path: "/health", params: {}, signIn: "person", handle: forPeople });
    // @ts-expect-error nobody has to sign in, so there may be no `me`
    defineOperation({ ...rest, path: "/health", params: {}, signIn: "none", handle: forPeople });
    // @ts-expect-error a POST has to say whether it takes a body
    defineOperation({ ...rest, method: "POST", path: "/x", params: {}, signIn: "person" });
  });

  it("don't compile as a POST that doesn't say what it reads, or with a time limit that nothing enforces", () => {
    const rest = { id: "x", summary: "x", path: "/x", params: {}, audience: "undocumented", answers: {} } as const;
    const handle = async () => new Response();
    defineOperation({ ...rest, method: "POST", body: "none", signIn: "person", handle });
    // @ts-expect-error no body
    defineOperation({ ...rest, method: "POST", signIn: "person", handle });
    // @ts-expect-error the document can't say what it takes
    defineOperation({ ...rest, method: "POST", body: {}, signIn: "person", handle });
    // @ts-expect-error a GET has none
    defineOperation({ ...rest, method: "GET", body: { schema: z.object({}) }, signIn: "person", handle });
    // @ts-expect-error only service accounts have one
    defineOperation({ ...rest, method: "GET", timed: true, signIn: "person", handle });
  });

  it.each([
    ["none", ["signedOut", "account", "admin"]],
    ["person", ["admin"]],
    ["serviceAccount", ["account"]],
    // Doesn't compile, and still reaches no handler.
    [undefined, []],
  ])("run only for whom their sign-in rule lets in, whatever their path: %s", async (signIn, letIn) => {
    const answers = await answersWith((route) => ({ ...route, signIn, handle: async () => Response.json({}, { status: 299 }) }));
    const routes = [...new Set(answers.map((line) => line.split(" ").slice(0, 2).join(" ")))];
    expect(routes.length).toBeGreaterThan(30);
    expect(answers).toHaveLength(routes.length * 3);
    const ran = answers.filter((line) => line.includes(": 299 ")).map((line) => line.split(":")[0]);
    // Translation is off in this app, which its own check says before the handler runs.
    const offered = routes.filter((route) => route !== "POST /api/v1/translate");
    expect(ran).toEqual(offered.flatMap((route) => letIn.map((caller) => `${route} ${caller}`)));
  });

  it("give the same access whatever their audience", async () => {
    const usual = await answersWith((route) => route);
    expect(usual.filter((line) => line.includes(": 200 "))).not.toHaveLength(0);
    for (const audience of ["public", "workspace", "undocumented"])
      expect(await answersWith((route) => ("audience" in route ? { ...route, audience } : route)), audience).toEqual(usual);
  });

  it("hand their handler the request itself", async () => {
    const handed: Request[] = [];
    const create = await withRoutes((route) => ({
      ...route,
      handle: async ({ request }: { request: Request }) => (handed.push(request), new Response()),
    }));
    const app = create({ db: sqlite(), snapshots: memorySnapshots(), admins: ["a@b.c"], identity: async () => ({ email: "a@b.c" }) });
    for (const path of ["/health", "/api/rules/tone/overrides"]) {
      const request = new Request(`https://constellation.test${path}`);
      await app.fetch(request);
      expect(handed.at(-1)).toBe(request);
    }
  });

  describe("for service accounts", () => {
    const ID = "createServiceAccountRequest";

    /** `ID` alone, timed or not, with a handler that only notes when the app started on it. */
    async function one(timed?: true, definition: object = {}) {
      const started: number[] = [];
      const changed = await changedApp((operation) =>
        operation.id === ID
          ? {
              ...operation,
              timed,
              ...definition,
              handle: async ({ startedAt }: { startedAt: number }) => (started.push(startedAt), Response.json({}, { status: 299 })),
            }
          : operation,
      );
      return { ...changed, started, sent: requestTo(operationOf(ID), changed.account) };
    }

    it.each(["sign-in", "the body"])("that are timed answer without waiting for %s, and never reach their handler", async (hangs) => {
      const { h, started, sent } = await one(true);
      const { stopAt } = callTimes(0, DEFAULT_TRANSLATION_LIMITS);
      for (const [leaves, expected] of [
        [false, [504, "DEADLINE_EXCEEDED"]],
        [true, [499, "CANCELLED"]],
      ] as const) {
        let reached: () => void = () => undefined;
        const waiting = new Promise<void>((done) => (reached = done));
        const hang = () => (reached(), new Promise<never>(() => undefined));
        const app = h.app({ identity: hang });
        const body = new ReadableStream<Uint8Array>({ pull: hang }, { highWaterMark: 0 });
        const caller = new AbortController();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          const asked = h.ask(app, {
            ...sent,
            ...(hangs === "sign-in" ? { headers: JSON_TYPE } : { body }),
            signal: caller.signal,
          });
          await waiting;
          if (leaves) caller.abort();
          else await vi.advanceTimersByTimeAsync(stopAt);
          const answer = await asked;
          expect([answer.status, answer.body.code]).toEqual(expected);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      }
      expect(started).toEqual([]);
    });

    it("that are timed do nothing more when the caller left before they knew whether they are offered", async () => {
      let offer: () => void = () => undefined;
      const offered = new Promise<void>((done) => (offer = done));
      const caller = new AbortController();
      const limitAsked = vi.fn(() => 100);
      const { h, app, started, sent } = await one(true, {
        assertOffered: () => (caller.abort(), offered),
        body: { schema: z.object({}), maxBytes: limitAsked },
      });
      expect((await h.ask(app, { ...sent, signal: caller.signal })).status).toBe(499);
      offer();
      await new Promise((done) => setTimeout(done, 0));
      expect(limitAsked).not.toHaveBeenCalled();
      expect(started).toEqual([]);
    });

    it.each([true, undefined] as const)("get the time the app started on them, before the migration, timed or not: %s", async (timed) => {
      const { h, started, sent } = await one(timed);
      let migrating = 0;
      const tick = (sql: string) => {
        if (sql.includes("schema_version") && migrating++ === 0) vi.setSystemTime(Date.now() + 1000);
      };
      const app = h.app({
        db: {
          all: (sql, params) => (tick(sql), h.db.all(sql, params)),
          batch: (statements) => (statements.forEach(({ sql }) => tick(sql)), h.db.batch(statements)),
        },
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const began = Date.now();
        expect((await h.ask(app, sent)).status).toBe(299);
        expect(started).toEqual([began]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("answer a translation error from any handler with its code, status and Retry-After", async () => {
      let retryAfterSeconds: number | undefined;
      const { h, app, account } = await changedApp((operation) => ({
        ...operation,
        handle: async () => {
          // The class of the app that was just loaded, not of an earlier one.
          const { TranslationRequestError } = await import("../src/translation/request.js");
          throw new TranslationRequestError("REQUEST_IN_PROGRESS", "Still running", retryAfterSeconds ? { retryAfterSeconds } : {});
        },
      }));
      const operations = OPERATIONS.filter(({ signIn }) => signIn === "serviceAccount");
      expect(operations.length).toBeGreaterThan(1);
      for (const operation of operations) {
        for (const seconds of [7, undefined]) {
          retryAfterSeconds = seconds;
          const { status, body, headers } = await h.ask(app, requestTo(operation, account));
          expect([status, body.error, body.code, headers.get("retry-after")], operation.id).toEqual([
            TRANSLATION_STATUS.REQUEST_IN_PROGRESS,
            "Still running",
            "REQUEST_IN_PROGRESS",
            seconds ? "7" : null,
          ]);
          expect(h.records.at(-1)?.translation, operation.id).toEqual({ code: "REQUEST_IN_PROGRESS" });
        }
      }
    });
  });

  describe("that take a body", () => {
    const LET_IN = { none: "signedOut", person: "admin", serviceAccount: "account" } as const;
    /** Every operation as a POST that takes a body, with the sign-in rule `signIn`. */
    const posts = async (signIn: keyof typeof LET_IN, definition: object = {}) => {
      const handed: unknown[] = [];
      const { h, app, account } = await changedApp((operation) => ({
        ...operation,
        timed: undefined,
        assertOffered: undefined,
        needsPasskeys: undefined,
        ...{ method: "POST", signIn, body: { schema: z.object({}) } },
        ...definition,
        handle: async ({ body }: { body: unknown }) => (handed.push(body), Response.json({}, { status: 299 })),
      }));
      const callers = { signedOut: {}, account, admin: ADMIN };
      const send = (id: string, caller: keyof typeof callers, body: Sent["body"], headers: Record<string, string> = JSON_TYPE) =>
        h.ask(app, {
          method: "POST",
          path: String(ADDRESSES.get(operationOf(id).path)),
          headers: { ...headers, ...callers[caller] },
          body,
        });
      return { handed, send };
    };
    /** A body that counts how often it is asked for more. */
    const watched = () => {
      const asked = { times: 0 };
      const pull = (stream: ReadableStreamDefaultController<Uint8Array>) => {
        asked.times += 1;
        stream.enqueue(new TextEncoder().encode("{}"));
        stream.close();
      };
      return { asked, body: new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }) };
    };

    it.each(["none", "person", "serviceAccount"] as const)("get it checked after sign-in and before their handler: %s", async (signIn) => {
      const { handed, send } = await posts(signIn);
      const caller = LET_IN[signIn];
      for (const { id } of OPERATIONS) {
        expect((await send(id, caller, "{")).body.error, id).toBe("The body is not valid JSON");
        expect((await send(id, caller, "[]")).body.error, id).toBe("body must be an object");
        expect((await send(id, caller, "{}", { "content-type": "text/plain" })).status, id).toBe(415);
        expect(handed, id).toEqual([]);
        for (const other of ["signedOut", "account", "admin"] as const) {
          if (signIn === "none" || other === caller) continue;
          const { asked, body } = watched();
          expect((await send(id, other, body)).status, `${id} ${other}`).toBe(401);
          expect(asked.times, `${id} ${other}`).toBe(0);
        }
        expect((await send(id, caller, '{"a":1}')).status, id).toBe(299);
        expect(handed.splice(0), id).toEqual([{ a: 1 }]);
      }
    });

    it("leave it unread when they say so, whatever its type", async () => {
      const { handed, send } = await posts("serviceAccount", { body: "none" });
      const { asked, body } = watched();
      expect((await send("translate", "account", body, { "content-type": "text/plain" })).status).toBe(299);
      expect([asked.times, handed]).toEqual([0, [{}]]);
    });

    it("never reach their handler when a definition forgets to say what they read", async () => {
      const { handed, send } = await posts("serviceAccount", { body: undefined });
      expect([(await send("translate", "account", "{}")).status, handed]).toEqual([500, []]);
    });

    it.each(["none", "person", "serviceAccount"] as const)("hold it to their own limit, with a code: %s", async (signIn) => {
      const limited = { schema: z.object({}), maxBytes: () => 10 };
      for (const tooHigh of [MAX_BODY_BYTES * 2, Number.NaN]) {
        const { send, handed } = await posts(signIn, { body: { ...limited, maxBytes: () => tooHigh } });
        expect((await send("translate", LET_IN[signIn], "{}".padEnd(MAX_BODY_BYTES + 1))).status).toBe(413);
        expect(handed).toEqual([]);
      }
      const large = `{"a":"${"x".repeat(10)}"}`;
      const plain = await posts(signIn, { body: limited });
      const coded = await posts(signIn, { body: { ...limited, coded: true } });
      const said = async ({ send }: typeof plain, body: string) => {
        const answer = await send("translate", LET_IN[signIn], body);
        return [answer.status, answer.body.code];
      };
      const codes = [
        [413, "REQUEST_TOO_LARGE"],
        [400, "INVALID_REQUEST"],
      ];
      expect([await said(plain, large), await said(plain, "{")]).toEqual(codes);
      expect([await said(coded, large), await said(coded, "{")]).toEqual(codes);
      expect([...plain.handed, ...coded.handed]).toEqual([]);
    });

    it("are refused after sign-in and before the body is read where the installation doesn't offer them", async () => {
      const refuse = () => Promise.reject(new Error("not here"));
      const { handed, send } = await posts("serviceAccount", { assertOffered: refuse });
      const { asked, body } = watched();
      expect((await send("translate", "signedOut", "{}")).status).toBe(401);
      expect((await send("translate", "account", body)).line).toContain("500 ");
      expect([asked.times, handed]).toEqual([0, []]);
    });
  });
});

describe("what operations say they answer", () => {
  it("is in openapi.json for the public ones, and nowhere yet for the others", () => {
    const inDocument = Object.entries(openapi.paths as Record<string, Record<string, { operationId: string }>>).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, { operationId }]) => `${operationId}: ${method.toUpperCase()} ${path}`),
    );
    const defined = (audience: Operation["audience"]) =>
      OPERATIONS.filter((operation) => operation.audience === audience).map(({ id, method, path }) => `${id}: ${method} ${path}`);
    expect(inDocument).toEqual(defined("public"));
    expect(defined("workspace")).toEqual([
      "getWorkspace: GET /api/workspace",
      "getOverview: GET /api/overview",
      "getGlossary: GET /api/glossary",
      "getSameText: GET /api/glossary/same",
      "exportGlossary: GET /api/export",
      "importEntries: POST /api/import",
      "keepFlagged: POST /api/reviews/keep",
      "getRuleOverrides: GET /api/rules/{rule}/overrides",
      "getDraftList: GET /api/drafts",
      "getDraft: GET /api/drafts/{ref}",
      "saveDrafts: POST /api/drafts",
      "discardDrafts: POST /api/drafts/discard",
      "getDraftHeadlines: POST /api/drafts/headlines",
      "preview: POST /api/preview",
      "publish: POST /api/publish",
      "pinRelease: POST /api/projects/{project}/pin",
      "getRequest: GET /api/requests/{id}",
      "askApproval: POST /api/requests",
      "approveRequest: POST /api/requests/{id}/approve",
      "returnRequest: POST /api/requests/{id}/return",
      "withdrawRequest: POST /api/requests/{id}/withdraw",
      "saveModelSettings: POST /api/model-settings",
      "saveModelPrice: POST /api/model-prices",
      "refreshModelPrices: POST /api/model-prices/refresh",
      "savePerson: POST /api/people",
      "createServiceAccount: POST /api/service-accounts",
      "updateServiceAccount: POST /api/service-accounts/{id}",
      "addServiceAccountKey: POST /api/service-accounts/{id}/keys",
      "linkMachineIdentity: POST /api/service-accounts/{id}/identities",
      "revokeCredential: POST /api/service-accounts/{id}/credentials/{credential}/revoke",
      "getSignInStatus: GET /api/auth/status",
      "startRegistration: POST /api/auth/register/options",
      "register: POST /api/auth/register/verify",
      "startSignIn: POST /api/auth/sign-in/options",
      "signIn: POST /api/auth/sign-in/verify",
      "signOut: POST /api/auth/sign-out",
      "makeSignInLink: POST /api/auth/links",
      "removeAccess: POST /api/auth/revoke",
    ]);
    // Whether the two requests join the public document is still to be decided. One that does leaves this list.
    expect(defined("undocumented")).toEqual([
      "createServiceAccountRequest: POST /api/v1/requests",
      "withdrawServiceAccountRequest: POST /api/v1/requests/{id}/withdraw",
      "getOpenApiDocument: GET /api/v1/openapi.json",
    ]);
  });

  it("covers every route an app can have, and only those that need passkeys go without them", async () => {
    const named = (routes: readonly Route[]) => routes.map(({ method, path }) => `${method} ${path}`);
    expect(named(await routesOf())).toEqual(named(OPERATIONS));
    const withoutPasskeys = named(await routesOf({ identity: async () => null }));
    expect(named(OPERATIONS).filter((name) => !withoutPasskeys.includes(name))).toEqual(
      named(OPERATIONS).filter((name) => name.includes(" /api/auth/")),
    );
    for (const { id, needsPasskeys, answers } of OPERATIONS) expect(404 in answers || !needsPasskeys, id).toBe(true);
  });

  it("is documented for the operations asked for and no others, with only the schemas they use", () => {
    const { paths, components } = openapiDocument(OPERATIONS.filter(({ id }) => id === "getHealth" || id === "getReadiness"));
    expect(Object.keys(paths)).toEqual(["/health", "/ready"]);
    expect(Object.keys(components.schemas)).toEqual(["ErrorAnswer"]);
  });

  it("is built anew each time, so that one document's schemas never reach or miss another", () => {
    const health = OPERATIONS.filter(({ id }) => id === "getHealth" || id === "getReadiness");
    const all = openapiDocument(OPERATIONS);
    const before = JSON.stringify(all);
    expect(Object.keys(openapiDocument(health).components.schemas)).toEqual(["ErrorAnswer"]);
    expect(JSON.stringify(openapiDocument(OPERATIONS))).toBe(before);
    expect(JSON.stringify(all)).toBe(before);
  });

  it("stays a valid document with every operation, and with two methods on one path", async () => {
    const create = operationOf("createServiceAccountRequest");
    const list = { ...create, id: "listRequests", method: "GET", body: undefined } as Operation;
    // Both documents' ways to sign in, since this one lists the operations of both.
    const securitySchemes = { ...openapi.components.securitySchemes, ...WORKSPACE.securitySchemes };
    const document = openapiDocument([...OPERATIONS, list], { ...WORKSPACE, securitySchemes });
    const named = Object.values(document.paths).flatMap((methods) =>
      Object.values(methods as Record<string, { security: object[] }>).flatMap(({ security }) => security.flatMap(Object.keys)),
    );
    expect(Object.keys(document.components.securitySchemes)).toEqual(expect.arrayContaining(named));
    expect(Object.keys(document.paths["/api/v1/requests"] ?? {})).toEqual(["post", "get"]);
    const validator = new Validator();
    expect(await validator.validate(structuredClone(document))).toEqual({ valid: true });
    expect(() => validator.resolveRefs()).not.toThrow();
    expect(JSON.stringify(document)).not.toContain("$defs");
  });

  it("refuses two different schemas with one name", () => {
    const answer = (schema: z.ZodType) => ({ description: "A job.", schema: schema.meta({ id: "Job" }) });
    const document = (schema: z.ZodType) => () => {
      const answers = { 200: answer(z.object({ id: z.string() })), 404: answer(schema) };
      return openapiDocument([{ ...operationOf("getHealth"), answers }]);
    };
    expect(document(z.object({ id: z.string() }))).not.toThrow();
    expect(document(z.object({ id: z.number() }))).toThrow("Two different schemas have the id Job");
  });

  it("keeps a field whose name is a word of JSON Schema", () => {
    const fields = z.object({ propertyNames: z.string(), items: z.literal(false), description: z.string(), minimum: z.int() });
    const answers = { 200: { description: "Odd names.", schema: fields.meta({ id: "Odd" }) } };
    const { components } = openapiDocument([{ ...operationOf("getHealth"), answers }]);
    expect(components.schemas.Odd).toEqual({
      type: "object",
      properties: {
        propertyNames: { type: "string" },
        items: { type: "boolean", const: false },
        description: { type: "string" },
        minimum: { type: "integer" },
      },
      required: ["propertyNames", "items", "description", "minimum"],
    });
  });

  // The public ones are checked against openapi.json wherever a scenario runs `conforming`.
  it("is what the app really answers, for those in no served document", async () => {
    const h = host(createConstellation);
    const app = h.app();
    const { key } = await h.seed(app);
    const account = { ...JSON_TYPE, authorization: `Bearer ${key}` };
    const scope = { project: "bookshop", source: "all", locale: "pt-PT" };
    const items = [{ after: { kind: "dnt", value: { id: "d9", scope, term: "Acme" } } }, { ref: "dnt:d1", after: null }];
    const post = (path: string, body: unknown, headers: Record<string, string> = account) => ({
      ...{ method: "POST", path, headers },
      body: JSON.stringify(body),
    });
    const statuses: Record<string, number[]> = {};
    const check = async (id: string, sent: Sent) => {
      const { status, body } = await h.ask(app, sent);
      const operation = operationOf(id);
      (statuses[id] ??= []).push(status);
      expect(operation.answers[status]?.schema.parse(body), `${id} ${status}`).toEqual(body);
      if (status === 200 && operation.method === "POST" && operation.body !== "none")
        operation.body.schema.parse(JSON.parse(String(sent.body)));
      return body;
    };
    await check("getRuleOverrides", { path: "/api/rules/tone/overrides", headers: ADMIN });
    await check("getRuleOverrides", { path: "/api/rules/tone/overrides" });
    await check("getRuleOverrides", { path: "/api/rules/nope/overrides", headers: ADMIN });
    const { id } = await check("createServiceAccountRequest", post("/api/v1/requests", { items: items.slice(0, 1), note: "Please" }));
    await check("createServiceAccountRequest", post("/api/v1/requests", {}));
    await check("createServiceAccountRequest", post("/api/v1/requests", { items }, JSON_TYPE));
    await check("createServiceAccountRequest", post("/api/v1/requests", { items }));
    await check("createServiceAccountRequest", { ...post("/api/v1/requests", {}), headers: { ...account, "content-type": "text/plain" } });
    const withdraw = `/api/v1/requests/${String(id)}/withdraw`;
    const encoded = withdraw.replace(String(id), `%${String(id).charCodeAt(0).toString(16)}${String(id).slice(1)}`);
    await check("withdrawServiceAccountRequest", post(encoded, {}));
    await check("withdrawServiceAccountRequest", post(withdraw, {}));
    await check("withdrawServiceAccountRequest", post("/api/v1/requests/abc/withdraw", {}));
    await check("withdrawServiceAccountRequest", post(withdraw, {}, {}));
    await check("getOpenApiDocument", { path: "/api/v1/openapi.json" });
    expect(statuses).toEqual({
      getRuleOverrides: [200, 401, 404],
      createServiceAccountRequest: [200, 400, 401, 403, 415],
      withdrawServiceAccountRequest: [200, 409, 404, 401],
      getOpenApiDocument: [200],
    });
  });
});
