import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineDraftLimitScenario } from "./scenarios/draft-limit.js";

// tests/workerd/draft-limit.test.ts runs the same scenario on the built package with D1.
defineDraftLimitScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
