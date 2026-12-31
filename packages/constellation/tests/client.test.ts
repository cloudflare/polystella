import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";

import { generateClient } from "../scripts/generate-client.mjs";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineClientScenario, type GeneratedClient } from "./scenarios/client.js";
import { conforming } from "./scenarios/conforming.js";

let folder: string | undefined;
afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
});

// tests/workerd/client.test.ts runs the same scenario on the built package with D1 and R2.
defineClientScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
    async loadClient() {
      folder = await mkdtemp(path.join(tmpdir(), "constellation-client-test-"));
      generateClient(fileURLToPath(new URL("../openapi.json", import.meta.url)), folder);
      return (await import(/* @vite-ignore */ path.join(folder, "index.ts"))) as GeneratedClient;
    },
  },
  "on Node",
);
