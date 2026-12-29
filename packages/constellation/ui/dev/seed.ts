import { type Entity, entityRef } from "../../src/index.js";
import type { ConstellationOverview } from "../../src/server/handler.js";
import type { Constellation } from "../../src/server/index.js";
import { DRAFTS, LATER, PEOPLE, PUBLISHED } from "./sample.js";

const ADMIN = "inger@example.com";

async function post<T>(app: Constellation, path: string, body: unknown): Promise<T> {
  const response = await app.fetch(
    new Request(`http://localhost${path}?answer=overview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  if (!response.ok) throw new Error(`Seeding failed at ${path}: ${await response.text()}`);
  return (await response.json()) as T;
}

/** Saves `entities` over what `saved` says is there: the database starts empty, so only the seed has written to it. */
async function save(app: Constellation, saved: Map<string, Entity>, entities: Entity[]): Promise<{ drafts: unknown[] }> {
  const items = entities.map((after) => ({ after, base: saved.get(entityRef(after)) ?? null }));
  for (const entity of entities) saved.set(entityRef(entity), entity);
  return post(app, "/api/drafts", { items });
}

async function publish(app: Constellation, drafts: unknown[], note: string): Promise<void> {
  const preview = await post<{ publish: object | null }>(app, "/api/preview", { drafts });
  await post(app, "/api/publish", { ...preview.publish, note });
}

/** Publishes the sample data into an empty database and leaves a few drafts. `as` signs in as the given email. */
export async function seed(as: (email: string) => Constellation): Promise<void> {
  const admin = as(ADMIN);
  const state = (await (await admin.fetch(new Request("http://localhost/api/overview"))).json()) as ConstellationOverview;
  if (Object.keys(state.workspace.projects).length > 0 || state.releases.length > 0) return;
  for (const person of PEOPLE) await post(admin, "/api/people", person);
  const saved = new Map<string, Entity>();
  const { drafts } = await save(admin, saved, PUBLISHED);
  await publish(admin, drafts, "Sample data");
  const later = await save(admin, saved, LATER);
  await publish(admin, later.drafts, "Reworded the Bookshop tone and returns rules");
  for (const { by, after } of DRAFTS) await save(as(by), saved, [after]);
}
