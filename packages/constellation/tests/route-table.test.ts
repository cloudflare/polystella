import { describe, expect, it } from "vitest";

import openapi from "../openapi.json" with { type: "json" };
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { routesOf } from "./routes-of.js";
import { ROUTE_PATHS } from "./scenarios/request-log.js";
import { TABLE_ROUTES, defineRouteTableScenario } from "./scenarios/route-table.js";

// tests/workerd/route-table.test.ts runs the same scenario on the built package with D1 and R2.
defineRouteTableScenario({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

describe("the lists in the tests", async () => {
  const routes = await routesOf();
  const named = routes.map(({ method, path }) => `${method} ${path}`).sort();

  it("have every route of the app once, and no other", () => {
    expect(named.length).toBeGreaterThan(40);
    expect(new Set(named).size).toBe(named.length);
    expect([...TABLE_ROUTES].sort()).toEqual(named);
    expect(ROUTE_PATHS.map(([shape]) => shape).sort()).toEqual([...new Set(routes.map(({ path }) => path))].sort());
  });

  it("have every route that openapi.json has, with the same sign-in", () => {
    for (const [path, methods] of Object.entries(openapi.paths)) {
      for (const [method, { security }] of Object.entries(methods as Record<string, { security: object[] }>)) {
        const route = routes.find((r) => r.path === path && r.method === method.toUpperCase());
        expect(route?.signIn, `${method} ${path}`).toBe(security.length === 0 ? "none" : "serviceAccount");
      }
    }
  });
});
