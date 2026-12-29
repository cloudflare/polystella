import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type Entity, applyChanges, entityRef, raisedReviews } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type SqlDatabase, createConstellation, memorySnapshots, migrate } from "../src/server/index.js";
import type { DraftsPreview } from "../src/server/preview.js";
import {
  insertPublish,
  loadDrafts,
  loadEntriesInParts,
  loadEntriesOf,
  loadReviews,
  loadWorkspace,
  saveDraft,
} from "../src/server/store.js";
import { sha256 } from "../src/sha256.js";
import { at, change, dnt, inflection, marker, project, randomFrom, rule, term } from "./fixtures.js";
import { DELETED, PROJECTS, world } from "./random-world.js";

/** How many entries of a project a preview or a publish reads at once. */
const parts = vi.hoisted(() => ({ atOnce: 10_000 }));
vi.mock("../src/server/store.js", async (original) => {
  const store = await original<typeof import("../src/server/store.js")>();
  return {
    ...store,
    loadEntriesInParts: (db: SqlDatabase, id: string, atOnce = parts.atOnce) => store.loadEntriesInParts(db, id, atOnce),
  };
});
afterEach(() => {
  parts.atOnce = 10_000;
});

const ADMIN = "inger@example.com";

/** A database with `entities` in random places, or in this order. */
async function stored(entities: Entity[], random?: (below: number) => number, file?: string): Promise<SqlDatabase> {
  const db = sqlite(file);
  await migrate(db);
  const rows = entities.map((entity, i) => ({ ref: entityRef(entity), position: random ? random(1_000_000) : i, entity }));
  await db.batch([
    {
      sql: `INSERT INTO entities (ref, position, entity)
            SELECT value ->> 'ref', value ->> 'position', value -> 'entity' FROM json_each(?)`,
      params: [JSON.stringify(rows)],
    },
  ]);
  return db;
}

function signedIn(db: SqlDatabase, snapshots = memorySnapshots()) {
  const app = createConstellation({ db, snapshots, admins: [ADMIN], identity: async () => ({ email: ADMIN }), log: () => {} });
  return async (path: string, body: object): Promise<{ status: number; text: string }> => {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`https://constellation.test${path}?answer=overview`, init));
    return { status: response.status, text: await response.text() };
  };
}

const seenDrafts = async (db: SqlDatabase) => (await loadDrafts(db)).map(({ ref, version }) => ({ ref, version }));

/** `db`, noting how many rows each answer has. */
function counted(db: SqlDatabase): { db: SqlDatabase; answers: number[] } {
  const answers: number[] = [];
  const all: SqlDatabase["all"] = async (sql, params) => {
    const rows = await db.all(sql, params);
    answers.push(rows.length);
    return rows;
  };
  return { db: { ...db, all }, answers };
}

const words = (id: string, count: number): Entity[] => [
  { kind: "project", value: project(id, ["de-DE"]) },
  ...Array.from({ length: count - 1 }, (_, i): Entity => ({
    kind: "term",
    value: term(`${id}-${i}`, at(id, "de-DE"), `Word ${i}`, "Wort"),
  })),
];

describe("reading a project in parts", () => {
  it("finds what one read finds, whatever the size of a part", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { db } = await world(seed);
      for (const id of [...PROJECTS, "shared", DELETED]) {
        const whole = await loadEntriesOf(db, id);
        for (const atOnce of [1, 2, 3, 4, 5]) {
          const { db: watched, answers } = counted(db);
          const read = await loadEntriesInParts(watched, id, atOnce);
          expect(new Set(read.map((e) => e.ref)).size).toBe(read.length);
          const byRef = (list: typeof read) => [...list].sort((a, b) => (a.ref < b.ref ? -1 : 1));
          expect(byRef(read), `seed ${seed}, ${id}, parts of ${atOnce}`).toEqual(byRef(whole));
          expect(answers).toHaveLength(Math.floor(whole.length / atOnce) + 1);
        }
      }
    }
  });

  it("stays within a project whose id is the start of others, with what sorts around the characters after it", async () => {
    // "a:" starts the layers of "a" and "a;" is the first text after them. Ids can't hold most of these, but the order must not rely on that.
    const ids = ["a", "a!", "a-b", "a0", "a9", "a9z", "a;", "a;b", "a<", "aA", "a_b", "A", "b"];
    const db = await stored(
      ids.flatMap((id) => [
        ...words(id, 3),
        { kind: "rule" as const, value: rule(`${id}-r`, "tone", at(id, "global", "mobile"), "Warm") },
        { kind: "dnt" as const, value: dnt(`${id}-d`, at(id, "global", "default"), "Acme") },
      ]),
    );
    for (const id of ids) {
      for (const atOnce of [1, 2, 5, 6]) {
        const refs = (await loadEntriesInParts(db, id, atOnce)).map((e) => e.ref);
        expect(refs.sort(), `${id}, parts of ${atOnce}`).toEqual(
          [`project:${id}`, `term:${id}-0`, `term:${id}-1`, `rule:${id}-r`, `dnt:${id}-d`].sort(),
        );
      }
    }
  });

  it.each([
    [9_999, [9_999]],
    [10_000, [10_000, 0]],
    [10_001, [10_000, 1]],
  ])("reads a project of %i entries in answers of %j", async (count, expected) => {
    const { db, answers } = counted(await stored([...words("blog", count), ...words("blog-2", 5)]));
    expect(new Set((await loadEntriesInParts(db, "blog")).map((e) => e.ref)).size).toBe(count);
    expect(answers).toEqual(expected);
  });

  it("gives a preview that someone published into a fingerprint that can't be published", async () => {
    const own = rule("ours", "tone", at("blog", "global"), "Warm");
    const answers: number[] = [];
    let betweenParts = 0;
    for (let read = 0; answers.length === read; read++) {
      const raw = await stored([...words("blog", 6), { kind: "rule", value: own }]);
      const ours = change({ kind: "rule", value: own }, { kind: "rule", value: { ...own, instruction: "Kind" } });
      const theirs = change(null, { kind: "dnt", value: dnt("theirs", at("blog", "global"), "Acme") });
      await raw.batch([insertPublish(1), saveDraft(ours), saveDraft(theirs)]);
      const pick = async (ref: string) => (await seenDrafts(raw)).filter((d) => d.ref === ref);
      const [drafts, others] = [await pick("rule:ours"), await pick("dnt:theirs")];
      const call = signedIn(raw);
      const { publish: other } = JSON.parse((await call("/api/preview", { drafts: others })).text) as DraftsPreview;
      let left = read;
      const interrupted: SqlDatabase = {
        ...raw,
        async all(sql, params) {
          if (left-- === 0) {
            if (sql.includes("(layer, ref) > (?, ?)") && params?.[1] !== "") betweenParts++;
            expect((await call("/api/publish", { ...other })).status).toBe(200);
          }
          return raw.all(sql, params);
        },
      };
      parts.atOnce = 2;
      const shown = JSON.parse((await signedIn(interrupted)("/api/preview", { drafts })).text) as DraftsPreview;
      if (left >= 0) break;
      const { status, text } = await call("/api/publish", { ...shown.publish });
      answers.push(status);
      if (status !== 200) expect(JSON.parse(text)).toMatchObject({ code: "PUBLISHED_SINCE" });
      expect((await loadWorkspace(raw)).rules.map((r) => r.instruction)).toEqual([status === 200 ? "Kind" : "Warm"]);
    }
    // Only a publish before the preview reads the publish number leaves it right.
    expect(answers.join(" ")).toMatch(/^(200 )+(409 ){6,}409$/);
    expect(betweenParts).toBeGreaterThan(1);
  });
});

/** Over 10,000 entries of every kind in one project with two content sources, beside the shared lists. */
function bookshop(): Entity[] {
  const random = randomFrom(20_261_229);
  const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
  const locales = ["de-DE", "ja-JP"];
  const flags = () => ({ ...(random(9) === 0 ? { ignoreCase: true } : {}), ...(random(9) === 0 ? { inflections: true } : {}) });
  const layer = (locale: string) => pick([at("shared", locale), at("bookshop", locale), at("bookshop", locale, "mobile")]);
  const anywhere = () => layer(pick(["global", ...locales]));
  const sources = [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app", locales: ["ja-JP"], sourceLocale: "fr-FR" },
  ];
  const made = <T>(count: number, make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));
  return [
    { kind: "project", value: project("bookshop", locales, { name: "Bookshop", sources }) },
    ...made(11_000, (i): Entity => {
      const others = random(20) === 0 ? { otherTranslations: [`別の訳 ${i}`] } : {};
      const word = i < 10_500 ? `Term ${i}` : `term ${i - 10_500}`;
      const scope = i < 10_500 ? at("bookshop", pick(locales)) : layer(pick(locales));
      return { kind: "term", value: term(`t${i}`, scope, word, `訳語 ${i}`, { ...others, ...flags() }) };
    }),
    ...made(300, (i): Entity => ({ kind: "dnt", value: dnt(`d${i}`, anywhere(), `Term ${i * 5}`, flags()) })),
    ...made(200, (i): Entity => ({ kind: "rule", value: rule(`r${i}`, `rule-${i % 80}`, anywhere(), `Instruction ${i}`) })),
    ...made(100, (i): Entity => {
      const scope = at("bookshop", pick(locales), pick(["all", "mobile"]));
      return { kind: "marker", value: marker(`m${i}`, scope, "terms", `Term ${i * 7}`, pick(["on", "off"] as const)) };
    }),
    { kind: "readme", value: { scope: at("bookshop", "global"), body: "Hi" } },
    { kind: "inflection", value: inflection("en", { suffixes: [["", "s"]] }) },
    { kind: "inflection", value: inflection("ja", { words: [["本", "書籍"]] }) },
  ];
}

describe("publishing in a project of over 10,000 entries", () => {
  it("previews and stores the same bytes as when a project was read at once, never with more than 10,000 rows in an answer", async () => {
    const entities = bookshop();
    const raw = await stored(entities, randomFrom(7));
    const edits = entities.flatMap((e, i) => {
      if (e.kind === "term" && i % 1_000 === 1) return [change(e, { ...e, value: { ...e.value, translation: "改訂" } })];
      if (e.kind === "dnt" && i % 100 === 1) return [change(e, null)];
      if (e.kind === "rule" && i % 50 === 1) return [change(e, { ...e, value: { ...e.value, instruction: "Kind" } })];
      return [];
    });
    const added = change(null, { kind: "marker", value: marker("new", at("bookshop", "ja-JP", "mobile"), "terms", "Term 1", "off") });
    await raw.batch([...edits, added].map(saveDraft));
    // The fingerprint is made from the versions, which are random.
    await raw.batch([{ sql: "UPDATE drafts SET version = 'v-' || ref" }]);
    const { db, answers } = counted(raw);
    const snapshots = memorySnapshots();
    const call = signedIn(db, snapshots);
    const preview = await call("/api/preview", { drafts: await seenDrafts(raw) });
    const { publish } = JSON.parse(preview.text) as DraftsPreview;
    expect((await call("/api/publish", { ...publish })).status).toBe(200);
    const files = [...snapshots.entries].map(async ([key, body]) => [key.replace(/-[0-9a-f-]{36}/, ""), body.length, await sha256(body)]);
    const flags = (await loadReviews(raw)).map((r) => `${r.ref} ${r.reason}`).sort();
    // Recorded before projects were read in parts. A publish must go on writing exactly these files.
    expect({ preview: await sha256(preview.text), files: await Promise.all(files), flags }).toMatchInlineSnapshot(`
      {
        "files": [
          [
            "bundles/bookshop/default/1.json",
            339180,
            "73e508e8eaef60d38f6ab26132959896ea74ef42566065b0fa09d4432d442a94",
          ],
          [
            "bundles/bookshop/default/1.default.json",
            3697,
            "82fdbd589dc70b4cb70b6e3d3e28ce583b02bf298dd8afe71d3fe1bd71e4de91",
          ],
          [
            "bundles/bookshop/mobile/1.json",
            10528,
            "771cd46aa5eba63eff862d2306671ff2c44459bd2e3a2a54e07d695c4fad20cd",
          ],
          [
            "bundles/bookshop/mobile/1.default.json",
            9443,
            "5d19189466d15966f1ff2a6dd094cc39b8566682c3b13ee52f062cef8b6a471b",
          ],
        ],
        "flags": [
          "rule:r70 changed",
        ],
        "preview": "4c92940d64549d507bb36231819290da22664fe0db7cf467c84e6302e78b1d48",
      }
    `);
    expect(Math.max(...answers)).toBe(10_000);
  });

  it("raises the same review flags whether or not both sides share the entries that stay the same", async () => {
    let raised = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { db } = await world(seed);
      const before = await loadWorkspace(db);
      const after = applyChanges(before, await loadDrafts(db));
      const flags = raisedReviews(before, after);
      raised += flags.length;
      expect(flags, `seed ${seed}`).toEqual(raisedReviews(before, structuredClone(after)));
    }
    expect(raised).toBeGreaterThan(100);
  });

  // Needs the built package. A guard, not a measurement: before, this failed at 96 MB every time and needed 112. Another
  // Node version may need another number.
  it.runIf(process.version.startsWith("v24."))(
    "previews and publishes one word with 10 MB published in 96 MB",
    { timeout: 60_000 },
    async () => {
      const folder = mkdtempSync(join(tmpdir(), "constellation-memory-"));
      try {
        const file = join(folder, "constellation.sqlite");
        const entities = words("blog", 44_000).map((e): Entity =>
          e.kind === "term"
            ? { ...e, value: { ...e.value, source: `Product ${e.value.source}`, translation: `製品の用語 ${e.value.id}` } }
            : e,
        );
        const db = await stored(entities, undefined, file);
        const [, word] = entities;
        if (word?.kind !== "term") throw new Error("The second entry is a word");
        await db.batch([saveDraft(change(word, { ...word, value: { ...word.value, translation: "改訂" } }))]);
        const script = fileURLToPath(new URL("publish-one-word.mjs", import.meta.url));
        // Vitest's own limit can't stop it, because this waits without letting anything else run.
        const { status, stderr } = spawnSync(process.execPath, ["--max-old-space-size=96", script, file], {
          encoding: "utf8",
          timeout: 45_000,
        });
        expect(status, stderr).toBe(0);
      } finally {
        rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );
});
