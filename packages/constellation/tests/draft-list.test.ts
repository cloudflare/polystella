import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineDraftListScenario } from "./scenarios/draft-list.js";

// tests/workerd/draft-list.test.ts runs the same scenario on the built package with D1.
defineDraftListScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
