import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { conforming } from "./scenarios/conforming.js";
import { defineRequestLogScenario } from "./scenarios/request-log.js";

// tests/workerd/request-log.test.ts runs the same scenario on the built package with D1 and R2.
defineRequestLogScenario(
  { createConstellation: conforming(createConstellation), passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) },
  "on Node",
);
