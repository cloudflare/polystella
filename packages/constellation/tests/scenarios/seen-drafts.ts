// Web APIs only: tests/seen-drafts.test.ts runs this on the source with SQLite, and tests/workerd/seen-drafts.test.ts on the
// built package with D1.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApprovalRequest, Entity } from "../../src/index.js";
import type { ConstellationState, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { GLOBAL, rule } from "../fixtures.js";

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
      await db.batch(["drafts", "requests", "entities"].map((table) => ({ sql: `DELETE FROM ${table}` })));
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

    it("takes drafts from before the update as they are, until someone edits them", async () => {
      await save("tone", "Be warm.");
      await db.batch([{ sql: "UPDATE drafts SET version = ''" }]);
      const old = await draftOf("tone");
      await save("tone", "Be brief.");
      for (const path of [PUBLISH, REQUEST, DISCARD]) await refused(path, [old]);
      await db.batch([{ sql: "UPDATE drafts SET version = ''" }]);
      expect((await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" })).status).toBe(200);
    });

    describe("when a draft is stored between the reads and the write of", () => {
      const ask = async (text: string) => {
        await save("tone", text);
        await call(REQUEST, { drafts: [await draftOf("tone")], note: "" });
        return `${REQUEST}/${await pendingId()}`;
      };
      const texts = async () => {
        const { before, after } = await draftOf("tone");
        return [textOf(before), textOf(after)];
      };

      it.each(["withdraw", "return"])("%s, it stays on top of what comes back", async (action) => {
        const request = await ask("Be warm.");
        beforeWrite = () => save("tone", "Be brief.");
        expect((await call(`${request}/${action}`, { comment: "" })).status).toBe(200);
        expect(await texts()).toEqual([undefined, "Be brief."]);
        expect((await state()).requests.map((r) => r.status)).not.toContain("pending");
      });

      it("approve, it stays and now replaces what was approved", async () => {
        const request = await ask("Be warm.");
        beforeWrite = () => save("tone", "Be brief.");
        expect((await call(`${request}/approve`, {})).body.workspace.rules.map((r) => r.instruction)).toEqual(["Be warm."]);
        expect(await texts()).toEqual(["Be warm.", "Be brief."]);
      });

      it("approve, and another publish lands too, both are kept", async () => {
        const request = await ask("Be warm.");
        await save("dates", "Write dates in full.");
        const dates = [await draftOf("dates")];
        beforeWrite = () => call(PUBLISH, { drafts: dates, note: "" });
        expect((await call(`${request}/approve`, {})).status).toBe(200);
        expect((await state()).workspace.rules.map((r) => r.instruction)).toEqual(["Write dates in full.", "Be warm."]);
      });

      it("a save, and it's published meanwhile, the save replaces the published text", async () => {
        beforeWrite = async () => {
          await save("tone", "Be warm.");
          await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" });
        };
        await save("tone", "Be brief.");
        expect(await texts()).toEqual(["Be warm.", "Be brief."]);
      });

      it.each(["save", "withdraw", "return", "approve"])("%s three times in a row, it writes nothing", async (action) => {
        const request = await ask("Be warm.");
        let edits = 0;
        const again = async () => {
          await save("tone", `Edit ${++edits}.`);
          beforeWrite = again;
        };
        beforeWrite = again;
        const item = { after: { kind: "rule", value: rule("tone", "tone", GLOBAL, "Mine.") } };
        const answer = action === "save" ? await call("/api/drafts", { items: [item] }) : await call(`${request}/${action}`, {});
        beforeWrite = undefined;
        expect(answer).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^Others keep changing this/) as string } });
        expect(edits).toBe(3);
        expect(await texts()).toEqual([undefined, "Edit 3."]);
        expect(await state()).toMatchObject({ workspace: { rules: [] }, requests: [{ status: "pending" }] });
      });
    });
  });
}
