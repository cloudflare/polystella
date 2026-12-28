import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { conforming } from "./scenarios/conforming.js";
import { ROUTE_PATHS, defineRequestLogScenario } from "./scenarios/request-log.js";

// tests/workerd/request-log.test.ts runs the same scenario on the built package with D1 and R2.
defineRequestLogScenario(
  { createConstellation: conforming(createConstellation), passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) },
  "on Node",
);

describe("request log route table", () => {
  it("covers every literal path the handlers answer, so a new route can't log as other", () => {
    const source = (file: string) => readFileSync(new URL(`../src/server/${file}`, import.meta.url), "utf8");
    const literals = [
      ...[...source("handler.ts").matchAll(/pathname === "([^"]+)"/g)].map((m) => m[1]),
      ...[...source("passkeys.ts").matchAll(/route === "([^"]+)"/g)].map((m) => `/api/auth/${String(m[1])}`),
    ];
    expect(literals.length).toBeGreaterThan(15);
    const known = ROUTE_PATHS.map(([, path]) => path);
    for (const path of literals) expect(known, path).toContain(path);
  });
});
