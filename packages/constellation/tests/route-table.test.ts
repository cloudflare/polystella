import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import openapi from "../openapi.json" with { type: "json" };
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { OPERATIONS } from "../src/server/operations/index.js";
import { TABLE_PATHS, TABLE_ROUTES, defineRouteTableScenario } from "./scenarios/route-table.js";

// tests/workerd/route-table.test.ts runs the same scenario on the built package with D1 and R2.
defineRouteTableScenario({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

// Reads the routes out of the server's source, however they are written there: quoted paths, with {id} or :id for a part
// that varies, path patterns, and the sign-in routes' names.
describe("the route table", () => {
  const server = new URL("../src/server/", import.meta.url);
  const sources = readdirSync(server, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(new URL(file, server), "utf8"))
    .join("\n");
  const found = (pattern: RegExp) => [...sources.matchAll(pattern)].map((m) => String(m[1]));
  // What a path is compared with to see where it starts, not a route of its own.
  const PREFIXES = ["/api/v1/", "/api/auth/"];
  const quoted = [
    ...found(/["'`](\/(?:api|glossaries|health|ready)(?:[/@][^"'`\s?#$]*)?)["'`]/g).filter((path) => !PREFIXES.includes(path)),
    ...found(/\broute === "([^"]+)"/g).map((name) => `/api/auth/${name}`),
    ...Object.keys(openapi.paths),
    ...OPERATIONS.map(({ path }) => path),
  ];
  const patterns = found(/\/\^(\\\/(?:api|glossaries|health|ready).*?)\$\//g);

  it("has a row for every route in the code", () => {
    // Fails loudly, rather than passing on nothing, if routes come to be written some other way.
    expect(new Set(quoted).size).toBeGreaterThan(40);
    const missing = [...new Set(quoted)].filter((path) => {
      // `{source}@{release}.json` is one route with `{source}.json`, and a part that varies can be anything.
      const pattern = new RegExp(`^${path.replaceAll(".", "\\.").replace(/\{\w+\}|:\w+/g, "[^/]+")}$`);
      return !TABLE_PATHS.some((row) => pattern.test(row));
    });
    expect(missing).toEqual([]);
  });

  it("has a row for every path pattern, and for each word a pattern chooses between", () => {
    const missing = patterns.flatMap((source) => {
      const rows = TABLE_PATHS.filter((row) => new RegExp(`^${source}$`).test(row));
      const words = [...source.matchAll(/\((?:\?:)?([a-z-]+(?:\|[a-z-]+)+)\)/g)].flatMap((m) => String(m[1]).split("|"));
      if (rows.length === 0) return [source];
      return words.filter((word) => !rows.some((row) => row.split("/").includes(word))).map((word) => `${source} with ${word}`);
    });
    expect(missing).toEqual([]);
  });

  it("names every route the log knows", () => {
    const log = readFileSync(new URL("request-log.ts", server), "utf8");
    const list = /const ROUTES = \[([\s\S]*?)\]/.exec(log)?.[1];
    // The list goes once routes are defined in one place; the two checks above don't need it.
    const names = [...(list ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(names.filter((name) => !TABLE_ROUTES.includes(String(name)))).toEqual([]);
  });
});
