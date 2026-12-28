// Web APIs only: tests/seen-drafts.test.ts runs this on the source with SQLite, and tests/workerd/seen-drafts.test.ts on the
// built package with D1.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { type ApprovalRequest, type Change, type Entity, deletionImpact, previewDigest } from "../../src/index.js";
import type { ConstellationState, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { saveDraft } from "../../src/server/store.js";
import { GLOBAL, at, project, rule, term } from "../fixtures.js";

export interface SeenDraftsHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";
const UNSEEN = /^This didn't go through, because some of these drafts changed or are gone since you opened them\./;

const PUBLISH = "/api/publish";
const REQUEST = "/api/requests";
const DISCARD = "/api/drafts/discard";

export function defineSeenDraftsScenario(host: SeenDraftsHost, where: string): void {
  describe(`acting only on the drafts someone saw ${where}`, () => {
    let db: SqlDatabase;
    let app: ReturnType<typeof createConstellation>;
    let email = ADMIN;
    /** Runs once, after a request read the drafts and before it writes. */
    let beforeWrite: (() => Promise<unknown>) | undefined;

    async function call(path: string, body?: unknown) {
      const init =
        body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
      return { status: response.status, body: (await response.json()) as ConstellationState & { error?: string } };
    }
    const state = async () => (await call("/api/state")).body;
    const save = async (id: string, text: string) => {
      const after: Entity = { kind: "rule", value: rule(id, id, GLOBAL, text) };
      expect((await call("/api/drafts", { items: [{ after }] })).status).toBe(200);
    };
    const saveEntity = async (after: Entity) => expect((await call("/api/drafts", { items: [{ after }] })).status).toBe(200);
    const textOf = (entity: Entity | null | undefined) => (entity?.kind === "rule" ? entity.value.instruction : undefined);
    const draftOf = async (id: string) => {
      const draft = (await state()).drafts.find((d) => d.ref === `rule:${id}`);
      if (!draft) throw new Error(`No draft of ${id}`);
      return draft;
    };
    /** Everything an action could change. */
    const stored = async () => {
      const { workspace, drafts, releases, requests, events } = await state();
      return { workspace, drafts, releases, requests, events };
    };
    const refused = async (path: string, drafts: unknown[]) => {
      const before = await stored();
      expect(await call(path, { drafts, note: "" }), path).toMatchObject({
        status: 409,
        body: { error: expect.stringMatching(UNSEEN) as string },
      });
      expect(await stored(), path).toEqual(before);
    };
    const pendingId = async () => (await state()).requests.find((r) => r.status === "pending")?.id ?? "none";

    beforeAll(() => {
      const { db: real, snapshots } = host.storage();
      db = {
        all: (sql, params) => real.all(sql, params),
        async batch(statements) {
          const interfere = beforeWrite;
          beforeWrite = undefined;
          await interfere?.();
          await real.batch(statements);
        },
      };
      app = host.createConstellation({ db, snapshots, admins: [ADMIN], identity: async () => ({ email }), log: () => {} });
    });

    beforeEach(async () => {
      email = EDITOR;
      await state();
      email = ADMIN;
      await state();
      await db.batch(["drafts", "requests", "entities", "retired_sources"].map((table) => ({ sql: `DELETE FROM ${table}` })));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([PUBLISH, REQUEST, DISCARD])("%s refuses all of it when one draft changed, and works on what's there now", async (path) => {
      await save("tone", "Be warm.");
      await save("dates", "Write dates in full.");
      const seen = (await state()).drafts;
      email = EDITOR;
      await save("tone", "Be brief.");
      email = ADMIN;
      await refused(path, seen);
      expect((await call(path, { drafts: (await state()).drafts, note: "" })).status).toBe(200);
      expect((await state()).drafts).toEqual([]);
    });

    it("publishes and asks for exactly the texts someone saw, and a request keeps no version", async () => {
      await save("tone", "Be warm.");
      expect((await call(REQUEST, { drafts: [await draftOf("tone")], note: "" })).status).toBe(200);
      const { changes } = (await call(`/api/requests/${await pendingId()}`)).body as unknown as ApprovalRequest;
      expect(changes.map((c) => textOf(c.after))).toEqual(["Be warm."]);
      expect(changes[0]).not.toHaveProperty("version");
      await save("dates", "Write dates in full.");
      const published = await call(PUBLISH, { drafts: [await draftOf("dates")], note: "" });
      expect(published.body.workspace.rules.map((r) => r.instruction)).toEqual(["Write dates in full."]);
    });

    it.each([PUBLISH, REQUEST])("%s refuses when one draft is gone, however it went", async (path) => {
      for (const taken of [PUBLISH, REQUEST, DISCARD]) {
        await save("tone", `Be warm, ${taken}.`);
        await save("dates", `Write dates in full, ${taken}.`);
        const seen = (await state()).drafts;
        expect((await call(taken, { drafts: [await draftOf("tone")], note: "" })).status).toBe(200);
        await refused(path, seen);
        await refused(
          path,
          seen.filter((d) => d.ref === "rule:tone"),
        );
      }
    });

    it("discards the rest when one is already gone", async () => {
      await save("tone", "Be warm.");
      await save("dates", "Write dates in full.");
      const { drafts } = await state();
      await call(DISCARD, { drafts: [await draftOf("tone")] });
      expect((await call(DISCARD, { drafts })).body.drafts).toEqual([]);
      expect((await call(DISCARD, { drafts })).status).toBe(200);
      expect((await call(DISCARD, { drafts: [] })).status).toBe(200);
    });

    it("doesn't take a new draft of the same entry for the discarded one", async () => {
      await save("tone", "Be warm.");
      const seen = [await draftOf("tone")];
      await call(DISCARD, { drafts: seen });
      await save("tone", "Be warm.");
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, seen);
    });

    it("tells two saves in one millisecond apart", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T10:00:00.000Z") });
      await save("tone", "Be warm.");
      const seen = await draftOf("tone");
      await save("tone", "Be brief.");
      const now = await draftOf("tone");
      expect([now.id, now.at]).toEqual([seen.id, seen.at]);
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, [seen]);
    });

    it("notices that approving a request rewrote the draft, which keeps its id and time", async () => {
      await save("tone", "Be warm.");
      await call(REQUEST, { drafts: [await draftOf("tone")], note: "" });
      await save("tone", "Be brief.");
      const seen = await draftOf("tone");
      expect((await call(`/api/requests/${await pendingId()}/approve`, {})).status).toBe(200);
      const now = await draftOf("tone");
      expect([now.id, now.at]).toEqual([seen.id, seen.at]);
      expect([textOf(seen.before), textOf(now.before)]).toEqual([undefined, "Be warm."]);
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, [seen]);
      expect((await call(PUBLISH, { drafts: [now], note: "" })).status).toBe(200);
    });

    it.each(["withdraw", "return"])("notices drafts a request put back or merged: %s", async (action) => {
      await save("tone", "Be warm.");
      const asked = await draftOf("tone");
      await call(REQUEST, { drafts: [asked], note: "" });
      await save("tone", "Be brief.");
      const newer = await draftOf("tone");
      expect((await call(`/api/requests/${await pendingId()}/${action}`, { comment: "" })).status).toBe(200);
      expect(textOf((await draftOf("tone")).after)).toBe("Be brief.");
      for (const path of [PUBLISH, REQUEST, DISCARD]) for (const seen of [asked, newer]) await refused(path, [seen]);
    });

    it.each([PUBLISH, REQUEST, DISCARD])("%s keeps an edit that lands between its check and its write", async (path) => {
      await save("tone", "Be warm.");
      const seen = [await draftOf("tone")];
      const { workspace, releases, requests } = await state();
      beforeWrite = () => save("tone", "Be brief.");
      expect(await call(path, { drafts: seen, note: "" })).toMatchObject({
        status: 409,
        body: { error: expect.stringMatching(UNSEEN) as string },
      });
      expect(await state()).toMatchObject({ workspace, releases, requests });
      expect(textOf((await draftOf("tone")).after)).toBe("Be brief.");
    });

    it.each([PUBLISH, REQUEST])("%s writes nothing when its draft goes between its check and its write", async (path) => {
      await save("tone", "Be warm.");
      const seen = [await draftOf("tone")];
      const { workspace, releases, requests } = await state();
      beforeWrite = () => call(DISCARD, { drafts: seen });
      expect((await call(path, { drafts: seen, note: "" })).status).toBe(409);
      expect(await state()).toMatchObject({ workspace, releases, requests, drafts: [] });
    });

    it.each([PUBLISH, REQUEST, DISCARD])("%s tells a tab from before the update to reload", async (path) => {
      await save("tone", "Be warm.");
      const before = await stored();
      expect(await call(path, { refs: ["rule:tone"], note: "" })).toMatchObject({
        status: 400,
        body: { error: "This page is from before an update. Reload it, then try again." },
      });
      for (const drafts of [["rule:tone"], [{ ref: "rule:tone" }], [{ ref: "rule:tone", version: 1 }]])
        expect((await call(path, { drafts })).status).toBe(400);
      expect(await stored()).toEqual(before);
    });

    it("gives a new version to a draft written by a copy of the app from before versions", async () => {
      await save("tone", "Be warm.");
      const seen = await draftOf("tone");
      await db.batch([{ sql: "UPDATE drafts SET after = replace(after, 'warm', 'brief')" }]);
      expect(textOf((await draftOf("tone")).after)).toBe("Be brief.");
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, [seen]);
      const { ref, id, scope, after, by, at } = await draftOf("tone");
      await db.batch([
        { sql: "DELETE FROM drafts" },
        {
          sql: "INSERT INTO drafts (ref, id, scope, after, by, at) VALUES (?, ?, ?, ?, ?, ?)",
          params: [ref, id, JSON.stringify(scope), JSON.stringify(after), by, at],
        },
      ]);
      expect((await draftOf("tone")).version).toMatch(/^[0-9a-f]{16}$/);
    });

    it("takes drafts from before the update as they are, until someone edits them", async () => {
      await save("tone", "Be warm.");
      await db.batch([{ sql: "UPDATE drafts SET version = ''" }]);
      const old = await draftOf("tone");
      await save("tone", "Be brief.");
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, [old]);
      await db.batch([{ sql: "UPDATE drafts SET version = ''" }]);
      expect((await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" })).status).toBe(200);
    });

    it.each([PUBLISH, REQUEST, DISCARD])(
      "%s refuses a ref listed twice with different versions, and odd bodies, and changes nothing",
      async (path) => {
        await save("tone", "Be warm.");
        await save("dates", "Write dates in full.");
        const [tone, dates] = (await state()).drafts;
        if (!tone || !dates) throw new Error("No drafts");
        const before = await stored();
        const odd = "rule:t'\"; DROP TABLE drafts; --\n\u{1F600}\u0000";
        const refusals: unknown[][] = [
          [tone, { ...tone, version: "0000000000000000" }],
          [{ ...tone, version: "' OR 1=1 --" }, dates],
          [{ ...tone, version: "" }],
          [tone, dates, { ref: odd, version: "x" }],
        ];
        // A gone draft is fine to discard, so only the ones that name a real draft with a wrong version count there.
        for (const drafts of path === DISCARD ? refusals.slice(0, 3) : refusals) await refused(path, drafts);
        for (const drafts of [
          null,
          "rule:tone",
          7,
          {},
          [null],
          [[tone]],
          [{ ...tone, ref: "x".repeat(301) }],
          [{ ...tone, version: "x".repeat(101) }],
        ])
          expect((await call(path, { drafts })).status, JSON.stringify(drafts)).toBe(400);
        expect((await call(path, {})).status).toBe(400);
        expect((await call(path, null)).status).toBeGreaterThanOrEqual(400);
        expect(await stored()).toEqual(before);
        // The same draft twice with the same version is one draft.
        expect((await call(path, { drafts: [tone, dates, tone], note: "" })).status).toBe(200);
        expect((await state()).drafts).toEqual([]);
      },
    );

    it("discards odd refs and a huge list of gone drafts without harm", async () => {
      await save("tone", "Be warm.");
      const gone = Array.from({ length: 5000 }, (_, i) => ({ ref: `rule:"'\n\u00e9${i}`, version: "ab" }));
      const kept = await state();
      expect((await call(DISCARD, { drafts: gone })).status).toBe(200);
      expect((await state()).drafts).toEqual(kept.drafts);
    });

    it("sees a save that changes nothing as a new draft", async () => {
      await save("tone", "Be warm.");
      const seen = await draftOf("tone");
      await save("tone", "Be warm.");
      expect((await draftOf("tone")).version).not.toBe(seen.version);
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, [seen]);
    });

    it.each([PUBLISH, REQUEST])("%s: of two at once with the same drafts, one wins and nothing is doubled", async (path) => {
      await save("tone", "Be warm.");
      await save("dates", "Write dates in full.");
      const { drafts } = await state();
      const events = Number((await db.all("SELECT COUNT(*) AS n FROM events"))[0]?.n);
      const answers = await Promise.all([call(path, { drafts, note: "" }), call(path, { drafts, note: "" })]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const now = await state();
      expect(now.drafts).toEqual([]);
      expect([now.workspace.rules.length, now.requests.filter((r) => r.status === "pending").length]).toEqual(
        path === PUBLISH ? [2, 0] : [0, 1],
      );
      expect(await db.all("SELECT COUNT(*) AS n FROM events")).toEqual([{ n: events + 1 }]);
    });

    it("discards: of two at once with the same drafts, both are fine and nothing else goes", async () => {
      await save("tone", "Be warm.");
      const { drafts } = await state();
      await save("dates", "Write dates in full.");
      const [dates] = (await state()).drafts.filter((d) => d.ref === "rule:dates");
      const answers = await Promise.all([call(DISCARD, { drafts }), call(DISCARD, { drafts })]);
      expect(answers.map((a) => a.status)).toEqual([200, 200]);
      expect((await state()).drafts).toEqual([dates]);
    });

    it("publishes and discards thousands of drafts at once, and one change among them refuses all", async () => {
      const entities = (text: string) =>
        Array.from({ length: 3000 }, (_, i): Entity => ({ kind: "rule", value: rule(`r${i}`, `r${i}`, GLOBAL, `${text} ${i}`) }));
      const saveAll = async (text: string) =>
        expect((await call("/api/drafts", { items: entities(text).map((after) => ({ after })) })).status).toBe(200);
      for (const path of [PUBLISH, REQUEST, DISCARD]) {
        await saveAll(path);
        const { drafts } = await state();
        expect(drafts).toHaveLength(3000);
        await save("r2999", "Changed.");
        expect((await call(path, { drafts, note: "" })).status, path).toBe(409);
        expect((await state()).drafts).toHaveLength(3000);
        expect((await call(path, { drafts: (await state()).drafts, note: "" })).status, path).toBe(200);
        expect((await state()).drafts, path).toEqual([]);
        await db.batch([{ sql: "DELETE FROM requests" }, { sql: "DELETE FROM entities" }]);
      }
    });

    describe("removals", () => {
      const SHOP_DE = at("shop", "de-DE");
      const confirmOf = async (drafts: Change[]) => {
        const now = await state();
        return previewDigest(now.workspace, drafts, deletionImpact(now, drafts));
      };
      /** A published project with a term, then drafts that remove it, edit the term and set a rule. */
      async function removing() {
        await saveEntity({ kind: "project", value: project("shop", ["de-DE"]) });
        await saveEntity({ kind: "term", value: term("basket", SHOP_DE, "Basket", "Korb") });
        const first = await state();
        expect((await call(PUBLISH, { drafts: first.drafts, note: "" })).status).toBe(200);
        await saveEntity({ kind: "term", value: term("basket", SHOP_DE, "Basket", "Warenkorb") });
        await saveEntity({ kind: "rule", value: rule("tone", "tone", GLOBAL, "Be warm.") });
        expect((await call("/api/drafts", { items: [{ ref: "project:shop", after: null }] })).status).toBe(200);
        return state();
      }

      it.each(["rule:tone", "term:basket"])("%s changing during the write refuses a removal published with other drafts", async (ref) => {
        const all = (await removing()).drafts;
        // The term draft is inside the removed scope: it isn't published, the removal discards it.
        const seen = all.filter((d) => d.ref !== "term:basket");
        const confirm = await confirmOf(seen);
        // The server computes it from drafts without versions.
        expect(await confirmOf(seen.map(({ version: _version, ...change }) => change))).toBe(confirm);
        const before = await stored();
        // Someone else's edit inside the removed scope, which the draft route would refuse once the removal is a draft.
        const inside = all.find((d) => d.ref === "term:basket");
        if (!inside?.after) throw new Error("No term draft");
        const { version: _version, ...change } = inside;
        const edited = saveDraft({
          ...change,
          at: new Date().toISOString(),
          after: { kind: "term", value: term("basket", SHOP_DE, "Basket", "Korb!") },
        });
        beforeWrite = () => (ref === "rule:tone" ? save("tone", "Be brief.") : db.batch([edited]));
        expect((await call(PUBLISH, { drafts: seen, note: "", confirm })).status).toBe(409);
        const now = await state();
        expect([now.workspace, now.releases, now.retiredSources, now.requests]).toEqual([
          before.workspace,
          before.releases,
          [],
          before.requests,
        ]);
        expect(now.drafts.map((d) => d.ref).sort()).toEqual(["project:shop", "rule:tone", "term:basket"]);
        // Looking again, the new drafts go through, and the removal takes the term draft with it.
        const fresh = (await state()).drafts.filter((d) => d.ref !== "term:basket");
        expect((await call(PUBLISH, { drafts: fresh, note: "", confirm: await confirmOf(fresh) })).status).toBe(200);
        expect(await state()).toMatchObject({ drafts: [], workspace: { projects: {} } });
      });
    });

    it("refuses a publish whose draft an approval rewrote in between", async () => {
      await save("tone", "Be warm.");
      await call(REQUEST, { drafts: [await draftOf("tone")], note: "" });
      await save("tone", "Be brief.");
      const seen = [await draftOf("tone")];
      const id = await pendingId();
      beforeWrite = () => call(`/api/requests/${id}/approve`, {});
      expect((await call(PUBLISH, { drafts: seen, note: "" })).status).toBe(409);
      const now = await state();
      expect(now.workspace.rules.map((r) => r.instruction)).toEqual(["Be warm."]);
      expect(textOf((await draftOf("tone")).after)).toBe("Be brief.");
      expect((await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" })).status).toBe(200);
      expect((await state()).workspace.rules.map((r) => r.instruction)).toEqual(["Be brief."]);
    });

    it("upgrades a database with drafts and a pending request, and they work as they are", async () => {
      await save("tone", "Be warm.");
      await call(REQUEST, { drafts: [await draftOf("tone")], note: "" });
      await save("dates", "Write dates in full.");
      await save("tone", "Be brief.");
      await db.batch([
        { sql: "DROP TRIGGER drafts_version_new" },
        { sql: "DROP TRIGGER drafts_version_changed" },
        { sql: "ALTER TABLE drafts DROP COLUMN version" },
        { sql: "DELETE FROM schema_version WHERE version >= 17" },
      ]);
      const upgraded = host.createConstellation({
        db,
        snapshots: host.storage().snapshots,
        admins: [ADMIN],
        identity: async () => ({ email }),
        log: () => {},
      });
      const old = app;
      app = upgraded;
      try {
        const { drafts, requests } = await state();
        expect(drafts.map((d) => [d.ref, d.version])).toEqual([
          ["rule:dates", ""],
          ["rule:tone", ""],
        ]);
        expect(requests.filter((r) => r.status === "pending")).toHaveLength(1);
        expect((await call(PUBLISH, { drafts: drafts.filter((d) => d.ref === "rule:dates"), note: "" })).status).toBe(200);
        // Approving rewrites the other draft, and that one gets a version.
        expect((await call(`/api/requests/${await pendingId()}/approve`, {})).status).toBe(200);
        expect((await draftOf("tone")).version).toMatch(/^[0-9a-f]{16}$/);
        expect((await call(DISCARD, { drafts })).status).toBe(409);
      } finally {
        app = old;
      }
    });
  });
}
