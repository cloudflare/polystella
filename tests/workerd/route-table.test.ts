import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation, passkeys } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineRouteTableScenario } from "../../packages/constellation/tests/scenarios/route-table.js";

// The built package without nodejs_compat, on D1 and R2: the same scenario as packages/constellation/tests/route-table.test.ts.
defineRouteTableScenario(
  { createConstellation, passkeys, storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }) },
  "in workerd",
);
