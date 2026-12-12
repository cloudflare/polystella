import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { type Plugin, defineConfig } from "vite";

import { fileSnapshots, sqlite } from "../src/node/index.js";
import { createConstellation, devIdentity } from "../src/server/index.js";
import { seed } from "./dev/seed.js";

const DATA = fileURLToPath(new URL("../.data/", import.meta.url));

async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = req.method === "GET" || req.method === "HEAD" ? null : Buffer.concat(chunks);
  return new Request(new URL(req.url ?? "/", "http://localhost"), { method: req.method ?? "GET", headers, body });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** Runs the real API on a local SQLite file. CONSTELLATION_USER picks who you are; inger@example.com is the admin. */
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
        createConstellation({ db, snapshots, admins, identity: devIdentity({ email, name: email.split("@")[0] }) });
      await seed(as);
      const app = as(process.env.CONSTELLATION_USER ?? "inger@example.com");
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/api/") && !req.url?.startsWith("/glossaries/")) return next();
        toRequest(req)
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
