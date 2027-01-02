import { describe, expect, it } from "vitest";
import * as z from "zod";

import openapi from "../openapi.json" with { type: "json" };
import type { Person } from "../src/model.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { OPERATIONS } from "../src/server/operations/index.js";
import { type Route, defineOperation } from "../src/server/operations/operation.js";
import { routesOf, withRoutes } from "./routes-of.js";
import { ROUTE_PATHS } from "./scenarios/request-log.js";
import { harness } from "./scenarios/route-harness.js";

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

/** What every route answers a signed-out caller, a service account and an admin once `change` has changed every definition. */
async function answersWith(change: (route: Route) => unknown): Promise<string[]> {
  const h = host(await withRoutes(change));
  // Another app fills the storage, because the changed one may let nobody in.
  const { key } = await h.seed(host(createConstellation).app({ db: h.db, snapshots: h.snapshots }));
  const app = h.app();
  const callers = { signedOut: {}, account: { authorization: `Bearer ${key}` }, admin: { "x-test-person": "inger@example.com" } };
  const lines: string[] = [];
  for (const { method, path } of await routesOf({ identity: async () => null })) {
    for (const [caller, headers] of Object.entries(callers)) {
      await h.forget();
      const sent = method === "GET" ? { headers } : { headers: { "content-type": "application/json", ...headers }, body: "{}" };
      lines.push(`${method} ${path} ${caller}: ${(await h.ask(app, { method, path: String(ADDRESSES.get(path)), ...sent })).line}`);
    }
  }
  return lines;
}

describe("route definitions", () => {
  it("each have a sign-in rule, and an operation an id of its own", async () => {
    expect(new Set(OPERATIONS.map(({ id }) => id)).size).toBe(OPERATIONS.length);
    for (const { path, signIn } of await routesOf()) {
      expect(["none", "person", "serviceAccount"], path).toContain(signIn);
      // A name is a whole part, which is all the router can read.
      expect(path).toMatch(/^(\/([a-z0-9.-]+|\{\w+\}))+$/);
    }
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
    // @ts-expect-error a POST has to say whether it takes a body
    defineOperation({ ...rest, method: "POST", path: "/x", params: {}, signIn: "person" });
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
    const swapped = await answersWith((r) => ("audience" in r ? { ...r, audience: r.audience === "public" ? "workspace" : "public" } : r));
    expect(swapped).toEqual(usual);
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
