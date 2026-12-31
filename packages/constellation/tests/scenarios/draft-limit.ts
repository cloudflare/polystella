// Web APIs only: tests/draft-limit.test.ts runs this on the source with SQLite, and tests/workerd/draft-limit.test.ts on the
// built package with D1. Every size comes from MAX_DRAFT_BYTES, so another limit changes no test.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type Change, type Entity, type Rule, entityRef } from "../../src/index.js";
import type { SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { MAX_DRAFT_BYTES, saveDraft } from "../../src/server/store.js";
import { asSeenNow, previewing, readingEverything, type EverythingAnswer } from "../fixtures.js";
import { conforming } from "./conforming.js";

export interface DraftLimitHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";
const OUTSIDER = "bob@example.com";
const LONGEST = 50_000;
const SCOPE = { project: "shared", source: "all", locale: "global" };
const FULL =
  /^There is no room for this in the drafts\. Publish or discard drafts first, or save less at once\. All drafts together can take \d+ MB, and take [\d.]+ MB now\.$/;
const STAYS =
  /^This request stays pending\. The changes would go back to the drafts, and there is no room for them\. Publish or discard drafts first\. All drafts/;

const rule = (id: string, instruction: string): Entity & { value: Rule } => ({
  kind: "rule",
  value: { id, ruleId: id, scope: SCOPE, category: id, instruction, send: "always", terms: [], pattern: "" },
});
const save = (...entities: Entity[]) => ({ items: entities.map((after) => ({ after })) });

export function defineDraftLimitScenario(host: DraftLimitHost, where: string): void {
  const create = readingEverything(previewing(conforming(host.createConstellation)));
  // Filling 10 MB several times takes a slow machine more than the usual 5 seconds.
  describe(`the limit for all drafts together ${where}`, { timeout: 60_000 }, () => {
    let db: SqlDatabase;
    let app: ReturnType<typeof createConstellation>;
    let email = ADMIN;

    async function call(
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<{ status: number; body: EverythingAnswer & { error?: string; id: string } }> {
      body = await asSeenNow(body, async () => (await call("/api/everything")).body);
      const init =
        body === undefined
          ? {}
          : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
      return { status: response.status, body: (await response.json()) as EverythingAnswer & { error?: string; id: string } };
    }

    /** What the drafts take, counted here rather than by the database. Their versions don't count. */
    async function taken(): Promise<number> {
      const rows = await db.all("SELECT ref, id, scope, before, after, by, at FROM drafts");
      return rows
        .flatMap((row) => Object.values(row))
        .reduce<number>((sum, v) => sum + new TextEncoder().encode(String(v ?? "")).length, 0);
    }

    /** Fills the drafts until exactly `free` bytes are left. */
    async function fill(free: number): Promise<void> {
      const start = await taken();
      await call("/api/drafts", save(rule("last", "x")));
      // What one filler takes, whatever drafts were there before.
      const each = (await taken()) - start + LONGEST;
      const count = Math.floor((MAX_DRAFT_BYTES - free - each) / each);
      for (let i = 0; i < count; i += 100) {
        const some = Array.from({ length: Math.min(100, count - i) }, (_, j) =>
          rule(`f${String(i + j).padStart(3, "0")}`, "x".repeat(LONGEST)),
        );
        expect((await call("/api/drafts", save(...some))).status).toBe(200);
      }
      let left = MAX_DRAFT_BYTES - free - (await taken());
      for (let i = 0; left > LONGEST - 1; i++) {
        const before = await taken();
        await call("/api/drafts", save(rule(`g${i}`, "x".repeat(LONGEST / 2))));
        left -= (await taken()) - before;
      }
      expect((await call("/api/drafts", save(rule("last", "x".repeat(1 + left))))).status).toBe(200);
      expect(await taken()).toBe(MAX_DRAFT_BYTES - free);
    }

    /** `path` is refused for lack of room and writes nothing. */
    async function refused(path: string, body: unknown, message: RegExp): Promise<void> {
      const before = await taken();
      const answer = await call(path, body);
      expect(answer).toMatchObject({ status: 413, body: { error: expect.stringMatching(message) as string } });
      expect(await taken()).toBe(before);
    }

    const reset = () => db.batch([{ sql: "DELETE FROM drafts" }, { sql: "DELETE FROM requests" }]);
    /** Text with every width of character, and a lone surrogate, which JSON writes as six escaped bytes. */
    const wide = (repeats: number) => "x😀é語\ud800".repeat(repeats);

    /** The editor asks for approval of `entities`, which leaves the drafts. Resolves to the request's id. */
    async function ask(...entities: Entity[]): Promise<string> {
      email = EDITOR;
      await call("/api/drafts", save(...entities));
      const asked = await call("/api/requests", { refs: entities.map(entityRef) });
      expect(asked, asked.body.error).toMatchObject({ status: 200 });
      email = ADMIN;
      return pendingId();
    }

    /**
     * Runs `act` after `prepare` three times: with room for it, with a byte less than it adds (refused, nothing written),
     * and with exactly as much (it fits, and the drafts take the limit to the byte).
     */
    async function exactly(prepare: () => Promise<void>, act: () => Promise<{ status: number }>, stays?: () => Promise<void>) {
      await reset();
      await prepare();
      const start = await taken();
      expect((await act()).status).toBe(200);
      const added = (await taken()) - start;
      expect(added).toBeGreaterThan(0);
      for (const free of [added - 1, added]) {
        await reset();
        await prepare();
        await fill(free);
        const before = await taken();
        const answer = await act();
        if (free < added) {
          expect(answer.status, `${free} free`).toBe(413);
          expect(await taken()).toBe(before);
          await stays?.();
        } else {
          expect(answer.status, `${free} free`).toBe(200);
          expect(await taken()).toBe(MAX_DRAFT_BYTES);
        }
      }
    }

    const pendingId = async () => (await call("/api/everything")).body.requests.find((r) => r.status === "pending")?.id ?? "none";

    beforeAll(async () => {
      const { db: database, snapshots } = host.storage();
      db = database;
      app = create({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email }),
        formats: [{ id: "entities", label: "Entities", import: ({ content }) => JSON.parse(content) as Entity[] }],
        log: () => {},
      });
      await call("/api/drafts", save(rule("published", "x".repeat(1_000))));
      expect((await call("/api/publish", { refs: ["rule:published"] })).status).toBe(200);
      for (const person of [EDITOR, OUTSIDER]) await call("/api/people", { email: person, name: person, grants: [] });
    });

    beforeEach(async () => {
      email = ADMIN;
      await db.batch([{ sql: "DELETE FROM drafts" }, { sql: "DELETE FROM requests" }]);
    });

    it("saves up to the last byte, and refuses one more", async () => {
      await fill(0);
      await refused("/api/drafts", save(rule("last", "x".repeat(LONGEST))), FULL);
      const last = (await call("/api/everything")).body.drafts.find((d) => d.ref === "rule:last")?.after as { value: Rule };
      await refused("/api/drafts", save(rule("last", `${last.value.instruction}x`)), FULL);
      // The same size as before fits.
      expect((await call("/api/drafts", save(rule("last", last.value.instruction)))).status).toBe(200);
    });

    it("counts bytes, not characters", async () => {
      await fill(20_000);
      await refused("/api/drafts", save(rule("wide", "語".repeat(10_000))), FULL);
      expect((await call("/api/drafts", save(rule("narrow", "x".repeat(10_000))))).status).toBe(200);
    });

    it("counts only the difference for a draft that's replaced", async () => {
      await fill(1_000);
      expect((await call("/api/drafts", save(rule("f000", `y${"x".repeat(LONGEST - 1)}`)))).status).toBe(200);
      // One that shrinks makes room for one that's new, in the same save.
      expect((await call("/api/drafts", save(rule("f000", "short"), rule("new", "x".repeat(40_000))))).status).toBe(200);
    });

    it("refuses deleting a published entry without room for its draft, but always lets go of a new one", async () => {
      await fill(500);
      await refused("/api/drafts", { items: [{ ref: "rule:published", after: null }] }, FULL);
      expect((await call("/api/drafts", { items: [{ ref: "rule:f000", after: null }] })).status).toBe(200);
      expect((await call("/api/drafts", { items: [{ ref: "rule:published", after: null }] })).status).toBe(200);
    });

    it("over the limit already, still loads, shrinks, discards, publishes and asks for approval", async () => {
      await fill(0);
      const more = ["over", "discard", "publish", "request"].map((id): Change => {
        const after = rule(id, "x".repeat(LONGEST));
        return { id, ref: entityRef(after), scope: SCOPE, before: null, after, by: ADMIN, at: "2026-12-28T10:00:00.000Z" };
      });
      await db.batch(more.map(saveDraft));
      expect((await call("/api/everything")).status).toBe(200);
      await refused("/api/drafts", save(rule("new", "x")), FULL);
      expect((await call("/api/drafts", save(rule("over", "x".repeat(LONGEST - 1))))).status).toBe(200);
      for (const [path, ref] of [
        ["/api/drafts/discard", "rule:discard"],
        ["/api/publish", "rule:publish"],
        ["/api/requests", "rule:request"],
      ] as const) {
        expect(await taken(), path).toBeGreaterThan(MAX_DRAFT_BYTES);
        expect((await call(path, { refs: [ref] })).status, path).toBe(200);
      }
    });

    it("lets only one of two saves at once through when there's room for one", async () => {
      await fill(40_000);
      const answers = await Promise.all(["left", "right"].map((id) => call("/api/drafts", save(rule(id, "x".repeat(30_000))))));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 413]);
      expect(await taken()).toBeLessThanOrEqual(MAX_DRAFT_BYTES);
    });

    it("saves an import whole or not at all", async () => {
      await fill(50_000);
      const file = (...sizes: number[]) => ({
        format: "entities",
        scope: SCOPE,
        content: JSON.stringify(sizes.map((size, i) => rule(`import-${i}`, "x".repeat(size)))),
      });
      await refused("/api/import", file(20_000, 20_000, 20_000), FULL);
      const imported = await call("/api/import", file(20_000, 20_000));
      expect(imported).toMatchObject({ status: 200, body: { imported: 2 } });
    });

    it("keeps a request pending when its changes don't fit back into the drafts", async () => {
      await call("/api/people", { email: EDITOR, name: "Roberta", grants: [] });
      email = EDITOR;
      await call("/api/drafts", save(rule("asked", "x".repeat(20_000))));
      await call("/api/requests", { refs: ["rule:asked"] });
      const id = await pendingId();
      await fill(10_000);
      await refused(`/api/requests/${id}/withdraw`, {}, STAYS);
      email = ADMIN;
      await refused(`/api/requests/${id}/return`, { comment: "Shorter, please" }, STAYS);
      expect(await pendingId()).toBe(id);
      expect((await call("/api/everything")).body.events.filter((e) => e.requestId === id)).toHaveLength(1);

      await call("/api/drafts/discard", { refs: ["rule:f000"] });
      expect((await call(`/api/requests/${id}/return`, { comment: "Shorter, please" })).status).toBe(200);
      expect((await call("/api/everything")).body.drafts.map((d) => d.ref)).toContain("rule:asked");
    });

    it("approves with full drafts, also when a draft of the same entry grows by it", async () => {
      await call("/api/drafts", save(rule("asked", "x".repeat(20_000))));
      email = EDITOR;
      await call("/api/requests", { refs: ["rule:asked"] });
      const id = await pendingId();
      await call("/api/drafts", save(rule("asked", "newer")));
      await fill(0);
      email = ADMIN;
      expect((await call(`/api/requests/${id}/approve`, {})).status).toBe(200);
      expect(await taken()).toBeGreaterThan(MAX_DRAFT_BYTES);
    });

    it("counts a mixed save to the byte: dropped, replaced and new drafts, one entry twice, an edit back to what's published", async () => {
      const prepare = async () => {
        await call(
          "/api/drafts",
          save(rule("published", "y".repeat(3_000)), rule("shrinks", "x".repeat(8_000)), rule("goes", "x".repeat(4_000))),
        );
      };
      const mixed = () =>
        call("/api/drafts", {
          items: [
            { after: rule("published", "x".repeat(1_000)) },
            { after: rule("shrinks", wide(1_500)) },
            { ref: "rule:goes", after: null },
            { after: rule("twice", "x".repeat(5_000)) },
            { after: rule("twice", wide(750)) },
            { after: rule("fresh", wide(1_000)) },
          ],
        });
      await exactly(prepare, mixed);
      const refs = (await call("/api/everything")).body.drafts.map((d) => d.ref).filter((ref) => !/^rule:(f\d|g\d|last)/.test(ref));
      expect(refs.sort()).toEqual(["rule:fresh", "rule:shrinks", "rule:twice"]);
    });

    it.each(["withdraw", "return"] as const)(
      "puts a request back exactly when it fits, with a newer draft of its entries or without: %s",
      async (action) => {
        for (const newer of [false, true]) {
          let id = "";
          const prepare = async () => {
            id = await ask(rule("a", wide(1_000)), rule("b", "x".repeat(15_000)), rule("published", "y".repeat(20_000)));
            if (newer) await call("/api/drafts", save(rule("published", "z".repeat(30_000)), rule("a", "w")));
          };
          const act = () => {
            email = action === "withdraw" ? EDITOR : ADMIN;
            return call(`/api/requests/${id}/${action}`, { comment: "Again" });
          };
          await exactly(prepare, act, async () => expect(await pendingId()).toBe(id));
          const { drafts, requests } = (await call("/api/everything")).body;
          expect(requests.find((r) => r.id === id)?.status).toBe(action === "withdraw" ? "withdrawn" : "changes");
          expect(drafts.map((d) => d.ref)).toEqual(expect.arrayContaining(["rule:a", "rule:b", "rule:published"]));
          // A newer draft stays on top of what comes back, keeping the first `before`.
          const published = drafts.find((d) => d.ref === "rule:published");
          expect((published?.after as { value: Rule }).value.instruction).toHaveLength(newer ? 30_000 : 20_000);
          expect((published?.before as { value: Rule }).value.instruction).toHaveLength(1_000);
        }
      },
    );

    it("puts thousands of changes back, one request of about 1.9 MB", async () => {
      const count = 4_600;
      const rules = Array.from({ length: count }, (_, i) => rule(`m${String(i).padStart(4, "0")}`, "x"));
      let id = "";
      const prepare = async () => {
        email = EDITOR;
        const imported = await call("/api/import", { format: "entities", scope: SCOPE, content: JSON.stringify(rules) });
        expect(imported).toMatchObject({ status: 200 });
        const asked = await call("/api/requests", { refs: rules.map(entityRef) });
        expect(asked.status).toBe(200);
        email = ADMIN;
        id = await pendingId();
      };
      await exactly(prepare, () => {
        email = EDITOR;
        return call(`/api/requests/${id}/withdraw`, {});
      });
      expect((await call("/api/everything")).body.drafts.filter((d) => d.ref.startsWith("rule:m"))).toHaveLength(count);
      // Asking for changes writes them all as well.
      await reset();
      await prepare();
      expect((await call(`/api/requests/${id}/return`, { comment: "Again" })).status).toBe(200);
      expect((await call("/api/everything")).body.drafts.filter((d) => d.ref.startsWith("rule:m"))).toHaveLength(count);
    });

    it("lists a request stored without a summary the same, worked out by the database", async () => {
      await ask(rule("a", wide(10)), rule("published", "y"));
      const { requests } = (await call("/api/everything")).body;
      expect(requests.find((r) => r.status === "pending")).toMatchObject({ changeCount: 2, scopes: [SCOPE] });
      await db.batch([{ sql: "UPDATE requests SET summary = NULL" }]);
      expect((await call("/api/everything")).body.requests).toEqual(requests);
    });

    it("lets a withdrawal and a save at the same moment through only when both fit", async () => {
      const id = await ask(rule("wanted", "x".repeat(30_000)));
      await fill(35_000);
      email = EDITOR;
      const [withdrawn, saved] = await Promise.all([
        call(`/api/requests/${id}/withdraw`, {}),
        call("/api/drafts", save(rule("other", "x".repeat(30_000)))),
      ]);
      expect([withdrawn.status, saved.status].sort()).toEqual([200, 413]);
      expect(await taken()).toBeLessThanOrEqual(MAX_DRAFT_BYTES);
      const stillPending = (await call("/api/everything")).body.requests.some((r) => r.id === id && r.status === "pending");
      expect(stillPending).toBe(withdrawn.status === 413);
    });

    it("answers who may settle a request, and whether it's still open, before saying there's no room", async () => {
      const id = await ask(rule("wanted", "x".repeat(20_000)));
      await fill(0);
      const before = await taken();
      const answer = async (who: string, path: string) => {
        email = who;
        return (await call(path, { comment: "No" })).status;
      };
      expect(await answer(OUTSIDER, `/api/requests/${id}/withdraw`)).toBe(403);
      expect(await answer(OUTSIDER, `/api/requests/${id}/return`)).toBe(403);
      expect(await answer(EDITOR, `/api/requests/${id}/return`)).toBe(403);
      expect(await answer(ADMIN, `/api/requests/${id}/withdraw`)).toBe(403);
      for (const action of ["withdraw", "return"]) expect(await answer(ADMIN, `/api/requests/unknown/${action}`), action).toBe(404);
      expect(await taken()).toBe(before);

      expect(await answer(ADMIN, `/api/requests/${id}/approve`)).toBe(200);
      expect(await answer(EDITOR, `/api/requests/${id}/withdraw`)).toBe(409);
      expect(await answer(ADMIN, `/api/requests/${id}/return`)).toBe(409);
    });

    it("doesn't touch service accounts, whose changes never are drafts", async () => {
      const grants = [{ project: "*", source: "*", locale: "*", permissions: ["glossary:draft"] }];
      const account = await call("/api/service-accounts", { name: `CI ${where}`, grants, key: { name: "Key" } });
      const { secret } = (account.body as unknown as { key: { secret: string } }).key;
      const headers = { authorization: `Bearer ${secret}` };
      await fill(0);
      const submit = (id: string) => call("/api/v1/requests", save(rule(id, "x".repeat(20_000))), headers);
      const returned = await submit("returned");
      expect(returned.status).toBe(200);
      expect((await call(`/api/requests/${returned.body.id}/return`, { comment: "No" })).status).toBe(200);
      const withdrawn = await submit("withdrawn");
      expect((await call(`/api/v1/requests/${withdrawn.body.id}/withdraw`, {}, headers)).status).toBe(200);
      expect(await taken()).toBe(MAX_DRAFT_BYTES);
    });
  });
}
