import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

import { generateClient } from "./packages/constellation/scripts/generate-client.mjs";

// workerd can't run Forge, so the client that tests/workerd/client.test.ts loads is written here, into a temporary folder.
const client = mkdtempSync(path.join(tmpdir(), "constellation-client-workerd-"));
process.on("exit", () => rmSync(client, { recursive: true, force: true }));
generateClient(fileURLToPath(new URL("./packages/constellation/openapi.json", import.meta.url)), client);

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./tests/workerd/fixture/wrangler.jsonc" } })],
  resolve: { alias: { "generated-constellation-client": path.join(client, "index.ts") } },
  test: {
    include: ["tests/workerd/**/*.test.ts"],
  },
});
