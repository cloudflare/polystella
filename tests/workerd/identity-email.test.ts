import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineIdentityEmailScenario } from "../../packages/constellation/tests/scenarios/identity-email.js";

// The built package without nodejs_compat: the same scenario as packages/constellation/tests/server.test.ts.
defineIdentityEmailScenario({ createConstellation, storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }) }, "in workerd");
