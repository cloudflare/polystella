import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

import { generateClient } from "./packages/constellation/scripts/generate-client.mjs";
import { listing503 } from "./packages/constellation/tests/scenarios/listing-503.ts";

// workerd can't run Forge, so the clients that tests/workerd/client.test.ts loads are written here, into a temporary folder.
const folder = mkdtempSync(path.join(tmpdir(), "constellation-client-workerd-"));
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
const openapi = fileURLToPath(new URL("./packages/constellation/openapi.json", import.meta.url));
const openapi503 = path.join(folder, "openapi-503.json");
writeFileSync(openapi503, JSON.stringify(listing503(JSON.parse(readFileSync(openapi, "utf8")))));
generateClient(openapi, path.join(folder, "client"));
generateClient(openapi503, path.join(folder, "client-503"));

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./tests/workerd/fixture/wrangler.jsonc" } })],
  resolve: {
    alias: {
      "generated-constellation-client-503": path.join(folder, "client-503", "index.ts"),
      "generated-constellation-client": path.join(folder, "client", "index.ts"),
    },
  },
  test: {
    include: ["tests/workerd/**/*.test.ts"],
  },
});
