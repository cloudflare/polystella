// Previews and publishes the drafts of a database, in a process of its own so that large-project.test.ts can limit its memory.
import { sqlite } from "../dist/node/index.js";
import { createConstellation } from "../dist/server/index.js";

const email = "inger@example.com";
const db = sqlite(process.argv[2]);
const app = createConstellation({
  // D1 hands rows over as text, so for a moment they are there more than once.
  db: { ...db, all: async (sql, params) => JSON.parse(JSON.stringify(await db.all(sql, params))) },
  snapshots: { put: async () => {}, get: async () => null },
  admins: [email],
  identity: async () => ({ email }),
  log: () => {},
});

async function post(path, body) {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${path} answered ${response.status}: ${text}`);
  return JSON.parse(text);
}

const { publish } = await post("/api/preview", { drafts: await db.all("SELECT ref, version FROM drafts") });
await post("/api/publish?answer=overview", publish);
