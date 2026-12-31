import type { Operation } from "./operation.js";

/** The operation a request is for, with what its path has for each name. */
export interface Found {
  operation: Operation;
  params: Record<string, string>;
}

/** Fits a whole path, and reads its names. The names' own patterns are part of it, so strict ones refuse a long path quickly. */
function pathPattern({ path, params }: Operation): RegExp {
  const literal = path.replaceAll(".", "\\.");
  // Checked first, so that no name can hold a slash and no part with a name is empty.
  const shape = literal.replace(/[^/]*\{[^/]*/g, "[^/]+");
  const names = literal.replace(
    /\{(\w+)\}/g,
    (_braces, name: string) => `(?<${name}>${params[name]?.source.replace(/^\^|(?<!\\)\$$/g, "")})`,
  );
  return new RegExp(`^(?=${shape}$)${names}$`);
}

/** Finds the first operation that fits a method and a URL's pathname, which is never decoded. */
export function operationRouter(operations: readonly Operation[]): (method: string, pathname: string) => Found | undefined {
  const routes = operations.map((operation) => ({ operation, pattern: pathPattern(operation) }));
  return (method, pathname) => {
    for (const { operation, pattern } of routes) {
      if (method !== operation.method && !(method === "HEAD" && operation.head)) continue;
      const match = pattern.exec(pathname);
      if (match) return { operation, params: match.groups ?? {} };
    }
    return undefined;
  };
}
