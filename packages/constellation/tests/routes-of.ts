import type { ConstellationOptions } from "../src/server/handler.js";
import type { Route } from "../src/server/operations/operation.js";
import { memorySnapshots, passkeys } from "../src/server/index.js";
import { sqlite } from "../src/node/index.js";
import { vi } from "vitest";

/** `createConstellation` with `change` made to every route the app gives its router. */
export async function withRoutes(change: (route: Route) => unknown) {
  vi.resetModules();
  vi.doMock("../src/server/routing.js", async (original) => {
    const routing = await original<typeof import("../src/server/routing.js")>();
    const routeRequests: typeof routing.routeRequests = (given) =>
      routing.routeRequests({ ...given, routes: given.routes.map((route) => change(route) as Route) });
    return { ...routing, routeRequests };
  });
  try {
    return (await import("../src/server/handler.js")).createConstellation;
  } finally {
    vi.doUnmock("../src/server/routing.js");
    vi.resetModules();
  }
}

/** Every route of an app with passkeys, and so every route there is. */
export async function routesOf(options: Partial<ConstellationOptions> = {}): Promise<Route[]> {
  const routes: Route[] = [];
  const create = await withRoutes((route) => (routes.push(route), route));
  const identity = passkeys({ origin: "https://constellation.test" });
  create({ db: sqlite(), snapshots: memorySnapshots(), admins: ["a@b.c"], identity, ...options });
  return routes;
}
