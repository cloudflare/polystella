import { describe, expect, it } from "vitest";

import {
  type Change,
  type Entity,
  type Scope,
  allLocales,
  applyChanges,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  entityRef,
  entryKey,
  recordChange,
  scopeKey,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import type { ConstellationOverview } from "../src/server/handler.js";
import { createConstellation, memorySnapshots, migrate } from "../src/server/index.js";
import { type SameText, sameTextWhere } from "../src/server/overview.js";
import { publishEntities, saveDraft } from "../src/server/store.js";
import { type EntryRow, dntRows, endsUp, ruleRows, termRows } from "../ui/src/glossary-view.js";
import { isAboutText, sameTextOf } from "../ui/src/layers.js";
import { at, change, dnt, marker, project, randomFrom, rule, term, readingEverything, type EverythingAnswer } from "./fixtures.js";

const SEEDS = Number(process.env.SEEDS ?? 60);
const LONG = { timeout: Math.max(60_000, SEEDS * 100) };
const LOCALES = ["de-DE", "ja-JP", "fr-FR"];
// Texts that only differ in ways SQLite and JavaScript lower differently, and some that are nearly the same.
const TEXTS = [
  "Kit",
  "kit",
  "\u212Ait",
  "K\u0130T",
  "ki\u0307t",
  "Über uns",
  "über uns",
  "ÜBER UNS",
  "Отмена",
  "отмена",
  "отмене",
  "東京",
  "Tokyo",
  "50%_*?[a]",
];
const RULE_IDS = ["tone", "Tone", "length"];

function client(db: ReturnType<typeof sqlite>) {
  const app = readingEverything(createConstellation)({
    db,
    snapshots: memorySnapshots(),
    admins: [],
    identity: async () => ({ email: "inger@example.com" }),
    log: () => {},
  });
  return async <T>(path: string) => {
    const response = await app.fetch(new Request(`https://constellation.test${path}`));
    return { status: response.status, body: (await response.json()) as T & { error?: string; code?: string } };
  };
}

const pathOf = (entry: string, { project, locale }: Scope): string =>
  `/api/glossary/same?${new URLSearchParams({ entry, project, locale }).toString()}`;
const REF_KIND = { rules: "rule", terms: "term", dnt: "dnt" };

/** Published entries and drafts in every layer, with drafts that add, change, move and remove entries and projects. */
async function world(seed: number) {
  const random = randomFrom(seed * 6151);
  const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
  const projects = ["blog", "docs", "shop"];
  const newProject = (id: string): Entity => ({
    kind: "project",
    value: project(id, LOCALES.slice(0, 1 + random(3)), {
      useShared: { rules: random(4) > 0, dnt: random(4) > 0, terms: random(4) > 0 },
      sources: [
        { id: "default", name: "Default" },
        ...(random(2) ? [{ id: "mobile", name: "Mobile", ...(random(2) ? { locales: ["de-DE"] } : {}) }] : []),
      ],
    }),
  });
  const layer = (locale = pick(["global", ...LOCALES])): Scope =>
    random(3) === 0 ? at("shared", locale) : at(pick(projects), locale, pick(["all", "all", "default", "mobile"]));
  const entry = (id: string, kind = random(8)): Entity => {
    const flags = random(2) ? { ignoreCase: true } : {};
    if (kind < 2) return { kind: "rule", value: rule(id, pick(RULE_IDS), layer(), pick(["Warm", "Brief"])) };
    if (kind < 4) return { kind: "dnt", value: dnt(id, layer(), pick(TEXTS), flags) };
    if (kind < 6) return { kind: "term", value: term(id, layer(pick(LOCALES)), pick(TEXTS), pick(["eins", "zwei"]), flags) };
    const list = pick(["rules", "dnt", "terms"] as const);
    const scope = layer(list === "terms" ? pick(LOCALES) : undefined);
    return {
      kind: "marker",
      value: marker(id, scope, list, pick(list === "rules" ? RULE_IDS : TEXTS), pick(["on", "off"] as const), flags),
    };
  };
  const published = [...projects.filter(() => random(6) > 0).map(newProject), ...Array.from({ length: 90 }, (_, i) => entry(`e${i}`))];
  const byRef = new Map(published.map((e) => [entityRef(e), e]));
  let drafts: Change[] = [];
  const kinds = { rule: 0, dnt: 2, term: 4, marker: 6 };
  for (let i = random(30); i > 0; i--) {
    const old = random(3) === 0 ? null : pick(published);
    const after = !old
      ? pick([entry(`d${i}`), newProject(pick(projects))])
      : random(3) === 0
        ? null
        : old.kind === "project"
          ? newProject(old.value.id)
          : "id" in old.value
            ? entry(old.value.id, kinds[old.kind as keyof typeof kinds])
            : null;
    const subject = after ?? old;
    if (!subject) continue;
    drafts = recordChange<Change>(drafts, { ...change(byRef.get(entityRef(subject)) ?? null, after), at: `2026-12-1${random(3)}` });
  }
  const db = sqlite();
  await migrate(db);
  await db.batch([...published.map((e, i) => publishEntities([change(null, e)], 200 - i)).flat(), ...drafts.map(saveDraft)]);
  return client(db);
}

describe("everything with the same text", LONG, () => {
  it("tells where an entry ends up exactly as the whole state does", async () => {
    let rows = 0;
    let elsewhere = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const get = await world(seed);
      const state = (await get<EverythingAnswer>("/api/everything")).body;
      const { workspace, drafts } = (await get<ConstellationOverview>("/api/overview")).body;
      const whole = applyChanges(state.workspace, state.drafts);
      const all = { includeOff: true };
      // Only the locales a project uses, as the app offers no other.
      const views = [
        ...Object.values(whole.projects).flatMap((p) => ["global", ...p.locales].map((locale) => at(p.id, locale))),
        ...["global", ...allLocales(whole)].map((locale) => at("shared", locale)),
      ];
      for (const view of views) {
        const open: EntryRow[] = [
          ...ruleRows(effectiveRules(whole.rules, view, whole.projects, whole.markers, all)),
          ...termRows(effectiveTerms(whole.terms, view, whole.projects, whole.markers, all)),
          ...dntRows(effectiveDnt(whole.dnt, whole.terms, view, whole.projects, whole.markers, all)),
        ];
        // Some of each, because a list has hundreds and they ask the same way.
        for (const row of open.filter((_, i) => i % 4 === seed % 4)) {
          const ref = `${REF_KIND[row.list]}:${row.entry.id}`;
          const { status, body } = await get<SameText>(pathOf(ref, view));
          expect(status, body.error).toBe(200);
          expect(isAboutText(body, ref, entryKey(row.entry)), `seed ${seed}, ${ref}`).toBe(true);
          // As the page does: the projects and inflection rules of the overview, with its drafts on top, and what the server found.
          const seen = sameTextOf(body, applyChanges(workspace, drafts));
          const expected = endsUp(row, view, whole);
          expect(endsUp(row, view, seen), `seed ${seed}, ${scopeKey(view)}, ${row.list} ${entryKey(row.entry)}`).toEqual(expected);
          rows++;
          if (expected.some((r) => r.kind !== "uses")) elsewhere++;
        }
      }
    }
    expect(rows).toBeGreaterThan(SEEDS * 20);
    expect(elsewhere).toBeGreaterThan(SEEDS);
  });

  it("finds a text whichever of its letters are capitals, for every letter there is", async () => {
    const db = sqlite();
    const letters = Array.from({ length: 0x110000 }, (_, code) => code)
      .filter((code) => code < 0xd800 || code > 0xdfff)
      .map((code) => String.fromCodePoint(code))
      .filter((c) => c.toLowerCase() !== c);
    expect(letters.length).toBeGreaterThan(1_000);
    for (const letter of letters) {
      for (const text of [letter, `Ab${letter}cD 東`]) {
        const { sql, params } = sameTextWhere("t.value", text.toLowerCase());
        const found = await db.all(`SELECT t.value FROM json_each(?) AS t WHERE ${sql}`, [JSON.stringify([text]), ...params]);
        expect(found, `U+${(letter.codePointAt(0) ?? 0).toString(16)}`).toHaveLength(1);
      }
    }
  });

  it("sends only entries with that text, however they are written", async () => {
    const get = await world(3);
    const { workspace } = (await get<EverythingAnswer>("/api/everything")).body;
    const about = workspace.dnt.find((d) => d.term.toLowerCase() === "über uns");
    const { entries, drafts } = (await get<SameText>(pathOf(`dnt:${about?.id}`, at("shared", "global")))).body;
    expect(entries.length + drafts.length).toBeGreaterThan(0);
    const texts = new Map<string, string[]>();
    const note = (e: Entity | null, ref: string) => {
      if (e && "id" in e.value && e.kind !== "project") texts.set(ref, [...(texts.get(ref) ?? []), entryKey(e.value).toLowerCase()]);
    };
    for (const { entity } of entries) note(entity, entityRef(entity));
    for (const d of drafts) note(d.after, d.ref);
    for (const [ref, found] of texts) expect(found, ref).toContain("über uns");
  });

  /** A published Do not translate entry for each text, and what asking about a drafted one in another project finds of them. */
  async function withTexts(texts: string[]) {
    const db = sqlite();
    await migrate(db);
    const entries: Entity[] = [
      { kind: "project", value: project("blog", ["de-DE"]) },
      { kind: "project", value: project("docs", ["de-DE"]) },
      ...texts.map((text, i): Entity => ({ kind: "dnt", value: dnt(`d${i}`, at("blog", "global"), text) })),
    ];
    await db.batch(
      publishEntities(
        entries.map((e) => change(null, e)),
        1,
      ),
    );
    const get = client(db);
    return async (text: string) => {
      await db.batch([saveDraft(change(null, { kind: "dnt", value: dnt("probe", at("docs", "global"), text) }))]);
      return (await get<SameText>(pathOf("dnt:probe", at("blog", "global")))).body.entries.length;
    };
  }

  it("finds texts of 500 characters and texts that look like patterns, and nothing that only starts the same", async () => {
    const texts = ["x".repeat(500), "É".repeat(500), "50%_[a]*?\\'\"", "a.b|c(d)^$", "{{token}}"];
    const found = await withTexts(texts);
    for (const text of texts) expect([await found(text), await found(text.toUpperCase())], text.slice(0, 12)).toEqual([1, 1]);
    for (const other of [`${"x".repeat(499)}y`, "a.b|c(d)^", "50%_[a]*?\\'", "a_b|c(d)^$"]) expect(await found(other), other).toBe(0);
  });

  it.each([
    ["entry must be a string", "project=blog&locale=de-DE"],
    ["entry must be the ref of a rule, dnt, term or marker", "entry=&project=blog&locale=de-DE"],
    ["entry must be the ref of a rule, dnt, term or marker", "entry=project:blog&project=blog&locale=de-DE"],
    ["entry must be the ref of a rule, dnt, term or marker", "entry=Cart&project=blog&locale=de-DE"],
    ["query.project must be a string", "entry=dnt:e1&locale=de-DE"],
    ["query.locale must be a string", "entry=dnt:e1&project=blog"],
    ["query.locale must be a locale tag", "entry=dnt:e1&project=blog&locale=nowhere"],
    ["leave source out", "entry=dnt:e1&project=blog&locale=de-DE&source=mobile"],
  ])("says %j", async (error, query) => {
    const answer = await (await world(1))(`/api/glossary/same?${query}`);
    expect([answer.status, answer.body.error, answer.body.code]).toEqual([400, expect.stringContaining(error), "INVALID_REQUEST"]);
  });

  it("answers 404 for an unknown entry, project or locale, and 401 to someone who isn't signed in", async () => {
    const get = await world(1);
    const { workspace } = (await get<EverythingAnswer>("/api/everything")).body;
    const known = `dnt:${workspace.dnt[0]?.id}`;
    for (const [path, code] of [
      [pathOf("dnt:nope", at("shared", "global")), "ENTRY_NOT_FOUND"],
      [pathOf(known, at("nope", "de-DE")), "PROJECT_NOT_FOUND"],
      [pathOf(known, at("shared", "sw-KE")), "LOCALE_NOT_USED"],
    ] as const)
      expect(await get(path), path).toMatchObject({ status: 404, body: { code } });
    const db = sqlite();
    const app = readingEverything(createConstellation)({
      db,
      snapshots: memorySnapshots(),
      admins: [],
      identity: async () => null,
      log: () => {},
    });
    const response = await app.fetch(new Request(`https://constellation.test${pathOf("dnt:any", at("shared", "global"))}`));
    expect(response.status).toBe(401);
  });
});
