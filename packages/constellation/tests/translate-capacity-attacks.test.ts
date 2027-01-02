import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { startOnNode } from "./capacity-world.js";
import { conforming } from "./scenarios/conforming.js";
import { defineTranslateCapacityAttacks } from "./scenarios/translate-capacity-attacks.js";

// tests/workerd/translate-capacity-attacks.test.ts runs the same attacks on the built package.
defineTranslateCapacityAttacks(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
    startCapacity: startOnNode,
  },
  "on Node",
  Number(process.env.SEEDS ?? 40),
);
