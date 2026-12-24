import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { conforming } from "../../packages/constellation/tests/scenarios/conforming.js";
import { defineTranslateTextScenario } from "../../packages/constellation/tests/scenarios/translate-text.js";

// The built package without nodejs_compat, on D1 and R2: the same scenario as packages/constellation/tests/translate-text.test.ts.
defineTranslateTextScenario(
  { createConstellation: conforming(createConstellation), storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }) },
  "in workerd",
);
