import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";

import { generateClient } from "../scripts/generate-client.mjs";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { defineClientScenario, type GeneratedClient } from "./scenarios/client.js";
import { conforming } from "./scenarios/conforming.js";
import { listing503 } from "./scenarios/listing-503.js";

const OPENAPI = fileURLToPath(new URL("../openapi.json", import.meta.url));
const folders: string[] = [];
afterAll(async () => {
  await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
  const folder = await mkdtemp(path.join(tmpdir(), "constellation-client-test-"));
  folders.push(folder);
  return folder;
}

async function load(document: string): Promise<GeneratedClient> {
  const folder = await temporary();
  generateClient(document, folder);
  return (await import(/* @vite-ignore */ path.join(folder, "index.ts"))) as GeneratedClient;
}

// tests/workerd/client.test.ts runs the same scenario on the built package with D1 and R2.
defineClientScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
    loadClient: () => load(OPENAPI),
    async loadClientListing503() {
      const document = path.join(await temporary(), "openapi.json");
      await writeFile(document, JSON.stringify(listing503(JSON.parse(await readFile(OPENAPI, "utf8")))));
      return load(document);
    },
  },
  "on Node",
);
