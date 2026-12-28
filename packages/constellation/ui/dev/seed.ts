import { type Entity, applyChanges, entityRef, toEntities } from "../../src/index.js";
import type { Constellation, ConstellationState } from "../../src/server/index.js";
import { DRAFTS, LATER, PEOPLE, PUBLISHED } from "./sample.js";

const ADMIN = "inger@example.com";

async function post<T>(app: Constellation, path: string, body: unknown): Promise<T> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  );
  if (!response.ok) throw new Error(`Seeding failed at ${path}: ${await response.text()}`);
  return (await response.json()) as T;
}

/** Saves `entities` over what is there now. */
async function save(app: Constellation, entities: Entity[]): Promise<{ drafts: unknown[] }> {
  const { workspace, drafts } = (await (await app.fetch(new Request("http://localhost/api/state"))).json()) as ConstellationState;
  const now = new Map(toEntities(applyChanges(workspace, drafts)).map((e) => [entityRef(e), e]));
  return post(app, "/api/drafts", { items: entities.map((after) => ({ after, base: now.get(entityRef(after)) ?? null })) });
}

async function publish(app: Constellation, drafts: unknown[], note: string): Promise<void> {
  const preview = await post<{ publish: object | null }>(app, "/api/preview", { drafts });
  await post(app, "/api/publish", { ...preview.publish, note });
}

/** Publishes the sample data into an empty database and leaves a few drafts. `as` signs in as the given email. */
export async function seed(as: (email: string) => Constellation): Promise<void> {
  const admin = as(ADMIN);
  const state = (await (await admin.fetch(new Request("http://localhost/api/state"))).json()) as {
    workspace: { projects: object };
    releases: unknown[];
  };
  if (Object.keys(state.workspace.projects).length > 0 || state.releases.length > 0) return;
  for (const person of PEOPLE) await post(admin, "/api/people", person);
  const { drafts } = await save(admin, PUBLISHED);
  await publish(admin, drafts, "Sample data");
  const later = await save(admin, LATER);
  await publish(admin, later.drafts, "Reworded the Bookshop tone and returns rules");
  for (const { by, after } of DRAFTS) await save(as(by), [after]);
}
