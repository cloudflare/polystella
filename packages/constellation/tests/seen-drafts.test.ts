import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineSeenDraftsScenario } from "./scenarios/seen-drafts.js";

// tests/workerd/seen-drafts.test.ts runs the same scenario on the built package with D1.
defineSeenDraftsScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
