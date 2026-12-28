import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineMarksScenario } from "./scenarios/marks.js";

// tests/workerd/marks.test.ts runs the same scenario on the built package with D1.
defineMarksScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
