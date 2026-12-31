import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineClientScenario } from "../../packages/constellation/tests/scenarios/client.js";
import { conforming } from "../../packages/constellation/tests/scenarios/conforming.js";

// The generated client and the built package without nodejs_compat, on D1 and R2: the same scenario as
// packages/constellation/tests/client.test.ts.
defineClientScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }),
    loadClient: () => import("generated-constellation-client"),
    loadClientListing503: () => import("generated-constellation-client-503"),
  },
  "in workerd",
);
