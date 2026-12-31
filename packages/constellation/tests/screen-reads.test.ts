import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineScreenReadsScenario } from "./scenarios/screen-reads.js";

// tests/workerd/screen-reads.test.ts runs the same scenario on the built package with D1.
defineScreenReadsScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
