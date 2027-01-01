import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { defineSavesScenario } from "./scenarios/saves.js";

// tests/workerd/saves.test.ts runs the same scenario on the built package with D1 and R2, where it also counts the rows read.
defineSavesScenario({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
