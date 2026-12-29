import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation, migrate } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";

import { type Change, type Entity, entityRef, toEntities } from "../../packages/constellation/src/index.js";
import {
  insertPublish,
  loadDrafts,
  loadReleases,
  loadRetiredSources,
  loadWorkspace,
  publishEntities,
  saveDraft,
} from "../../packages/constellation/src/server/store.js";
import { GLOBAL, at, change, fingerprintOf, project, rule } from "../../packages/constellation/tests/fixtures.js";
import { wholePublish } from "../../packages/constellation/tests/whole-publish.js";

// D1 stores bound numbers as it likes and answers rows in its own order, so a publish is compared with the calculation that reads everything.
const ADMIN = "inger@example.com";

it("publishes on D1 what the calculation that reads everything says, with places as integers", async () => {
  const db = d1(env.DB);
  await migrate(db);
  const named = (id: string): Entity => ({ kind: "project", value: project(id, ["de-DE"], { name: `Project ${id}` }) });
  const ruled = (id: string, instruction: string): Entity => ({ kind: "rule", value: rule(id, "tone", GLOBAL, instruction) });
  const own: Entity = { kind: "rule", value: rule("x", "length", at("shop", "global"), "Brief") };
  const start = [named("blog"), named("shop"), named("docs"), ruled("s", "Warm"), own];
  await db.batch([
    // Places below publish 1's.
    ...publishEntities(
      start.map((e) => change(null, e)),
      0,
    ),
    insertPublish(1),
    ...["blog", "shop", "docs"].map((id) => ({
      sql: "INSERT INTO source_delivery (project, source, pin) VALUES (?, 'default', 0)",
      params: [id],
    })),
  ]);
  const changes: Change[] = [
    change(ruled("s", "Warm"), ruled("s", "Kind")),
    change(named("shop"), null),
    change(null, named("new")),
    change(null, { kind: "rule", value: rule("n", "tone", at("new", "global"), "Hi") }),
  ];
  await db.batch(changes.map(saveDraft));
  const drafts = (await loadDrafts(db)).map(({ ref, version }) => ({ ref, version }));
  const me = { email: ADMIN, name: "Inger", grants: [{ project: "*", source: "*", locale: "*" }] };
  const expected = await wholePublish(db, [ADMIN], me, changes, "note", { asPreviewed: true });
  const releasesBefore = (await loadReleases(db)).length;
  const app = createConstellation({
    db,
    snapshots: r2(env.SNAPSHOTS),
    admins: [ADMIN],
    identity: async () => ({ email: ADMIN }),
    log: () => {},
  });
  const movePins = ["blog", "shop", "docs", "new"].map((project) => ({ project, source: "default" }));
  const body = JSON.stringify({ drafts, note: "note", fingerprint: await fingerprintOf(app, drafts), movePins });
  const headers = { "content-type": "application/json" };
  const response = await app.fetch(
    new Request("https://constellation.test/api/publish?answer=overview", { method: "POST", body, headers }),
  );
  expect(response.status, await response.clone().text()).toBe(200);

  expect(toEntities(await loadWorkspace(db)).map(entityRef)).toEqual(expected.entities.map(entityRef));
  const added = (await loadReleases(db)).slice(releasesBefore).map(({ at: _at, snapshot: _snapshot, ...r }) => r);
  expect(added).toEqual(expected.releases);
  expect((await loadRetiredSources(db)).map((r) => `${r.project}/${r.source}`)).toEqual(expected.retired);
  expect(await db.all("SELECT DISTINCT typeof(position) AS type FROM entities")).toEqual([{ type: "integer" }]);
  expect(await db.all("SELECT project, pin FROM source_delivery ORDER BY project")).toEqual([
    { project: "blog", pin: 1 },
    { project: "docs", pin: 1 },
  ]);
});

it("finishes a publish that reads and stores many projects, with uploads and reads sharing the connections", async () => {
  const db = d1(env.DB);
  await migrate(db);
  const sources = ["default", "mobile"].map((id) => ({ id, name: id }));
  const projects = Array.from({ length: 40 }, (_, i): Entity => ({ kind: "project", value: project(`many-${i}`, ["de-DE"], { sources }) }));
  const everywhere = (instruction: string): Entity => ({ kind: "rule", value: rule("many", "many", GLOBAL, instruction) });
  await db.batch([
    ...publishEntities(
      [...projects, everywhere("Warm")].map((e) => change(null, e)),
      0,
    ),
    saveDraft(change(everywhere("Warm"), everywhere("Kind"))),
  ]);
  const drafts = (await loadDrafts(db)).map(({ ref, version }) => ({ ref, version }));
  const identity = async () => ({ email: ADMIN });
  const app = createConstellation({ db, snapshots: r2(env.SNAPSHOTS), admins: [ADMIN], identity, log: () => {} });
  const body = JSON.stringify({ drafts, fingerprint: await fingerprintOf(app, drafts) });
  const init = { method: "POST", headers: { "content-type": "application/json" }, body };
  const response = await app.fetch(new Request("https://constellation.test/api/publish?answer=overview", init));
  expect(response.status, await response.clone().text()).toBe(200);
  const released = (await loadReleases(db)).filter((r) => r.project.startsWith("many-"));
  expect(released).toHaveLength(80);
  for (const { snapshot } of released) expect(await env.SNAPSHOTS.head(snapshot)).not.toBeNull();
});
