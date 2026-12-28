// Web APIs only: tests/marks.test.ts runs this on the source with SQLite, and tests/workerd/marks.test.ts on the built package
// with D1. Both must add up the same marks.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type Entity, entityRef, entityScope, scopeKey } from "../../src/index.js";
import { type Marks, markOf } from "../../src/marks.js";
import type { ConstellationOverview, EntriesNow } from "../../src/server/handler.js";
import type { ConstellationState, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import type { LayerGlossary } from "../../src/server/overview.js";
import { type PlacedDraft, publishEntities, saveDraft, savePerson } from "../../src/server/store.js";
import { GLOBAL, asSeenNow, at, change, previewing, project, rule, term } from "../fixtures.js";

export interface MarksHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";
const BLOG_JA = "blog:all:ja-JP";
const DOCS_JA = "docs:all:ja-JP";
const SHARED_JA = "shared:all:ja-JP";
const GLOSSARY = `/api/glossary?layer=${BLOG_JA}&layer=blog:all:global&layer=${SHARED_JA}&layer=shared:all:global`;

const word = (id: string, translation: string, layer = at("blog", "ja-JP")): Entity => ({
  kind: "term",
  value: term(id, layer, `Word ${id}`, translation),
});

type SaveAnswer = EntriesNow & Marks & { drafts: PlacedDraft[]; sourcesWithEntries: Record<string, boolean>; error?: string };

export function defineMarksScenario(host: MarksHost, where: string): void {
  describe(`noticing what changed ${where}`, () => {
    let db: SqlDatabase;
    let app: ReturnType<typeof createConstellation>;
    let email = ADMIN;
    /** Runs `run` before the read with this number, counted from when it's set. Its own reads don't count. */
    let interfere: { before: number; run: () => Promise<unknown> } | undefined;
    /** The same around writes. */
    let beforeWrite: (() => Promise<unknown>) | undefined;
    let afterWrite: (() => Promise<unknown>) | undefined;

    async function call<T = ConstellationState>(path: string, body?: unknown) {
      const init =
        body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
      return { status: response.status, body: (await response.json()) as T & { error?: string } };
    }
    const state = async () => (await call("/api/state")).body;
    const overview = async () => (await call<ConstellationOverview>("/api/overview")).body;
    const glossary = async (path = GLOSSARY) => {
      const answer = await call<LayerGlossary>(path);
      expect(answer.status, answer.body.error).toBe(200);
      return answer.body;
    };
    const save = async (...entities: Entity[]) => {
      const answer = await call<SaveAnswer>("/api/drafts", await asSeenNow({ items: entities.map((after) => ({ after })) }, state));
      expect(answer.status, answer.body.error).toBe(200);
      return answer.body;
    };
    const as = async <T>(who: string, run: () => Promise<T>): Promise<T> => {
      const before = email;
      email = who;
      try {
        return await run();
      } finally {
        email = before;
      }
    };
    /** What a colleague does meanwhile, straight in the database so it's one step. */
    const colleague = (entity: Entity, before: Entity | null = null) =>
      db.batch([saveDraft({ ...change(before, entity), by: EDITOR, at: new Date().toISOString() })]);
    const refsOf = (answer: LayerGlossary) => answer.drafts.map((d) => d.ref);
    const setVersion = (ref: string, version: string) =>
      db.batch([{ sql: "UPDATE drafts SET version = ? WHERE ref = ?", params: [version, ref] }]);

    beforeAll(() => {
      const { db: real, snapshots } = host.storage();
      let reads = 0;
      db = {
        async all(sql, params) {
          if (interfere && reads++ === interfere.before) {
            const { run } = interfere;
            interfere = undefined;
            reads = 0;
            await run();
          }
          if (!interfere) reads = 0;
          return real.all(sql, params);
        },
        async batch(statements) {
          const before = beforeWrite;
          beforeWrite = undefined;
          await before?.();
          await real.batch(statements);
          const after = afterWrite;
          afterWrite = undefined;
          await after?.();
        },
      };
      app = previewing(host.createConstellation)({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email }),
        formats: [{ id: "entities", label: "Entities", import: ({ content }: { content: string }) => JSON.parse(content) as Entity[] }],
        log: () => {},
      });
    });

    beforeEach(async () => {
      email = ADMIN;
      interfere = undefined;
      await state();
      await db.batch(["drafts", "requests", "entities", "publishes", "events", "people"].map((table) => ({ sql: `DELETE FROM ${table}` })));
      const projects: Entity[] = ["blog", "docs"].map((id) => ({ kind: "project", value: project(id, ["ja-JP", "de-DE"]) }));
      const entries = [...projects, word("one", "いち"), word("two", "に"), word("shared", "共", at("shared", "ja-JP"))];
      await db.batch([
        ...publishEntities(
          entries.map((e) => change(null, e)),
          1,
        ),
        { sql: "INSERT INTO publishes (number) VALUES (1)" },
        savePerson({ email: EDITOR, name: "Roberta", grants: [] }),
      ]);
      await state();
    });

    it("adds up the same mark in the overview, a glossary and a save, also for drafts from before versions", async () => {
      const versions = [
        "ffffffffffffffff",
        "ffffffff00000000",
        "0123456789abcdef",
        "00000000ffffffff",
        "",
        "",
        ...Array.from({ length: 60 }, () => "fffffffe12345678"),
      ];
      await save(...versions.map((_, i) => word(`v${i}`, "語")));
      await db.batch(
        versions.map((version, i) => ({ sql: "UPDATE drafts SET version = ? WHERE ref = ?", params: [version, `term:v${i}`] })),
      );
      const mark = markOf(versions);
      expect(mark).toBe(`66:${(0xffffffff * 2 + 0x01234567 + 0xfffffffe * 60).toString(16)}`);
      expect(markOf(versions.toReversed())).toBe(mark);
      expect((await overview()).layers).toEqual({ [BLOG_JA]: { drafts: 66, mark } });
      expect((await glossary()).layers[BLOG_JA]).toEqual({ drafts: 66, mark });
      // Saving in another language of the project answers the marks of its own layers, saving here the changed one.
      expect((await save(word("de", "eins", at("blog", "de-DE")))).layers).not.toHaveProperty(BLOG_JA);
      const changed = (await save(word("v4", "言葉"))).layers[BLOG_JA];
      expect(changed?.drafts).toBe(66);
      expect(changed?.mark).not.toBe(mark);
      expect((await overview()).layers[BLOG_JA]).toEqual(changed);
      expect((await glossary()).layers[BLOG_JA]).toEqual(changed);
    });

    it("gives another mark for every edit, one draft more or less, and the same for none", async () => {
      const marks = new Set<string | undefined>();
      const seen = async () => (await overview()).layers[BLOG_JA]?.mark;
      marks.add(await seen());
      await save(word("one", "壱"));
      marks.add(await seen());
      await save(word("one", "一"));
      marks.add(await seen());
      await save(word("three", "さん"));
      marks.add(await seen());
      expect(marks.size).toBe(4);
      expect(marks).toContain(await seen());
      // Two drafts without a version add nothing to the sum, but their number does.
      await setVersion("term:one", "");
      await setVersion("term:three", "");
      const both = await seen();
      const { drafts } = await state();
      await call("/api/drafts/discard", { drafts: drafts.slice(0, 1) });
      expect([both, await seen()]).toEqual(["2:0", "1:0"]);
    });

    it("counts a draft that moves an entry once, and marks the layer of its published entry too", async () => {
      await colleague(word("one", "動", at("docs", "ja-JP")), word("one", "いち"));
      const [version = ""] = (await state()).drafts.map((d) => d.version);
      const { layers } = await overview();
      expect(layers).toEqual({
        [DOCS_JA]: { drafts: 1, mark: markOf([version]) },
        [BLOG_JA]: { drafts: 0, mark: "0:0", moved: markOf([version]) },
      });
      const answer = await glossary();
      expect(refsOf(answer)).toEqual(["term:one"]);
      expect(answer.layers[BLOG_JA]).toEqual(layers[BLOG_JA]);
      // Asked for together, each still counts it as its own or as moved, never as both.
      expect((await glossary(`/api/glossary?layer=${BLOG_JA}&layer=${DOCS_JA}`)).layers).toEqual(layers);
      await colleague(word("one", "働", at("docs", "ja-JP")), word("one", "いち"));
      expect((await overview()).layers[BLOG_JA]?.moved).not.toBe(layers[BLOG_JA]?.moved);
    });

    const published = (number: number, ...changes: [Entity | null, Entity | null][]) =>
      db.batch([
        { sql: "INSERT INTO publishes (number) VALUES (?)", params: [number] },
        ...publishEntities(
          changes.map(([before, after]) => change(before, after)),
          number,
        ),
        ...changes.map(([before, after]) => ({
          sql: "DELETE FROM drafts WHERE ref = ?",
          params: [entityRef((after ?? before) as Entity)],
        })),
      ]);
    const MEANWHILE: Record<string, () => Promise<unknown>> = {
      "edits a drafted word": () => colleague(word("one", "壱"), word("one", "いち")),
      "adds a word": () => colleague(word("new", "新")),
      "discards a draft": () => db.batch([{ sql: "DELETE FROM drafts WHERE ref = 'term:one'" }]),
      "moves a word away": () => colleague(word("two", "弐", at("docs", "ja-JP")), word("two", "に")),
      "moves a word back": () => colleague(word("shared", "共有", at("shared", "ja-JP")), word("shared", "共", at("shared", "ja-JP"))),
      "publishes a draft": () => published(2, [word("one", "いち"), word("one", "一")]),
      "publishes another word": () => published(2, [word("two", "に"), null], [null, word("fresh", "鮮")]),
    };

    it.each(Object.entries(MEANWHILE))(
      "never gives old drafts or entries a new mark when someone %s between two reads",
      async (_, meanwhile) => {
        let noticed = 0;
        let same = 0;
        for (let before = 0; ; before++) {
          await db.batch([
            { sql: "DELETE FROM drafts" },
            { sql: "DELETE FROM entities" },
            { sql: "DELETE FROM publishes WHERE number > 1" },
          ]);
          const entries: Entity[] = [
            { kind: "project", value: project("blog", ["ja-JP", "de-DE"]) },
            { kind: "project", value: project("docs", ["ja-JP", "de-DE"]) },
            word("one", "いち"),
            word("two", "に"),
            word("shared", "共", at("shared", "ja-JP")),
          ];
          await db.batch(
            publishEntities(
              entries.map((e) => change(null, e)),
              1,
            ),
          );
          await colleague(word("one", "一"), word("one", "いち"));
          await colleague(word("shared", "供", at("docs", "ja-JP")), word("shared", "共", at("shared", "ja-JP")));
          interfere = { before, run: meanwhile };
          const answer = await glossary();
          if (interfere) break;
          const now = await glossary();
          for (const [layer, { drafts, mark }] of Object.entries(answer.layers)) {
            const own = answer.drafts.filter((d) => scopeKey(d.scope) === layer);
            expect([drafts, mark], layer).toEqual([own.length, markOf(own.map((d) => d.version))]);
          }
          const current = answer.publish === now.publish && JSON.stringify(answer.layers) === JSON.stringify(now.layers);
          if (current) expect(answer, `before read ${before}`).toEqual(now);
          else expect(answer, `before read ${before}`).not.toEqual(now);
          current ? same++ : noticed++;
          // What the overview says next is what the app compares with.
          expect((await overview()).layers[BLOG_JA] ?? { drafts: 0, mark: "0:0" }).toEqual(now.layers[BLOG_JA]);
        }
        expect(same).toBeGreaterThan(0);
        expect(same + noticed).toBeGreaterThan(5);
      },
    );

    it("keeps the overview's number and marks no newer than its projects, whatever is published in between", async () => {
      for (let before = 0; ; before++) {
        await db.batch([
          { sql: "DELETE FROM publishes WHERE number > 1" },
          ...publishEntities([change(null, { kind: "project", value: project("blog", ["ja-JP"]) })], 1),
        ]);
        interfere = {
          before,
          run: () => published(2, [null, { kind: "project", value: project("blog", ["ja-JP"], { name: "Renamed" }) }]),
        };
        const { publish, workspace } = await overview();
        if (interfere) break;
        expect([publish, workspace.projects.blog?.name], `before read ${before}`).toEqual(
          publish === 1 ? [1, expect.any(String)] : [2, "Renamed"],
        );
      }
    });

    it("never gives an old project or list of content sources a new mark when someone saves between two reads of the overview", async () => {
      const blog = (name: string): Entity => ({ kind: "project", value: project("blog", ["ja-JP", "de-DE"], { name }) });
      const layer = scopeKey(entityScope(blog("")));
      const seen = new Set<string>();
      for (let before = 0; ; before++) {
        await db.batch([{ sql: "DELETE FROM drafts" }]);
        await colleague(blog("Old"), blog("blog"));
        const own = word("own", "自", at("blog", "ja-JP", "default"));
        interfere = { before, run: () => Promise.all([colleague(blog("New"), blog("blog")), colleague(own)]) };
        const answer = await overview();
        if (interfere) break;
        const now = await overview();
        const name = (o: ConstellationOverview) => o.drafts.map((d) => d.after?.kind === "project" && d.after.value.name);
        if (answer.layers[layer]?.mark === now.layers[layer]?.mark) expect(name(answer), `before read ${before}`).toEqual(["New"]);
        const mark = answer.layers[scopeKey(entityScope(own))]?.mark;
        if (mark !== undefined) expect(answer.sourcesWithEntries, `before read ${before}`).toEqual(["blog:default"]);
        seen.add(answer.layers[layer]?.mark === now.layers[layer]?.mark ? "same" : "noticed");
      }
      expect(seen.size).toBe(2);
    });

    it("never sends a project draft that is gone under the mark of a layer without it, when it's saved and discarded between two reads", async () => {
      const blog = (name: string): Entity => ({ kind: "project", value: project("blog", ["ja-JP", "de-DE"], { name }) });
      const layer = scopeKey(entityScope(blog("")));
      const own = word("own", "自", at("blog", "ja-JP", "default"));
      let seen = 0;
      for (let first = 0; first < 8; first++) {
        for (let second = 0; second < 8; second++) {
          await db.batch([{ sql: "DELETE FROM drafts" }]);
          let discarded = false;
          const discard = async () => {
            discarded = true;
            await db.batch([{ sql: "DELETE FROM drafts" }]);
          };
          interfere = {
            before: first,
            run: async () => {
              await Promise.all([colleague(blog("Ghost"), blog("blog")), colleague(own)]);
              interfere = { before: second, run: discard };
            },
          };
          const answer = await overview();
          interfere = undefined;
          const now = await overview();
          if (JSON.stringify(answer.layers) !== JSON.stringify(now.layers) || answer.publish !== now.publish) continue;
          if (discarded) seen++;
          // Same marks as now, so the app keeps this answer: it has to be what is there now.
          expect([answer.drafts, answer.sourcesWithEntries], `saved before read ${first}, discarded ${second} later`).toEqual([
            now.drafts,
            now.sourcesWithEntries,
          ]);
        }
      }
      expect(seen).toBeGreaterThan(5);
    });

    it("gives up on a glossary while someone publishes all the time, but still answers the overview and a write", async () => {
      let number = 1;
      const busy: { before: number; run: () => Promise<unknown> } = {
        before: 0,
        run: async () => {
          await published(++number);
          interfere = busy;
        },
      };
      interfere = { ...busy };
      const answer = await call(GLOSSARY);
      expect(answer).toMatchObject({ status: 503, body: { error: expect.stringMatching(/kept changing.*Try again/) as string } });
      expect(number).toBeGreaterThan(5);
      interfere = { ...busy };
      const same = await call(`/api/glossary/same?list=terms&text=Word%20one&view=${BLOG_JA}`);
      expect(same).toMatchObject({ status: 503, body: { error: expect.stringMatching(/kept changing.*Try again/) as string } });
      interfere = { ...busy };
      const current = (await call<ConstellationOverview>("/api/overview")).body;
      expect(current.publish).toBeLessThanOrEqual(number);
      expect(Object.keys(current.workspace.projects)).toEqual(["blog", "docs"]);
      interfere = undefined;
    });

    describe("a save", () => {
      /** The app's side: puts the answer in the drafts it has, and says for each layer whether it has to load it again. */
      const outdated = (kept: LayerGlossary, answer: SaveAnswer): string[] => {
        const saved = new Set([...answer.drafts, ...answer.gone].map((e) => e.ref));
        const drafts = [...kept.drafts.filter((d) => !saved.has(d.ref)), ...answer.drafts];
        if (answer.publish !== kept.publish) return Object.keys(kept.layers);
        return Object.keys(kept.layers).filter(
          (layer) => answer.layers[layer]?.mark !== markOf(drafts.filter((d) => scopeKey(d.scope) === layer).map((d) => d.version)),
        );
      };

      it("needs nothing more when nobody else did anything, and gives its drafts their place", async () => {
        await save(word("three", "さん"));
        const kept = await glossary();
        const answer = await save(word("one", "壱"), word("four", "し"));
        expect(outdated(kept, answer)).toEqual([]);
        expect(answer.publish).toBe(1);
        expect(Object.keys(answer.layers).toSorted()).toEqual(Object.keys(kept.layers).toSorted());
        const now = await glossary();
        expect(answer.drafts).toEqual(now.drafts.filter((d) => ["term:one", "term:four"].includes(d.ref)));
        // Deleting a draft nobody published leaves no text that says where it was.
        const gone = await call<SaveAnswer>("/api/drafts", { items: [{ ref: "term:four", after: null, base: word("four", "し") }] });
        expect(gone.body.gone).toEqual([{ ref: "term:four", published: null }]);
        expect(outdated(now, gone.body)).toEqual([]);
      });

      it.each([
        ["edits another word", () => colleague(word("two", "弐"), word("two", "に")), [BLOG_JA]],
        ["adds one to the shared list", () => colleague(word("extra", "余", at("shared", "ja-JP"))), [SHARED_JA]],
        ["edits the same word", () => colleague(word("one", "ひとつ"), word("one", "いち")), [BLOG_JA]],
        ["works in another language", () => colleague(word("de", "eins", at("blog", "de-DE"))), []],
      ] as const)("tells what to load again when someone %s before or after the write", async (what, act, layers) => {
        const kept = await glossary();
        afterWrite = act;
        expect(outdated(kept, await save(word("one", "壱")))).toEqual(layers);
        await db.batch([{ sql: "DELETE FROM drafts" }]);
        const again = await glossary();
        const seen = { items: [{ after: word("one", "壱"), base: word("one", "いち") }] };
        beforeWrite = act;
        const { status, body } = await call<SaveAnswer>("/api/drafts", seen);
        if (what === "edits the same word") {
          // The conflict brings their text with its place and version, so there is nothing more to load.
          expect([status, body.drafts]).toEqual([409, (await glossary()).drafts]);
          expect(outdated(again, body)).toEqual([]);
        } else expect([status, outdated(again, body)]).toEqual([200, layers]);
      });

      it("tells when someone published, and whether a content source still has entries", async () => {
        const kept = await glossary();
        afterWrite = () => published(2, [word("two", "に"), word("two", "弐")]);
        expect(outdated(kept, await save(word("one", "壱")))).toHaveLength(4);
        const own = word("own", "自", at("blog", "ja-JP", "default"));
        expect((await save(own)).sourcesWithEntries).toEqual({ "blog:default": true });
        expect((await overview()).sourcesWithEntries).toEqual(["blog:default"]);
        const removed = await call<SaveAnswer>("/api/drafts", { items: [{ ref: entityRef(own), after: null, base: own }] });
        expect(removed.body.sourcesWithEntries).toEqual({ "blog:default": false });
        expect((await overview()).sourcesWithEntries).toEqual([]);
      });
    });

    it("answers each write with everything, or with the overview for a page that asks for it", async () => {
      const drafts = async (...refs: string[]) => (await state()).drafts.filter((d) => refs.includes(d.ref));
      let made = 0;
      const requested = async () => {
        const id = `asked${++made}`;
        await save(word(id, "問"));
        await call("/api/requests", { drafts: await drafts(`term:${id}`), note: "" });
        return (await state()).requests.find((r) => r.status === "pending")?.id ?? "";
      };
      const content = JSON.stringify([word("one", "輸"), word("imported", "入")]);
      const writes: [path: () => Promise<string>, body: () => Promise<unknown>][] = [
        [async () => "/api/requests", async () => (await save(word("asked", "問")), { drafts: await drafts("term:asked"), note: "" })],
        [async () => `/api/requests/${await requested()}/approve`, async () => ({ note: "" })],
        [async () => `/api/requests/${await requested()}/return`, async () => ({ comment: "" })],
        [async () => `/api/requests/${await requested()}/withdraw`, async () => ({})],
        [async () => "/api/publish", async () => (await save(word("two", `弐${++made}`)), { drafts: await drafts("term:two"), note: "" })],
        [async () => "/api/drafts/discard", async () => (await save(word("off", "捨")), { drafts: await drafts("term:off") })],
        [async () => "/api/people", async () => ({ email: "mina@example.com", name: "Mina", grants: [] })],
        [async () => "/api/import", async () => ({ format: "entities", scope: at("blog", "ja-JP"), content })],
      ];
      await as(EDITOR, () => save(word("one", "壱")));
      const comparable = (body: object) => JSON.parse(JSON.stringify({ ...body, database: null })) as Record<string, unknown>;
      for (const [pathOf, bodyOf] of writes) {
        for (const query of ["", "?answer=overview"]) {
          const path = await pathOf();
          const { status, body } = await call(`${path}${query}`, await bodyOf());
          expect(status, `${path}: ${body.error}`).toBe(200);
          const { imported, conflicts, theirs, ...answer } = body as typeof body & Record<string, unknown>;
          expect(comparable(answer), `${path}${query}`).toEqual(comparable(await (query === "" ? state() : overview())));
          if (path !== "/api/import") continue;
          expect([imported, conflicts]).toEqual([1, [word("one", "輸")]]);
          expect(theirs).toEqual(await drafts("term:one"));
        }
      }
    });

    it("answers a save of 500 words with the marks the overview gives afterwards", async () => {
      const words = Array.from({ length: 500 }, (_, i) =>
        word(`bulk${i}`, "語", i % 2 ? at("blog", "ja-JP") : at("blog", "de-DE", "default")),
      );
      const answer = await save(...words);
      expect(answer.drafts).toHaveLength(500);
      expect(answer.sourcesWithEntries).toEqual({ "blog:default": true });
      const { layers } = await overview();
      for (const [layer, mark] of Object.entries(answer.layers)) expect(layers[layer] ?? { drafts: 0, mark: "0:0" }, layer).toEqual(mark);
    });

    it("answers the whole state to any ?answer but overview", async () => {
      const person = { email: "mina@example.com", name: "Mina", grants: [] };
      for (const query of ["?answer=", "?answer=state", "?answer=Overview", "?answer=overview2"]) {
        const { status, body } = await call(`/api/people${query}`, person);
        expect(status, query).toBe(200);
        expect(body, query).not.toHaveProperty("layers");
        expect(body, query).toHaveProperty("workspace.rules");
      }
    });

    it("answers the mark of one layer for a rule in Global, and of six for an entry in a content source", async () => {
      const global: Entity = { kind: "rule", value: rule("tone", "tone", GLOBAL, "Warm") };
      const { layers } = await save(global);
      expect(Object.keys(layers)).toEqual([scopeKey(entityScope(global))]);
      const own = await save(word("deep", "深", at("blog", "ja-JP", "default")));
      expect(Object.keys(own.layers)).toHaveLength(6);
    });
  });
}
