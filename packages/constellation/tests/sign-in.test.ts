import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { defineSignInScenario } from "./scenarios/sign-in.js";

// tests/workerd/sign-in.test.ts runs the same scenario on the built package with D1 and R2.
defineSignInScenario({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");
