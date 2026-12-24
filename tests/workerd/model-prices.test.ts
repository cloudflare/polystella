import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineModelPricesScenario } from "../../packages/constellation/tests/scenarios/model-prices.js";

// The built package without nodejs_compat, on D1: the same scenario as packages/constellation/tests/model-prices.test.ts.
defineModelPricesScenario({ createConstellation, storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }) }, "in workerd");
