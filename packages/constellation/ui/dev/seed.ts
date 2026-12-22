import type { Constellation } from "../../src/server/index.js";
import { DRAFTS, LATER, PEOPLE, PUBLISHED } from "./sample.js";

const ADMIN = "inger@example.com";

async function post<T>(app: Constellation, path: string, body: unknown): Promise<T> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  );
  if (!response.ok) throw new Error(`Seeding failed at ${path}: ${await response.text()}`);
  return (await response.json()) as T;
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
  const { drafts } = await post<{ drafts: { ref: string }[] }>(admin, "/api/drafts", { items: PUBLISHED.map((after) => ({ after })) });
  await post(admin, "/api/publish", { refs: drafts.map((d) => d.ref), note: "Sample data" });
  const later = await post<{ drafts: { ref: string }[] }>(admin, "/api/drafts", { items: LATER.map((after) => ({ after })) });
  await post(admin, "/api/publish", { refs: later.drafts.map((d) => d.ref), note: "Reworded the Bookshop tone and returns rules" });
  for (const { by, after } of DRAFTS) await post(as(by), "/api/drafts", { items: [{ after }] });
}
