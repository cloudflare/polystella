import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation, passkeys } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineSessionCookieScenario } from "../../packages/constellation/tests/scenarios/session-cookie.js";

// The built package without nodejs_compat: the same scenario as packages/constellation/tests/passkeys.test.ts.
defineSessionCookieScenario(
  {
    createConstellation,
    passkeys,
    storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }),
    // Workers decode header bytes as UTF-8.
    otherSpaces: [
      ["a no-break space", "\u00a0"],
      ["an em space", "\u2003"],
    ],
  },
  "in workerd",
);
