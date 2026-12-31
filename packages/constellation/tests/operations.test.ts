import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";

import openapi from "../openapi.json" with { type: "json" };
import type { Person } from "../src/model.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { OPERATIONS } from "../src/server/operations/index.js";
import { type Operation, defineOperation } from "../src/server/operations/operation.js";
import { operationRouter } from "../src/server/operations/router.js";
import { routeNames } from "../src/server/request-log.js";
import { harness } from "./scenarios/route-harness.js";

// How the defined routes answer on both hosts, HEAD and storage that is down included, is in tests/scenarios/route-table.ts.

const host = (create: typeof createConstellation) =>
  harness({
    createConstellation: create,
    passkeys: () => {
      throw new Error("no passkeys here");
    },
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
  });

/** One request per operation that reaches it. */
const PATHS: Record<string, string> = {
  getHealth: "/health",
  getReadiness: "/ready",
  getGlossaryBundle: "/glossaries/bookshop/default.json",
  getGlossaryBundleRelease: "/glossaries/bookshop/default@1.json",
  getRuleOverrides: "/api/rules/tone/overrides",
};

/** What each operation answers a signed-out caller, a service account and an admin once `change` has changed every definition. */
async function answersWith(change: (operation: Operation) => unknown): Promise<string[]> {
  vi.resetModules();
  vi.doMock("../src/server/operations/index.js", () => ({ OPERATIONS: OPERATIONS.map(change) }));
  const h = host((await import("../src/server/handler.js")).createConstellation);
  const app = h.app();
  const { key } = await h.seed(app);
  const callers = { signedOut: {}, account: { authorization: `Bearer ${key}` }, admin: { "x-test-person": "inger@example.com" } };
  const lines: string[] = [];
  for (const { id } of OPERATIONS) {
    for (const [caller, headers] of Object.entries(callers)) {
      await h.forget();
      lines.push(`${id} ${caller}: ${(await h.ask(app, { path: String(PATHS[id]), headers })).line}`);
    }
  }
  return lines;
}

afterEach(() => {
  vi.doUnmock("../src/server/operations/index.js");
  vi.resetModules();
});

describe("operation definitions", () => {
  it("each have an id of their own and a sign-in rule", () => {
    expect(new Set(OPERATIONS.map(({ id }) => id)).size).toBe(OPERATIONS.length);
    for (const { id, signIn } of OPERATIONS) expect(["none", "person", "serviceAccount"], id).toContain(signIn);
    expect(Object.keys(PATHS)).toEqual(OPERATIONS.map(({ id }) => id));
  });

  it("don't compile without a sign-in rule, or without saying what a name in the path may be", () => {
    const rest = { id: "x", method: "GET", audience: "public", answers: {}, handle: async () => new Response() } as const;
    // @ts-expect-error no signIn
    defineOperation({ ...rest, path: "/health", params: {} });
    // @ts-expect-error `rule` has no pattern
    defineOperation({ ...rest, path: "/api/rules/{rule}/overrides", params: {}, signIn: "person" });
    const forPeople = async ({ me }: { me: Person }) => Response.json(me);
    defineOperation({ ...rest, path: "/health", params: {}, signIn: "person", handle: forPeople });
    // @ts-expect-error nobody has to sign in, so there may be no `me`
    defineOperation({ ...rest, path: "/health", params: {}, signIn: "none", handle: forPeople });
  });

  it.each([
    ["none", ["signedOut", "account", "admin"]],
    ["person", ["admin"]],
    ["serviceAccount", ["account"]],
    // Doesn't compile, and still reaches no handler.
    [undefined, []],
  ])("run only for whom their sign-in rule lets in, whatever their path: %s", async (signIn, letIn) => {
    const answers = await answersWith((operation) => ({ ...operation, signIn, handle: async () => Response.json({}, { status: 299 }) }));
    expect(answers).toHaveLength(OPERATIONS.length * 3);
    const ran = answers.filter((line) => line.includes(": 299 ")).map((line) => line.split(":")[0]);
    expect(ran).toEqual(OPERATIONS.flatMap(({ id }) => letIn.map((caller) => `${id} ${caller}`)));
  });

  it("give the same access whatever their audience", async () => {
    const usual = await answersWith((operation) => operation);
    expect(usual.filter((line) => line.includes(": 200 "))).toHaveLength(9);
    const swapped = await answersWith((o) => ({ ...o, audience: o.audience === "public" ? "workspace" : "public" }));
    expect(swapped).toEqual(usual);
  });

  it("are found by the whole path, with each name as it was sent", () => {
    const find = operationRouter(OPERATIONS);
    const found = (path: string) => [find("GET", path)?.operation.id, find("GET", path)?.params];
    const names = { project: "bookshop", source: "help" };
    expect(found("/glossaries/bookshop/help.json")).toEqual(["getGlossaryBundle", names]);
    expect(found("/glossaries/bookshop/help@12.json")).toEqual(["getGlossaryBundleRelease", { ...names, release: "12" }]);
    for (const path of ["help@.json", "help@x.json", "help@1@2.json", "helpXjson"]) {
      expect(find("GET", `/glossaries/bookshop/${path}`), path).toBeUndefined();
    }
    expect(routeNames(OPERATIONS.map(({ path }) => path))("/glossaries/bookshop/helpXjson")).toBe("other");
  });

  it("read each name by its own pattern, as a whole and within its part of the path", () => {
    const shared = { method: "GET", audience: "workspace", signIn: "person", answers: {}, handle: async () => new Response() } as const;
    const find = operationRouter([
      defineOperation({ ...shared, id: "draft", path: "/drafts/{ref}", params: { ref: /.*/g } }),
      defineOperation({ ...shared, id: "preview", path: "/drafts/{ref}/preview", params: { ref: /^.+$/ } }),
      defineOperation({ ...shared, id: "price", path: "/prices/{price}", params: { price: /\d+\$/ } }),
    ]);
    const found = (path: string) => [find("GET", path)?.operation.id, find("GET", path)?.params];
    expect(found("/drafts/a%2Fb%20c")).toEqual(["draft", { ref: "a%2Fb%20c" }]);
    expect(found("/drafts/a/preview")).toEqual(["preview", { ref: "a" }]);
    expect(found("/drafts/a/b/preview")).toEqual([undefined, undefined]);
    expect(found("/drafts/")).toEqual([undefined, undefined]);
    expect(found("/prices/5$")).toEqual(["price", { price: "5$" }]);
    expect(found("/prices/5$5")).toEqual([undefined, undefined]);
  });

  it("refuse a very long path quickly, in the log too", () => {
    const path = `/glossaries/bookshop/${"@".repeat(200_000)}`;
    const start = performance.now();
    expect(operationRouter(OPERATIONS)("GET", path)).toBeUndefined();
    expect(routeNames(OPERATIONS.map(({ path }) => path))(path)).toBe("other");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("hand their handler the request itself, and what it throws gets the usual 500 and log", async () => {
    let thrown: unknown;
    const handed: Request[] = [];
    vi.resetModules();
    vi.doMock("../src/server/operations/index.js", () => ({
      OPERATIONS: OPERATIONS.map((operation) => ({
        ...operation,
        handle: async ({ request }: { request: Request }) => {
          handed.push(request);
          throw thrown;
        },
      })),
    }));
    const h = host((await import("../src/server/handler.js")).createConstellation);
    const app = h.app();
    const { key } = await h.seed(app);
    // One operation for each sign-in rule.
    for (const [id, headers] of [
      ["getHealth", {}],
      ["getGlossaryBundle", { authorization: `Bearer ${key}` }],
      ["getRuleOverrides", { "x-test-person": "inger@example.com" }],
    ] as const) {
      for (const [value, logged] of [
        [new TypeError("it broke"), "TypeError: it broke"],
        ["not an error", "Something that isn't an Error was thrown"],
      ] as const) {
        thrown = value;
        const request = new Request(`https://constellation.test${PATHS[id]}`, { headers });
        const response = await app.fetch(request);
        expect(handed.at(-1), id).toBe(request);
        expect([response.status, await response.json()], id).toMatchObject([500, { error: "Something went wrong" }]);
        expect(h.records.at(-1)?.error, id).toContain(logged);
      }
    }
    expect(handed).toHaveLength(6);
  });

  it("answer HEAD only where they say so", () => {
    const answering = (operations: readonly Operation[]) => {
      const find = operationRouter(operations);
      return OPERATIONS.filter(({ id }) => find("HEAD", String(PATHS[id]))?.operation.id === id).map(({ id }) => id);
    };
    expect(answering(OPERATIONS)).toEqual(["getHealth", "getReadiness"]);
    expect(answering(OPERATIONS.map((operation) => ({ ...operation, head: true })))).toEqual(OPERATIONS.map(({ id }) => id));
  });

  it("keep the body of a HEAD answer, whose length Workers send as Content-Length", async () => {
    const app = createConstellation({ db: sqlite(), snapshots: memorySnapshots(), admins: ["a@b.c"], identity: async () => null });
    for (const [path, status] of [
      ["/health", "ok"],
      ["/ready", "ready"],
    ]) {
      const response = await app.fetch(new Request(`https://constellation.test${path}`, { method: "HEAD" }));
      expect(await response.json()).toEqual({ status });
    }
  });
});

describe("what operations say they answer", () => {
  type Documented = { operationId: string; security: object[]; responses: Record<string, DocumentedAnswer> };
  type DocumentedAnswer = { description: string; content: { "application/json": { schema: object } } };
  const documented = openapi.paths as unknown as Record<string, Record<string, Documented> | undefined>;
  const schemas = openapi.components.schemas as Record<string, object>;

  /** A schema with its references filled in, and without what Zod adds that refuses nothing JSON can hold here. */
  function plain(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(plain);
    if (typeof node !== "object" || node === null) return node;
    if ("$ref" in node) return plain(schemas[String(node.$ref).replace("#/components/schemas/", "")]);
    const { $schema: _dialect, propertyNames: _names, ...rest } = node as Record<string, unknown>;
    if (rest.minimum === Number.MIN_SAFE_INTEGER) delete rest.minimum;
    if (rest.maximum === Number.MAX_SAFE_INTEGER) delete rest.maximum;
    if ("prefixItems" in rest && rest.items === false) delete rest.items;
    return Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, plain(value)]));
  }

  it.each(OPERATIONS.map((operation) => [operation.id, operation] as const))("%s: the same as openapi.json", (id, operation) => {
    const inDocument = documented[operation.path]?.[operation.method.toLowerCase()];
    if (operation.audience === "workspace") return expect(inDocument).toBeUndefined();
    expect(inDocument?.operationId).toBe(id);
    expect(inDocument?.security).toEqual(operation.signIn === "none" ? [] : [{ serviceAccountKey: [] }]);
    const answers = Object.entries(operation.answers).map(([status, { description, schema }]) => [
      status,
      { description, schema: plain(z.toJSONSchema(schema, { io: "input" })) },
    ]);
    const expected = Object.entries(inDocument?.responses ?? {}).map(([status, { description, content }]) => [
      status,
      { description, schema: plain(content["application/json"].schema) },
    ]);
    expect(Object.fromEntries(answers)).toEqual(Object.fromEntries(expected));
  });

  // The public ones are checked against openapi.json wherever a scenario runs `conforming`.
  it("getRuleOverrides: what the app really answers", async () => {
    const h = host(createConstellation);
    const app = h.app();
    await h.seed(app);
    const answers = OPERATIONS.find(({ id }) => id === "getRuleOverrides")?.answers ?? {};
    const admin = { "x-test-person": "inger@example.com" };
    const statuses: number[] = [];
    for (const [path, headers] of [
      ["/api/rules/tone/overrides", admin],
      ["/api/rules/tone/overrides", {}],
      ["/api/rules/nope/overrides", admin],
    ] as const) {
      const { status, body } = await h.ask(app, { path, headers });
      statuses.push(status);
      expect(answers[status]?.schema.parse(body), `${status}`).toEqual(body);
    }
    expect(statuses).toEqual([200, 401, 404]);
  });
});
