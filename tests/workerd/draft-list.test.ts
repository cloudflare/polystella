import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineDraftListScenario } from "../../packages/constellation/tests/scenarios/draft-list.js";

// The built package without nodejs_compat, on D1: the same scenario as packages/constellation/tests/draft-list.test.ts.
defineDraftListScenario({ createConstellation, storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }) }, "in workerd");
