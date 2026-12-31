import { PatternRouter } from "hono/router/pattern-router";
import type { Operation } from "./operation.js";

/** The operation a request is for, with what its path has for each name. */
export interface Found {
  operation: Operation;
  params: Record<string, string>;
}

/** Fits a whole path, and reads its names. The names' own patterns are part of it, so it refuses a long path quickly. */
function pathPattern({ path, params }: Operation): RegExp {
  const pattern = path
    .replaceAll(".", "\\.")
    .replace(/\{(\w+)\}/g, (_braces, name: string) => `(?<${name}>${params[name]?.source.replace(/^\^|(?<!\\)\$$/g, "")})`);
  return new RegExp(`^${pattern}$`);
}

/**
 * Finds the operation for a method and a URL's pathname, which is never decoded. Only Hono's router: its app would decode it,
 * answer HEAD for every GET, without the Content-Length that Workers send, and wrap what handlers throw.
 */
export function operationRouter(operations: readonly Operation[]): (method: string, pathname: string) => Found | undefined {
  const router = new PatternRouter<{ operation: Operation; pattern: RegExp }>();
  for (const operation of operations) {
    // To Hono a name is a whole segment, which `{source}@{release}.json` isn't, so `pattern` reads the names.
    const path = operation.path.replace(/[^/]*\{[^/]*/g, (_segment, at: number) => `:at${at}`);
    const route = { operation, pattern: pathPattern(operation) };
    router.add(operation.method, path, route);
    if (operation.head) router.add("HEAD", path, route);
  }
  return (method, pathname) => {
    for (const [{ operation, pattern }] of router.match(method, pathname)[0]) {
      const match = pattern.exec(pathname);
      if (match) return { operation, params: match.groups ?? {} };
    }
    return undefined;
  };
}
