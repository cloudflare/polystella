import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { defineRouteFlowsScenario } from "./scenarios/route-flows.js";

// tests/workerd/route-flows.test.ts runs the same scenario on the built package with D1 and R2.
defineRouteFlowsScenario({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
