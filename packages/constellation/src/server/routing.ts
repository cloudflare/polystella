import type { Context, Next } from "hono";
import { Hono } from "hono/tiny";
import { json } from "./http.js";
import type { Arrived, Route } from "./operations/operation.js";
import { type RequestContext, type RequestLog, answerError, answerLogged } from "./request-log.js";

/** What Hono calls `env` is the context of the one request. */
type Env = { Bindings: RequestContext };

interface Routing {
  routes: readonly Route[];
  log?: RequestLog | undefined;
  /** Signs the caller in as `route` asks, then runs it. */
  answer(route: Route, arrived: Arrived): Promise<Response>;
}

/** Reads the names in an address that fits the route's path, each decoded once. Undefined when one is broken or can't be such a name. */
function namesReader({ params }: Route): (c: Context<Env>) => Record<string, string> | undefined {
  const patterns = Object.entries(params).map(([name, { source }]) => [name, new RegExp(`^(?:${source})$`)] as const);
  return (c) => {
    try {
      // Hono leaves a broken escape as it is.
      decodeURIComponent(c.req.path);
    } catch {
      return undefined;
    }
    const names = c.req.param();
    return patterns.every(([name, pattern]) => pattern.test(names[name] ?? "")) ? names : undefined;
  };
}

/** What `Allow` lists for a path: the methods of its routes. */
const methodsOf = (routes: readonly Route[], path: string): string =>
  routes
    .filter((route) => route.path === path)
    .map(({ method }) => (method === "GET" ? "GET, HEAD" : method))
    .join(", ");

/**
 * Sends each request to its route, by the address as it was sent. An address no route has is a 404 and one with other methods a 405,
 * both before anything asks who sent it.
 */
export function routeRequests({ routes, log, answer }: Routing): (request: Request) => Promise<Response> {
  // Hono's own way to read the path decodes it, so /%61pi would be /api.
  const app = new Hono<Env>({ getPath: ({ url }) => new URL(url).pathname });
  app.notFound(() => json({ error: "Not found" }, 404));
  app.onError((error, c) => answerError(error, c.env));

  const resolved = routes.map((route) => ({ route, path: route.path.replace(/\{(\w+)\}/g, ":$1"), namesIn: namesReader(route) }));
  for (const { route, path, namesIn } of resolved) {
    app.on(route.method, path, async (c: Context<Env>, next: Next) => {
      const params = namesIn(c);
      if (!params) return next();
      c.env.route = route.path;
      // Caught here, because Hono makes an Error of anything else that is thrown, and its text would reach the log.
      return answer(route, { request: c.req.raw, context: c.env, params }).catch((error: unknown) => answerError(error, c.env));
    });
  }
  // After every route, so only a request that none of them took gets here.
  for (const { route, path, namesIn } of resolved) {
    const allow = methodsOf(routes, route.path);
    app.all(path, async (c: Context<Env>, next: Next) => {
      if (!namesIn(c)) return next();
      c.env.route = route.path;
      return json({ error: "Method not allowed" }, 405, { allow });
    });
  }
  return (request) => answerLogged(request, log, async (context) => app.fetch(request, context));
}
