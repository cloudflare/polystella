// Web APIs only: tests/seen-drafts.test.ts runs this on the source with SQLite, and tests/workerd/seen-drafts.test.ts on the
// built package with D1.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApprovalRequest, Entity } from "../../src/index.js";
import type { EntriesNow } from "../../src/server/handler.js";
import type { ConstellationState, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { GLOBAL, asSeenNow, at, rule, term } from "../fixtures.js";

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
const SAVE = "/api/drafts";
const OLD_PAGE = "This page is from before an update. Reload it, then try again.";

const textItem = (text: string, id = "tone") => ({ after: { kind: "rule", value: rule(id, id, GLOBAL, text) } satisfies Entity });

export function defineSeenDraftsScenario(host: SeenDraftsHost, where: string): void {
  describe(`acting only on the drafts someone saw ${where}`, () => {
    let db: SqlDatabase;
    let app: ReturnType<typeof createConstellation>;
    let email = ADMIN;
    /** Runs once, after a request read the drafts and before it writes. */
    let beforeWrite: (() => Promise<unknown>) | undefined;
    /** Runs once, after a request wrote and before it reads what it answers. */
    let afterWrite: (() => Promise<unknown>) | undefined;

    async function call(path: string, body?: unknown) {
      const init =
        body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
      return { status: response.status, body: (await response.json()) as ConstellationState & { error?: string } };
    }
    const state = async () => (await call("/api/state")).body;
    const save = async (id: string, text: string) => {
      const after: Entity = { kind: "rule", value: rule(id, id, GLOBAL, text) };
      expect((await call("/api/drafts", await asSeenNow({ items: [{ after }] }, state))).status).toBe(200);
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
          const follow = afterWrite;
          afterWrite = undefined;
          await follow?.();
        },
      };
      const formats = [
        { id: "entities", label: "Entities", import: ({ content }: { content: string }) => JSON.parse(content) as Entity[] },
      ];
      app = host.createConstellation({ db, snapshots, admins: [ADMIN], identity: async () => ({ email }), formats, log: () => {} });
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
        body: { error: OLD_PAGE },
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

      it("a save, because it's published as it was seen, the save replaces the published text", async () => {
        await save("tone", "Be warm.");
        const drafts = [await draftOf("tone")];
        beforeWrite = () => call(PUBLISH, { drafts, note: "" });
        const base = textItem("Be warm.").after;
        expect((await call(SAVE, { items: [{ ...textItem("Be brief."), base }] })).status).toBe(200);
        expect(await texts()).toEqual(["Be warm.", "Be brief."]);
      });

      it.each(["withdraw", "return", "approve"])("%s three times in a row, it writes nothing", async (action) => {
        const request = await ask("Be warm.");
        let edits = 0;
        const again = async () => {
          await save("tone", `Edit ${++edits}.`);
          beforeWrite = again;
        };
        beforeWrite = again;
        const answer = await call(`${request}/${action}`, {});
        beforeWrite = undefined;
        expect(answer).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^Others keep changing this/) as string } });
        expect(edits).toBe(3);
        expect(await texts()).toEqual([undefined, "Edit 3."]);
        expect(await state()).toMatchObject({ workspace: { rules: [] }, requests: [{ status: "pending" }] });
      });
    });

    describe("saving over the text someone saw", () => {
      const send = async (...items: { after: Entity | null; ref?: string; base?: Entity | null }[]) =>
        (await call(SAVE, { items })) as unknown as { status: number; body: EntriesNow & { error?: string } };
      const CHANGED = "Someone else changed this since you opened it. Nothing was saved.";
      const seen = (text: string, id?: string): Entity => textItem(text, id).after;

      it("tells the second of two people, shows them the other text, and saves once they've seen it", async () => {
        await save("tone", "Be warm.");
        email = EDITOR;
        await save("tone", "Be brief.");
        email = ADMIN;
        const before = await stored();
        const theirs = await draftOf("tone");
        expect(await send({ ...textItem("Be kind."), base: seen("Be warm.") })).toEqual({
          status: 409,
          body: { error: CHANGED, drafts: [theirs], gone: [], requestId: expect.any(String) as string },
        });
        expect(await stored()).toEqual(before);
        const { status, body } = await send({ ...textItem("Be kind."), base: theirs.after });
        expect(status).toBe(200);
        expect(body).toEqual({ drafts: [await draftOf("tone")], gone: [] });
        expect(textOf(body.drafts[0]?.after)).toBe("Be kind.");
      });

      it("tells the same person in another tab too, but not when both typed the same", async () => {
        await save("tone", "Be warm.");
        await save("tone", "Be brief.");
        expect((await send({ ...textItem("Be kind."), base: seen("Be warm.") })).body.drafts).toMatchObject([{ by: ADMIN }]);
        expect((await send({ ...textItem("Be brief."), base: seen("Be warm.") })).status).toBe(200);
      });

      it("gives the published text when the draft someone saw was discarded, and null when nothing is published", async () => {
        await save("tone", "Be warm.");
        await call(DISCARD, { drafts: [await draftOf("tone")] });
        const base = seen("Be warm.");
        expect((await send({ ...textItem("Be kind."), base })).body).toMatchObject({
          drafts: [],
          gone: [{ ref: "rule:tone", published: null }],
        });
        await save("tone", "Be brief.");
        await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" });
        const published = seen("Be brief.");
        expect((await send({ ...textItem("Be kind."), base })).body).toMatchObject({ drafts: [], gone: [{ ref: "rule:tone", published }] });
      });

      it("tells someone who deletes a changed entry, and someone who changes a deleted one", async () => {
        await save("tone", "Be warm.");
        await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" });
        await save("tone", "Be brief.");
        expect((await send({ ref: "rule:tone", after: null, base: seen("Be warm.") })).status).toBe(409);
        expect((await send({ ref: "rule:tone", after: null, base: seen("Be brief.") })).status).toBe(200);
        expect((await send({ ...textItem("Be kind."), base: seen("Be brief.") })).body).toMatchObject({ drafts: [{ after: null }] });
      });

      it("saves all or nothing, and names only the entries that changed", async () => {
        await save("tone", "Be warm.");
        await save("tone", "Be brief.");
        const before = await stored();
        const { status, body } = await send(
          { ...textItem("Write dates in full.", "dates"), base: null },
          { ...textItem("Be kind."), base: seen("Be warm.") },
        );
        expect([status, body.drafts.map((d) => d.ref), body.gone]).toEqual([409, ["rule:tone"], []]);
        expect(await stored()).toEqual(before);
      });

      it("tells someone about an edit that lands between its check and its write", async () => {
        beforeWrite = () => save("tone", "Be brief.");
        const { status, body } = await send({ ...textItem("Be kind."), base: null });
        expect([status, textOf(body.drafts[0]?.after)]).toEqual([409, "Be brief."]);
        expect(textOf((await draftOf("tone")).after)).toBe("Be brief.");
      });

      it("answers with what it stored when someone replaces it right after, so nothing overwrites or publishes theirs unseen", async () => {
        afterWrite = () => save("tone", "Be brief.");
        const { body } = await send({ ...textItem("Be kind."), base: null });
        expect(textOf(body.drafts[0]?.after)).toBe("Be kind.");
        await refused(PUBLISH, body.drafts);
        expect((await send({ ...textItem("Be kinder."), base: body.drafts[0]?.after ?? null })).status).toBe(409);
      });

      it("answers that the draft is gone when a save puts the published text back", async () => {
        await save("tone", "Be warm.");
        await call(PUBLISH, { drafts: [await draftOf("tone")], note: "" });
        await save("tone", "Be brief.");
        const published = seen("Be warm.");
        expect((await send({ after: published, base: seen("Be brief.") })).body).toEqual({
          drafts: [],
          gone: [{ ref: "rule:tone", published }],
        });
      });

      it("isn't a conflict with yourself after the server tidied a text, or for an entry from before a field was added", async () => {
        const cart = (translation: string): Entity => ({
          kind: "term",
          value: { ...term("cart", at("shared", "de-DE"), "Cart", translation), warning: "" },
        });
        const first = await send({ after: cart("Korb "), base: null });
        const base = first.body.drafts[0]?.after ?? null;
        expect(base).toMatchObject({ value: { translation: "Korb " } });
        expect(base).not.toEqual(cart("Korb "));
        expect((await send({ after: cart("Warenkorb"), base })).status).toBe(200);
        const { pattern: _pattern, ...old } = rule("old", "old", GLOBAL, "Be warm.");
        const entity = { kind: "rule", value: old } as unknown as Entity;
        await db.batch([
          { sql: "INSERT INTO entities (ref, position, entity) VALUES ('rule:old', 1, ?)", params: [JSON.stringify(entity)] },
        ]);
        const shown = (await state()).workspace.rules[0];
        if (!shown) throw new Error("The old rule isn't shown");
        expect((await send({ ...textItem("Be brief.", "old"), base: { kind: "rule", value: shown } })).status).toBe(200);
      });

      it("tells a tab from before the update to reload", async () => {
        expect(await send(textItem("Be warm."))).toMatchObject({ status: 400, body: { error: OLD_PAGE } });
        expect((await state()).drafts).toEqual([]);
      });

      it("leaves someone else's drafts out of an import, also a deletion, and replaces your own", async () => {
        const importAll = async (...entities: Entity[]) =>
          (await call("/api/import", { format: "entities", scope: GLOBAL, content: JSON.stringify(entities) }))
            .body as ConstellationState & {
            imported: number;
            conflicts: Entity[];
          };
        await save("removed", "Say it once.");
        await call(PUBLISH, { drafts: [await draftOf("removed")], note: "" });
        await save("mine", "Be warm.");
        email = EDITOR;
        await save("theirs", "Be brief.");
        await save("same", "Be clear.");
        await send({ ref: "rule:removed", after: null, base: seen("Say it once.", "removed") });
        email = ADMIN;
        const file = ["mine", "theirs", "same", "removed", "new"].map((id) => seen(id === "same" ? "Be clear." : "From the file.", id));
        const answer = await importAll(...file);
        expect([answer.imported, answer.conflicts]).toEqual([3, [file[1], file[3]]]);
        const saved = new Map(answer.drafts.map((d) => [d.ref, textOf(d.after)]));
        expect(saved).toEqual(
          new Map([
            ["rule:mine", "From the file."],
            ["rule:theirs", "Be brief."],
            ["rule:same", "Be clear."],
            ["rule:removed", undefined],
            ["rule:new", "From the file."],
          ]),
        );
      });
    });
  });
}
