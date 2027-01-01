// Web APIs only: tests/draft-list.test.ts runs this on the source with SQLite, and tests/workerd/draft-list.test.ts on the
// built package with D1.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type Entity, INFLECTION_SCOPE, type Scope, entityRef, findConflicts } from "../../src/index.js";
import type { DraftList, FullDraft, Headline } from "../../src/server/drafts.js";
import type { SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import type { DraftsPreview } from "../../src/server/preview.js";
import {
  BLOG,
  BLOG_DE,
  GLOBAL,
  SHARED_DE,
  asSeenNow,
  at,
  dnt,
  marker,
  previewing,
  readingEverything,
  project,
  rule,
  term,
  type EverythingAnswer,
} from "../fixtures.js";
import { conforming } from "./conforming.js";

export interface DraftListHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";

const aRule = (id: string, scope: Scope, text = "Be warm.", ruleId = id, category = ruleId): Entity => ({
  kind: "rule",
  value: rule(id, ruleId, scope, text, { category }),
});
const aTerm = (id: string, scope: Scope, source: string, extra = {}): Entity => ({
  kind: "term",
  value: term(id, scope, source, "x", extra),
});

export function defineDraftListScenario(host: DraftListHost, where: string): void {
  const create = readingEverything(previewing(conforming(host.createConstellation)));
  describe(`the drafts without the state ${where}`, () => {
    let db: SqlDatabase;
    let app: ReturnType<typeof createConstellation>;
    let email: string | null = ADMIN;
    const routes: string[] = [];
    const records: string[] = [];

    async function call<T = EverythingAnswer>(path: string, body?: unknown, key?: string) {
      const init =
        body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const request = new Request(`https://constellation.test${path}`, init);
      if (key) request.headers.set("authorization", `Bearer ${key}`);
      const response = await app.fetch(request);
      return { status: response.status, body: (await response.json()) as T & { error?: string } };
    }
    const state = async () => (await call("/api/everything")).body;
    /** Sends what a window opened just now would: `refs` become the drafts as they are. */
    const act = async <T = EverythingAnswer>(path: string, body: object) => call<T>(path, await asSeenNow(body, state));
    const save = async (...entities: Entity[]) => {
      const { status, body } = await act("/api/drafts", { items: entities.map((after) => ({ after })) });
      expect(status, body.error).toBe(200);
    };
    const publish = async (...refs: string[]) => {
      const { status, body } = await act("/api/publish", { refs, note: "" });
      expect(status, body.error).toBe(200);
    };
    /** The key of a new service account. */
    const keyOf = async (id: string, permission: string) => {
      const grants = [{ project: id, source: "*", locale: "global", permissions: [permission] }];
      const { status, body } = await call<{ key: { secret: string } }>("/api/service-accounts", {
        name: "CI",
        grants,
        key: { name: "CI" },
      });
      expect(status, body.error).toBe(200);
      return body.key.secret;
    };
    const list = async () => (await call<DraftList>("/api/drafts")).body.layers;
    const headlines = async (...refs: string[]) =>
      (await call<{ headlines: Headline[] }>("/api/drafts/headlines", { refs })).body.headlines;
    const full = (ref: string) => call<FullDraft>(`/api/drafts/${encodeURIComponent(ref)}`);

    beforeAll(() => {
      const { db: real, snapshots } = host.storage();
      db = real;
      const formats = [
        { id: "entities", label: "Entities", import: ({ content }: { content: string }) => JSON.parse(content) as Entity[] },
      ];
      app = create({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => (email === null ? null : { email }),
        formats,
        log: (record) => void (routes.push(`${record.route} ${record.status}`), records.push(JSON.stringify(record))),
      });
    });

    beforeEach(async () => {
      email = EDITOR;
      await state();
      email = ADMIN;
      await state();
      await db.batch(["drafts", "requests", "entities", "retired_sources", "releases"].map((table) => ({ sql: `DELETE FROM ${table}` })));
      routes.length = 0;
      records.length = 0;
    });

    it("lists every layer with its drafts, oldest first, and whoever changed most, without a word of what they say", async () => {
      await save(aRule("one", GLOBAL, "A secret text."));
      email = EDITOR;
      await save(aRule("two", GLOBAL), aTerm("cart", SHARED_DE, "Cart"));
      await save(aRule("three", GLOBAL));
      const { drafts } = await state();
      const version = (ref: string) => [ref, drafts.find((d) => d.ref === ref)?.version];
      const layers = await list();
      expect(layers).toEqual([
        { scope: GLOBAL, by: [EDITOR, ADMIN], drafts: ["rule:one", "rule:two", "rule:three"].map(version), conflicts: [] },
        { scope: SHARED_DE, by: [EDITOR], drafts: [version("term:cart")], conflicts: [] },
      ]);
      expect(JSON.stringify(layers)).not.toMatch(/secret|Cart/);
      await act("/api/drafts/discard", { refs: drafts.map((d) => d.ref) });
      expect(await list()).toEqual([]);
    });

    it("lists drafts by the time they were last written, not by where their row is", async () => {
      await save(aRule("one", GLOBAL), aRule("two", GLOBAL), aRule("three", GLOBAL));
      // `one` was inserted first, so its row stays first when it is saved again.
      const times = { one: "3", two: "1", three: "2" };
      await db.batch(
        Object.entries(times).map(([id, time]) => ({ sql: "UPDATE drafts SET at = ? WHERE ref = ?", params: [time, `rule:${id}`] })),
      );
      const [layer] = await list();
      expect(layer?.drafts.map(([ref]) => ref)).toEqual(["rule:two", "rule:three", "rule:one"]);
      expect((await state()).drafts.map((d) => d.ref)).toEqual(layer?.drafts.map(([ref]) => ref));
    });

    it("finds the same conflicts as a publish after imports, several edits, and an approved request of a service account", async () => {
      const odd = 'Ünï “quoted” \\ "x" \u2028 \u{1F600} \ud800 \u0000 </script>';
      const saved = [
        aRule("edited", GLOBAL, odd),
        aRule("kept", GLOBAL, odd),
        ...["older", "newer", "removed"].map((id) => aRule(id, GLOBAL)),
      ];
      await save(...saved);
      await publish(...saved.map(entityRef));
      const imported = [aRule("edited", GLOBAL, "Imported."), aRule("kept", GLOBAL, "Imported."), aRule("new", GLOBAL, odd)];
      expect((await call("/api/import", { format: "entities", scope: GLOBAL, content: JSON.stringify(imported) })).status).toBe(200);
      for (const text of ["Once.", "Twice."]) await save(aRule("edited", GLOBAL, text), aRule("older", GLOBAL, text));
      await act("/api/drafts", { items: [{ ref: "rule:removed", after: null }] });

      const compared = async () => {
        const { workspace, drafts } = await state();
        const conflicts = (await list()).flatMap((l) => l.conflicts);
        expect(conflicts).toEqual(findConflicts(workspace, drafts).map((d) => d.ref));
        return conflicts;
      };
      expect((await state()).drafts).toHaveLength(5);
      expect(await compared()).toEqual([]);

      const key = await keyOf("shared", "glossary:draft");
      const asked = await call<{ id: string }>(
        "/api/v1/requests",
        { items: ["older", "newer"].map((id) => ({ after: aRule(id, GLOBAL, "From a tool.") })) },
        key,
      );
      expect(asked.status, asked.body.error).toBe(200);
      await save(aRule("newer", GLOBAL, "Later."));
      await db.batch([{ sql: "UPDATE drafts SET at = '2999-01-01' WHERE ref = 'rule:newer'" }]);
      const approved = await call(`/api/requests/${asked.body.id}/approve`, {});
      expect(approved.status, approved.body.error).toBe(200);
      // Only a draft from after the request was moved along to what the approval published.
      expect(await compared()).toEqual(["rule:older"]);

      // Other ways an entry can end up different: changed, added and deleted.
      await db.batch([
        ...[aRule("edited", GLOBAL, "Theirs."), aRule("new", GLOBAL, "Theirs.")].map((e, i) => ({
          sql: "INSERT INTO entities (ref, position, entity) VALUES (?, ?, ?) ON CONFLICT(ref) DO UPDATE SET entity = excluded.entity",
          params: [entityRef(e), 9_000_000 + i, JSON.stringify(e)],
        })),
        { sql: "DELETE FROM entities WHERE ref = 'rule:removed'" },
      ]);
      expect((await compared()).toSorted()).toEqual(["rule:edited", "rule:new", "rule:older", "rule:removed"]);
      expect((await act("/api/publish", { refs: ["rule:edited"], note: "" })).body.error).toMatch(/Someone published over/);
    });

    it("never changes without the overview changing: saves, discards, publishes, imports, requests of every outcome, and conflicts", async () => {
      const key = await keyOf("shared", "glossary:draft");
      const look = async () => ({
        list: JSON.stringify((await call<DraftList>("/api/drafts")).body),
        overview: JSON.stringify((await call("/api/overview")).body),
      });
      const pending = async () => (await state()).requests.filter((r) => r.status === "pending").at(-1)?.id ?? "";
      const as = async <T>(who: string, run: () => Promise<T>): Promise<T> => {
        const before = email;
        email = who;
        try {
          return await run();
        } finally {
          email = before;
        }
      };
      const settle = async (action: string, body: object = {}) => {
        const { status, body: answer } = await call(`/api/requests/${await pending()}/${action}`, body);
        expect(status, answer.error).toBe(200);
      };
      const ask = async (...refs: string[]) => {
        const { status, body } = await as(EDITOR, () => act("/api/requests", { refs, note: "" }));
        expect(status, body.error).toBe(200);
      };
      const entities = JSON.stringify([aRule("imported", GLOBAL, "From a file.")]);
      const steps: [string, () => Promise<unknown>][] = [
        ["a save", () => save(aRule("one", GLOBAL, "A."), aRule("two", GLOBAL), aTerm("cart", SHARED_DE, "Cart"))],
        ["the same text saved again", () => save(aRule("one", GLOBAL, "A."))],
        ["a colleague's save", () => as(EDITOR, () => save(aRule("three", GLOBAL)))],
        ["a discard", () => act("/api/drafts/discard", { refs: ["rule:two"] })],
        ["a publish", () => publish("rule:one", "term:cart")],
        ["an import", () => call("/api/import", { format: "entities", scope: GLOBAL, content: entities })],
        ["an edit of what is published", () => as(EDITOR, () => save(aRule("one", GLOBAL, "Mine.")))],
        ["a request", () => ask("rule:three")],
        ["a request sent back", () => settle("return", { comment: "No" })],
        ["a request again, and withdrawn", async () => (await ask("rule:three"), as(EDITOR, () => settle("withdraw")))],
        [
          "a request, a newer draft of it, and its approval",
          async () => (await ask("rule:three"), await as(EDITOR, () => save(aRule("three", GLOBAL, "Newer."))), await settle("approve")),
        ],
        [
          "a tool's request that publishes over a draft",
          async () => {
            const asked = await call<{ id: string }>("/api/v1/requests", { items: [{ after: aRule("one", GLOBAL, "From a tool.") }] }, key);
            expect(asked.status, asked.body.error).toBe(200);
            await call(`/api/requests/${asked.body.id}/approve`, {});
          },
        ],
        [
          "a publish of the drafts that aren't in conflict",
          async () => {
            const conflicts = (await list()).flatMap((l) => l.conflicts);
            expect(conflicts).toEqual(["rule:one"]);
            await publish(...(await state()).drafts.map((d) => d.ref).filter((ref) => !conflicts.includes(ref)));
          },
        ],
      ];
      let before = await look();
      let changed = 0;
      for (const [name, step] of steps) {
        await step();
        const now = await look();
        if (now.list !== before.list) {
          expect(now.overview, name).not.toBe(before.overview);
          changed++;
        }
        before = now;
      }
      // Each step but the one that saves the same text again changes the list, so none was a no-op.
      expect(changed).toBeGreaterThanOrEqual(steps.length - 2);
      expect((await state()).drafts.map((d) => d.ref)).toEqual(["rule:one"]);
    });

    it("names up to 100 drafts, and leaves out those that are gone", async () => {
      const long = `${"x".repeat(118)}${"\u{1F600}".repeat(3)}`;
      await save(aRule("long", GLOBAL, "Be warm.", "long", long), aRule("fits", GLOBAL, "Be warm.", "fits", "y".repeat(120)));
      const { drafts } = await state();
      const found = await headlines("rule:fits", "rule:gone", "rule:long");
      expect(found.map((h) => [h.ref, h.kind, h.title])).toEqual([
        ["rule:long", "New rule", `${"x".repeat(118)}\u{1F600}…`],
        ["rule:fits", "New rule", "y".repeat(120)],
      ]);
      expect(found[0]).toMatchObject({ version: drafts[0]?.version, by: ADMIN, at: drafts[0]?.at });
      expect(JSON.stringify(found)).not.toContain("Be warm");
      const refs = (count: number) => Array.from({ length: count }, (_, i) => `rule:${i}`);
      expect((await call("/api/drafts/headlines", { refs: refs(100) })).status).toBe(200);
      for (const body of [{}, { refs: [] }, { refs: "rule:long" }, { refs: [1] }, { refs: ["x".repeat(301)] }, { refs: refs(101) }])
        expect((await call("/api/drafts/headlines", body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    });

    it("names a marked rule as the marker's own layer sees it, not as another project calls it", async () => {
      await save({ kind: "project", value: project("blog", ["de-DE"]) }, { kind: "project", value: project("www", ["de-DE"]) });
      await save(aRule("w-tone", at("www", "global"), "x", "tone", "Tone at www"), aRule("tone", GLOBAL, "x", "tone", "Tone everywhere"));
      const off: Entity = { kind: "marker", value: marker("m", BLOG_DE, "rules", "tone", "off") };
      await save(off);
      const title = async () => (await headlines(entityRef(off)))[0]?.title;
      expect(await title()).toBe("Rule: Tone everywhere");
      await save(aRule("b-tone", BLOG, "x", "tone", "Tone at blog"));
      expect(await title()).toBe("Rule: Tone at blog");
      const unknown: Entity = { kind: "marker", value: marker("n", BLOG_DE, "rules", "nothing", "off") };
      await save(unknown);
      expect((await headlines(entityRef(unknown)))[0]).toMatchObject({ kind: "Turned off", title: "Rule: nothing" });
    });

    it("names a marker's rule by what it is now: renamed, removed, and also when the marker is reset", async () => {
      const on: Entity = { kind: "marker", value: marker("m", BLOG_DE, "rules", "tone", "off") };
      await save({ kind: "project", value: project("blog", ["de-DE"]) }, aRule("tone", GLOBAL, "x", "tone", "Tone"), on);
      await publish("project:blog", "rule:tone", entityRef(on));
      await act("/api/drafts", { items: [{ ref: entityRef(on), after: null }] });
      const words = async () => (await headlines(entityRef(on)))[0];
      expect(await words()).toMatchObject({ kind: "Reset", title: "Rule: Tone" });
      await save(aRule("tone", GLOBAL, "x", "tone", "Renamed"));
      expect((await words())?.title).toBe("Rule: Renamed");
      await act("/api/drafts", { items: [{ ref: "rule:tone", after: null }] });
      expect((await words())?.title).toBe("Rule: tone");
    });

    it("gives one whole draft, and the nearest layer a new entry overrides", async () => {
      await save({ kind: "project", value: project("blog", ["de-DE"]) });
      await save(aTerm("shared", SHARED_DE, "Cart"), aRule("tone", GLOBAL));
      await publish("project:blog", "term:shared", "rule:tone");
      await save(
        aTerm("other-case", BLOG_DE, "CART"),
        aRule("shared-tone", SHARED_DE, "x", "tone"),
        aRule("own-tone", BLOG_DE, "x", "tone"),
        aRule("alone", BLOG_DE),
      );
      await save(aTerm("any-case", at("blog", "de-DE", "default"), "cART", { ignoreCase: true }));
      const overrides = async (ref: string) => (await full(ref)).body.overrides;
      expect(await overrides("term:other-case")).toBeNull();
      expect(await overrides("term:any-case")).toEqual(BLOG_DE);
      expect(await overrides("rule:own-tone")).toEqual(SHARED_DE);
      expect(await overrides("rule:shared-tone")).toEqual(GLOBAL);
      expect(await overrides("rule:alone")).toBeNull();
      await save(aRule("tone", GLOBAL, "Edited."));
      expect(await overrides("rule:tone")).toBeNull();
      for (const draft of (await state()).drafts) expect((await full(draft.ref)).body.draft).toEqual(draft);

      await save({ kind: "project", value: project("www", ["de-DE"]) }, aTerm("at-www", at("www", "de-DE"), "Cart"));
      expect(await overrides("term:at-www")).toEqual(SHARED_DE);
      // An approval can leave a waiting draft that moves an entry to another layer.
      await save(aTerm("shared", SHARED_DE, "Cart", { translation: "y" }));
      const moved = [JSON.stringify(BLOG_DE), JSON.stringify(aTerm("shared", BLOG_DE, "Cart"))];
      await db.batch([{ sql: "UPDATE drafts SET scope = ?, after = ? WHERE ref = 'term:shared'", params: moved }]);
      expect(await overrides("term:at-www")).toBeNull();
    });

    it("opens a draft of every kind, with the longest id it can have", async () => {
      const long = (c: string) => `-_${c.repeat(98)}`;
      const locale = "de-Latn-DE-1996-u-co-phonebk";
      const shop = project(long("P"), [locale], {
        sources: [
          { id: "default", name: "Default" },
          { id: long("s"), name: "Help" },
        ],
      });
      await save({ kind: "project", value: shop });
      const narrow: Scope = { project: shop.id, source: long("s"), locale };
      const entities: Entity[] = [
        aRule(long("r"), narrow),
        aTerm(long("t"), narrow, "Cart"),
        { kind: "dnt", value: dnt(long("d"), narrow, "Acme") },
        { kind: "marker", value: marker(long("m"), narrow, "terms", "Cart", "off") },
        { kind: "readme", value: { scope: narrow, body: "Hello" } },
        { kind: "inflection", value: { language: "pt", scope: INFLECTION_SCOPE, words: [["livro", "livros"]] } },
      ];
      await save(...entities);
      for (const entity of entities) expect((await full(entityRef(entity))).body.draft?.after, entity.kind).toMatchObject(entity);
      expect((await full(`project:${shop.id}`)).body.draft.after).toMatchObject({ kind: "project", value: { id: shop.id } });
    });

    it("says when a draft is gone, and that no draft has a broken address", async () => {
      expect(await full("rule:gone")).toMatchObject({ status: 404, body: { error: "This draft is no longer there." } });
      for (const broken of ["%E0%A4%A", "%", "rule%3Agone%"]) {
        expect(await call(`/api/drafts/${broken}`)).toMatchObject({ status: 404, body: { error: "Not found" } });
      }
      await headlines("rule:gone");
      await list();
      expect(routes).toEqual([
        "/api/drafts/{ref} 404",
        "other 404",
        "other 404",
        "other 404",
        "/api/drafts/headlines 200",
        "/api/drafts 200",
      ]);
    });

    it("answers odd refs, bodies and addresses with a refusal or nothing, never a 500, and logs no draft text", async () => {
      await save(aRule("tone", GLOBAL, "Secret text.", "tone", "Secret title"));
      const odd = ["rule:tone", "", "a/b?c#d%20é", "\ud800", "\u0000", "*", "x".repeat(300), "rule:tone"];
      for (const refs of [odd, Array.from({ length: 100 }, () => "rule:tone")]) {
        const { status, body } = await call<{ headlines: Headline[] }>("/api/drafts/headlines", { refs });
        expect([status, body.headlines.map((h) => h.ref)]).toEqual([200, ["rule:tone"]]);
      }
      const wrong = [[], null, "rule:tone", 1, { refs: null }, { refs: { length: 1 } }, { refs: [["rule:tone"]] }, { refs: [null] }];
      for (const body of wrong) expect((await call("/api/drafts/headlines", body)).status, JSON.stringify(body)).toBe(400);
      const raw = (init: RequestInit) =>
        app.fetch(new Request("https://constellation.test/api/drafts/headlines", { method: "POST", ...init }));
      expect((await raw({ headers: { "content-type": "application/json" }, body: "{" })).status).toBe(400);
      expect((await raw({ body: '{"refs":["rule:tone"]}' })).status).toBe(415);
      const addresses = ["%", "%ZZ", "%ED%A0%80", "%00", "..%2F..", "%2F", "a".repeat(5000), "rule%253Atone", "rule%3Atone%2F"];
      for (const address of addresses) {
        const { status } = await call(`/api/drafts/${address}`);
        expect(status, address.slice(0, 40)).toBe(404);
      }
      // These two are addresses of their own, for a POST.
      for (const other of ["headlines", "discard"]) expect((await call(`/api/drafts/${other}`)).status, other).toBe(405);
      expect(records.filter((record) => record.includes('"status":500'))).toEqual([]);
      expect(records.join("\n")).not.toMatch(/Secret/);
    });

    it("tells only people who are signed in, never a service account", async () => {
      await save(aRule("tone", GLOBAL));
      const account = await keyOf("shared", "glossary:draft");
      email = null;
      for (const key of [undefined, account])
        for (const [path, body] of [
          ["/api/drafts"],
          ["/api/drafts/headlines", { refs: ["rule:tone"] }],
          ["/api/drafts/rule%3Atone"],
        ] as const) {
          const answer = await call(path, body, key);
          expect([answer.status, Object.keys(answer.body).toSorted()], path).toEqual([401, ["code", "error", "requestId"]]);
        }
    });

    it("gives the preview's first five titles, without what a removal discards, for the note", async () => {
      await save({ kind: "project", value: project("blog", ["de-DE"]) });
      await publish("project:blog");
      const words = ["One", "Two", "Three", "Four", "Five", "Six"];
      await save(aTerm("lost", BLOG_DE, "Lost"));
      await save(...words.map((w) => aTerm(w, SHARED_DE, w)));
      const refs = ["term:lost", ...words.map((w) => `term:${w}`)];
      const titles = async (...some: string[]) => (await act<DraftsPreview>("/api/preview", { refs: some })).body.titles;
      expect(await titles(...refs)).toEqual(["Lost", "One", "Two", "Three", "Four"]);
      await act("/api/drafts", { items: [{ ref: "project:blog", after: null }] });
      expect(await titles(...refs, "project:blog")).toEqual(["One", "Two", "Three", "Four", "Five"]);
    });
  });
}
