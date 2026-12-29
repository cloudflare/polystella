import type { ConstellationState } from "@cloudflare/polystella-constellation/server";

import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { DraftsPreview } from "../../packages/constellation/src/server/preview.js";
import { at, project, readingEverything, term } from "../../packages/constellation/tests/fixtures.js";

// D1 runs the SQL that a preview and a removal use (json_each, GLOB, json_extract over JSON columns) in its own engine, so a
// removal's preview, its fingerprint and the write that checks it run here too, not only on SQLite.

const app = readingEverything(createConstellation)({
  db: d1(env.DB),
  snapshots: r2(env.SNAPSHOTS),
  admins: ["inger@example.com"],
  identity: async () => ({ email: "inger@example.com" }),
  log: () => {},
});

async function call<T = ConstellationState>(path: string, body?: unknown) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
  return { status: response.status, body: (await response.json()) as T & { error?: string; code?: string } };
}

const count = async (table: string, where = "1"): Promise<number> =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<number>("n")) ?? -1;
const inApp = "ref GLOB 'term:*' AND json_extract(entity, '$.value.scope.source') = 'app'";
const seen = (drafts: ConstellationState["drafts"]) => drafts.map(({ ref, version }) => ({ ref, version }));

/** Published entries, put in the database the way a publish does. The app has to have opened first, to create the tables. */
async function publishedAlready(entities: { kind: string; value: { id: string } }[]): Promise<void> {
  await call("/api/state");
  await env.DB.batch(
    entities.map(({ kind, value }, i) =>
      env.DB.prepare("INSERT INTO entities (ref, position, entity) VALUES (?, ?, ?)").bind(
        `${kind}:${value.id}`,
        i + 1,
        JSON.stringify({ kind, value }),
      ),
    ),
  );
}

describe("previewing and publishing a removal on D1", () => {
  it("shows what deleting a source removes, refuses once something landed in it, and publishes what the new preview shows", async () => {
    const sources = [
      { id: "default", name: "Site" },
      { id: "app", name: "App" },
    ];
    const smaller = project("shop", ["de-DE"], { sources: sources.slice(0, 1) });
    const words = Array.from({ length: 10 }, (_, i) =>
      term(`w${i}`, at("shop", "de-DE", i < 9 ? "app" : "default"), `cart ${i}`, `Korb ${i}`),
    );
    await publishedAlready([
      { kind: "project", value: project("shop", ["de-DE"], { sources }) },
      ...words.map((value) => ({ kind: "term", value })),
    ]);
    await env.DB.prepare("INSERT INTO source_delivery (project, source, pin) VALUES ('shop', 'app', 1)").run();
    expect(await count("entities", inApp)).toBe(9);

    const { body: opened } = await call("/api/state");
    const base = { kind: "project", value: opened.workspace.projects.shop };
    expect((await call("/api/drafts", { items: [{ after: { kind: "project", value: smaller }, base }] })).status).toBe(200);
    const { body: removing } = await call("/api/state");
    const shown = (await call<DraftsPreview>("/api/preview", { drafts: seen(removing.drafts) })).body;
    expect(shown.publish?.removes?.lines[0]).toMatchObject({ text: "Deletes 9 published entries", more: 1 });
    expect(shown.publish?.removes?.lines[0]?.items).toHaveLength(8);
    expect(shown.publish?.removes?.lines.map((l) => l.text)).toContain("shop · App's pin on release 1 goes with it");

    // Someone's draft of a word in the source lands while the person reads. The app wouldn't save it there once the removal is drafted.
    const late = term("late", at("shop", "de-DE", "app"), "late", "spät");
    await env.DB.prepare(
      "INSERT INTO drafts (ref, id, scope, before, after, by, at) VALUES ('term:late', 'late', ?, NULL, ?, 'ada', '2026-12-30')",
    )
      .bind(JSON.stringify(late.scope), JSON.stringify({ kind: "term", value: late }))
      .run();
    const before = [await count("entities"), await count("drafts"), await count("releases"), await count("source_delivery")];
    const refused = await call("/api/publish", { drafts: seen(removing.drafts), fingerprint: shown.publish?.fingerprint });
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringMatching(/^What this removes changed since it was reviewed/)]);
    expect([await count("entities"), await count("drafts"), await count("releases"), await count("source_delivery")]).toEqual(before);

    const again = (await call<DraftsPreview>("/api/preview", { drafts: seen(removing.drafts) })).body;
    expect(again.publish?.removes?.lines.map((l) => l.text)).toContain("Discards 1 draft");
    expect(again.publish?.fingerprint).not.toBe(shown.publish?.fingerprint);
    const done = await call("/api/publish", { drafts: again.publish?.drafts, fingerprint: again.publish?.fingerprint });
    expect([done.status, done.body.error]).toEqual([200, undefined]);
    expect([await count("entities", inApp), await count("drafts"), await count("source_delivery")]).toEqual([0, 0, 0]);
    expect(await count("entities", "ref GLOB 'term:*'")).toBe(1);
    expect(await count("publishes")).toBe(1);
  });

  it("says that someone else published, with its own code, and writes nothing", async () => {
    await publishedAlready([{ kind: "project", value: project("blog", ["de-DE"]) }]);
    for (const i of [1, 2]) {
      const after = { kind: "term", value: term(`p${i}`, at("blog", "de-DE"), `cart ${i}`, `Korb ${i}`) };
      expect((await call("/api/drafts", { items: [{ after, base: null }] })).status).toBe(200);
    }
    const [mine, theirs] = seen((await call("/api/state")).body.drafts);
    const preview = (await call<DraftsPreview>("/api/preview", { drafts: [mine] })).body;
    const other = (await call<DraftsPreview>("/api/preview", { drafts: [theirs] })).body;
    expect((await call("/api/publish", other.publish)).status).toBe(200);
    const before = [await count("entities"), await count("drafts")];
    const refused = await call("/api/publish", { drafts: [mine], fingerprint: preview.publish?.fingerprint });
    expect([refused.status, refused.body.code]).toEqual([409, "PUBLISHED_SINCE"]);
    expect([await count("entities"), await count("drafts")]).toEqual(before);
  });
});
