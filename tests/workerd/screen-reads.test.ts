import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineScreenReadsScenario } from "../../packages/constellation/tests/scenarios/screen-reads.js";

// The built package without nodejs_compat, on D1: the same scenario as packages/constellation/tests/screen-reads.test.ts.
defineScreenReadsScenario({ createConstellation, storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }) }, "in workerd");
