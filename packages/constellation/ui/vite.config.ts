import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { type Plugin, defineConfig } from "vite";

import { send, toRequest } from "../src/node/http.js";
import { fileSnapshots, sqlite } from "../src/node/index.js";
import { createConstellation, devIdentity, passkeys } from "../src/server/index.js";
import { MODELS, MODEL_PRICES } from "./dev/sample.js";
import { seed } from "./dev/seed.js";

const DATA = fileURLToPath(new URL("../.data/", import.meta.url));

/**
 * Runs the real API on a local SQLite file. CONSTELLATION_USER picks who you are; inger@example.com is the admin.
 * CONSTELLATION_PASSKEYS=1 uses the built-in passkey sign-in instead.
 */
function devApi(): Plugin {
  return {
    name: "constellation-dev-api",
    apply: "serve",
    async configureServer(server) {
      mkdirSync(DATA, { recursive: true });
      const db = sqlite(`${DATA}dev.sqlite`);
      const snapshots = fileSnapshots(`${DATA}snapshots`);
      const admins = ["inger@example.com"];
      const as = (email: string) =>
        createConstellation({
          db,
          snapshots,
          admins,
          models: MODELS,
          modelPrices: MODEL_PRICES,
          identity: devIdentity({ email, name: email.split("@")[0] }),
        });
      await seed(as);
      const app = process.env.CONSTELLATION_PASSKEYS
        ? createConstellation({
            db,
            snapshots,
            admins,
            models: MODELS,
            modelPrices: MODEL_PRICES,
            identity: passkeys({ origin: `http://localhost:${server.config.server.port ?? 5173}` }),
          })
        : as(process.env.CONSTELLATION_USER ?? "inger@example.com");
      server.middlewares.use((req, res, next) => {
        if (!/^\/(api\/|glossaries\/|(health|ready)(\?|$))/.test(req.url ?? "")) return next();
        toRequest(req, "http://localhost")
          .then((request) => app.fetch(request))
          .then((response) => send(res, response))
          .catch(next);
      });
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss(), devApi()],
  build: { outDir: "../dist/ui", emptyOutDir: true },
});
