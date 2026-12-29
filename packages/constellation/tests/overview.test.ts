import { describe, expect, it } from "vitest";

import {
  type Change,
  type Entity,
  type Scope,
  type Workspace,
  applyChanges,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  entityRef,
  entityScope,
  layersFor,
  recordChange,
  scopeKey,
  toEntities,
  toWorkspace,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import type { ConstellationOverview } from "../src/server/handler.js";
import type { LayerMark } from "../src/marks.js";
import type { LayerGlossary } from "../src/server/overview.js";
import { type ConstellationState, type SqlDatabase, createConstellation, memorySnapshots, migrate } from "../src/server/index.js";
import { insertServiceAccount, publishEntities, savePerson, saveDraft } from "../src/server/store.js";
import { entriesIn } from "../ui/src/sources.js";
import { GLOBAL, asSeenNow, at, change, dnt, inflection, marker, previewing, project, randomFrom, rule, term } from "./fixtures.js";

const ADMIN = "inger@example.com";
const SEEDS = Number(process.env.SEEDS ?? 100);
const LOCALES = ["de-DE", "ja-JP", "fr-FR"];
/** A whole number, because an object lists those first. */
const PROJECTS = ["blog", "docs", "2024"];
/** Entries left in its layers, but no project: an old database can hold that. */
const DELETED = "gone";
const RULE_IDS = ["tone", "length", "dates"];
/** For tests that go through every seed: the default limit would stop a run with more of them. */
const LONG = { timeout: Math.max(60_000, SEEDS * 60) };
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function signedIn(db: SqlDatabase, email: string | null = ADMIN) {
  const app = createConstellation({
    db,
    snapshots: memorySnapshots(),
    admins: [ADMIN],
    identity: async () => (email === null ? null : { email }),
    log: () => {},
  });
  return async <T>(path: string, headers: Record<string, string> = {}) => {
    const response = await app.fetch(new Request(`https://constellation.test${path}`, { headers }));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as T & { error?: string } };
  };
}

const glossaryPath = (layers: string[]): string => `/api/glossary?${layers.map((l) => `layer=${l}`).join("&")}`;

/** A random database: published entries out of the order they were stored in, and drafts that add, edit, move and remove. */
async function world(seed: number) {
  const random = randomFrom(seed * 7919);
  const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
  let made = 0;
  const layer = (id = pick([...PROJECTS, "blog", "shared", "shared", DELETED])): Scope =>
    id === "shared" ? at("shared", pick(["global", ...LOCALES])) : at(id, pick(["global", ...LOCALES]), pick(["all", "default", "mobile"]));
  const newProject = (id: string): Entity => ({
    kind: "project",
    value: project(id, LOCALES, {
      useShared: { rules: random(4) > 0, dnt: random(4) > 0, terms: random(4) > 0 },
      sources: [
        { id: "default", name: "Default" },
        { id: "mobile", name: "Mobile", ...(random(3) === 0 ? { sourceLocale: "de-DE" } : {}) },
      ],
    }),
  });
  const localised = (scope: Scope): Scope => (scope.locale === "global" ? { ...scope, locale: pick(LOCALES) } : scope);
  const entry = (scope: Scope, id = `e${++made}`, kind = random(12)): Entity => {
    const text = pick(["Acme", "acme", "Cart"]);
    const flags = random(3) === 0 ? { ignoreCase: true } : {};
    if (kind < 5) return { kind: "rule", value: rule(id, pick(RULE_IDS), scope, pick(["Warm", "Brief", "Kind"])) };
    if (kind < 7) return { kind: "dnt", value: dnt(id, scope, text, flags) };
    if (kind < 9) return { kind: "term", value: term(id, localised(scope), text, pick(["eins", "zwei"]), flags) };
    if (kind === 9) return { kind: "readme", value: { scope, body: pick(["Hi", "Ho"]) } };
    if (kind === 10 && scope.project === "shared")
      return { kind: "inflection", value: inflection(pick(["en", "de"]), { suffixes: [["", pick(["en", "s"])]] }) };
    const list = pick(["rules", "dnt", "terms"] as const);
    const key = list === "rules" ? pick(RULE_IDS) : text;
    return { kind: "marker", value: marker(id, localised(scope), list, key, pick(["on", "off"] as const)) };
  };

  const start = [...PROJECTS.filter(() => random(5) > 0).map(newProject), ...Array.from({ length: 15 + random(50) }, () => entry(layer()))];
  const published = plain([...new Map(start.map((e) => [entityRef(e), e])).values()]);
  const byRef = new Map(published.map((e) => [entityRef(e), e]));
  // Publish numbers in a random order, so neither the refs nor the order of the rows says where an entry goes.
  const numbers = published.map((_, i) => i).sort(() => random(3) - 1);

  let drafts: Change[] = [];
  for (let i = random(25); i > 0; i--) {
    const roll = random(10);
    let after: Entity | null = null;
    let before: Entity | null = null;
    if (roll < 4 || published.length === 0) after = entry(layer());
    else if (roll < 5) before = pick(published);
    else if (roll < 9) {
      before = pick(published);
      if (before.kind === "project") after = newProject(before.value.id);
      else if ("id" in before.value) {
        const kind = { rule: 0, dnt: 5, term: 7, marker: 11, readme: 9, inflection: 10 }[before.kind];
        // An approval can leave a waiting draft that moves its entry to another layer.
        after = entry(random(4) > 0 ? before.value.scope : layer(), before.value.id, kind);
      }
    } else after = newProject(pick([...PROJECTS, "new"]));
    const subject = after ?? before;
    if (!subject) continue;
    const ref = entityRef(subject);
    // Few different times, so drafts often share one, as those of one save do.
    const time = `2026-12-${10 + random(3)}`;
    drafts = recordChange<Change>(drafts, {
      id: `c${++made}`,
      ref,
      scope: entityScope(subject),
      before: byRef.get(ref) ?? null,
      after,
      by: pick([ADMIN, "roberta@example.com"]),
      at: time,
    });
  }

  const db = sqlite();
  await migrate(db);
  const writes = [...published.flatMap((e, i) => publishEntities([change(null, e)], numbers[i] ?? i)), ...plain(drafts).map(saveDraft)];
  if (writes.length > 0) await db.batch(writes);
  return { db, random };
}

/** The items by ref. Two answers may both hold one, but never two different versions of it. */
function byRef<T>(items: [ref: string, item: T][], what: string, compared: (item: T) => unknown = (item) => item): Map<string, T> {
  const found = new Map<string, T>();
  for (const [ref, item] of items) {
    const seen = found.get(ref);
    if (seen !== undefined && JSON.stringify(compared(seen)) !== JSON.stringify(compared(item)))
      throw new Error(`${what} ${ref} differs between answers`);
    found.set(ref, item);
  }
  return found;
}

/** What the app has after loading the overview and these answers, with every draft applied. */
function shown(overview: ConstellationOverview, answers: LayerGlossary[]): Workspace {
  const entries = byRef(
    answers.flatMap((a) => a.entries).map((e) => [entityRef(e.entity), e]),
    "entry",
  );
  // `stored` is left out of the comparison because the reordering check below changes it in one place only.
  const drafts = byRef(
    [...answers.flatMap((a) => a.drafts), ...overview.drafts].map((d) => [d.ref, d]),
    "draft",
    ({ stored: _stored, ...d }) => d,
  );
  // Entries carry no `stored`, so two sharing a position would come in the order the answers were read.
  expect(new Set([...entries.values()].map((e) => e.position)).size).toBe(entries.size);
  const inOrder = [...entries.values()].sort((a, b) => a.position - b.position).map((e) => e.entity);
  const { projects, inflections } = overview.workspace;
  return applyChanges(
    { ...toWorkspace(inOrder), projects, inflections },
    [...drafts.values()].sort((a, b) => a.at.localeCompare(b.at) || a.stored - b.stored),
  );
}

/** Everything a screen of `view` reads, as text, so a different order is a difference. */
function seenIn(ws: Workspace, view: Scope): string {
  const layers = new Set(layersFor(view).map(scopeKey));
  const here = <T extends { scope: Scope }>(items: T[]): T[] => items.filter((i) => layers.has(scopeKey(i.scope)));
  const all = { includeOff: true };
  return JSON.stringify([
    ws.projects,
    ws.inflections,
    here(ws.rules),
    here(ws.dnt),
    here(ws.terms),
    here(ws.readmes),
    here(ws.markers),
    effectiveRules(ws.rules, view, ws.projects, ws.markers, all),
    effectiveTerms(ws.terms, view, ws.projects, ws.markers, all),
    effectiveDnt(ws.dnt, ws.terms, view, ws.projects, ws.markers, all),
  ]);
}

const viewsOf = (ws: Workspace): Scope[] =>
  [...Object.keys(ws.projects), "shared"].flatMap((id) =>
    (id === "shared" ? ["all"] : ["all", "default", "mobile"]).flatMap((source) =>
      ["global", ...LOCALES].map((locale) => ({ project: id, source, locale })),
    ),
  );

/** A project without an entry, a draft or a project of its own has no glossary to ask for. */
const loadable = (layers: string[], known: Set<string>): string[] => layers.filter((l) => known.has(l.slice(0, l.indexOf(":"))));

async function load(seed: number) {
  const { db, random } = await world(seed);
  const get = signedIn(db);
  const state = (await get<ConstellationState>("/api/state")).body;
  const overview = (await get<ConstellationOverview>("/api/overview")).body;
  const draft = applyChanges(state.workspace, state.drafts);
  const scopes = [...toEntities(state.workspace).map(entityScope), ...state.drafts.map((d) => d.scope)];
  const known = new Set(["shared", ...scopes.map((s) => s.project)]);
  const glossary = async (layers: string[]) => {
    const answer = await get<LayerGlossary>(glossaryPath(layers));
    expect(answer.status, answer.text).toBe(200);
    return answer.body;
  };
  return { get, random, state, overview, draft, scopes, known, glossary };
}

const withoutStored = (drafts: ConstellationOverview["drafts"]) => drafts.map(({ stored: _stored, ...d }) => d);

describe("the overview and one glossary at a time", LONG, () => {
  it("answers the state without its entries and drafts, plus projects, inflection rules and draft counts", async () => {
    let counted = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { state, overview } = await load(seed);
      const { workspace, drafts, layers, publish, sourcesWithEntries, ...rest } = overview;
      const { workspace: full, drafts: every, ...stateRest } = state;
      expect({ ...rest, database: null }).toEqual({ ...stateRest, database: null });
      // As text, because the order of projects and inflection rules matters.
      expect(JSON.stringify(workspace)).toBe(
        JSON.stringify({ ...toWorkspace([]), projects: full.projects, inflections: full.inflections }),
      );
      expect(withoutStored(drafts)).toEqual(every.filter((d) => /^(project|inflection):/.test(d.ref)));
      const counts: Record<string, number> = {};
      for (const d of every) counts[scopeKey(d.scope)] = (counts[scopeKey(d.scope)] ?? 0) + 1;
      const drafted = Object.entries(layers).filter(([, l]) => l.drafts > 0);
      expect(Object.fromEntries(drafted.map(([layer, l]) => [layer, l.drafts]))).toEqual(counts);
      expect(publish).toBe(0);
      const draft = applyChanges(full, every);
      const filled = Object.values(draft.projects).flatMap((p) =>
        p.sources.filter((s) => entriesIn(draft, p.id, s.id) > 0).map((s) => `${p.id}:${s.id}`),
      );
      expect(sourcesWithEntries.toSorted(), `seed ${seed}`).toEqual(filled.toSorted());
      counted += every.length;
    }
    expect(counted).toBeGreaterThan(SEEDS);
  });

  it("holds every entry and draft of the state once across all layers", async () => {
    let movedMarks = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { state, overview, scopes, glossary } = await load(seed);
      const layers = [...new Set(scopes.map(scopeKey))];
      if (layers.length === 0) continue;
      const { entries, drafts, layers: marks } = await glossary(layers);
      // The overview's marks are the glossary's, as the app compares them. Only layers with drafts, or a moved one's entry, are listed.
      const listed = (all: Record<string, LayerMark>) => Object.entries(all).filter(([, l]) => l.drafts > 0 || l.moved !== undefined);
      expect(Object.fromEntries(listed(marks)), `seed ${seed}`).toEqual(overview.layers);
      movedMarks += Object.values(overview.layers).filter((l) => l.moved !== undefined).length;
      // Sent in order of `position`, which is the state's order.
      const positions = entries.map((e) => e.position);
      expect(positions, `seed ${seed}`).toEqual(positions.toSorted((a, b) => a - b));
      const inState = toWorkspace(entries.map((e) => e.entity));
      expect(toEntities(inState), `seed ${seed}`).toEqual(toEntities(state.workspace));
      expect(entries).toHaveLength(toEntities(state.workspace).length);
      expect(withoutStored(drafts), `seed ${seed}`).toEqual(state.drafts);
    }
    expect(movedMarks).toBeGreaterThan(0);
  });

  it("gives every view what the whole state gives it, in the same order", async () => {
    let views = 0;
    let moved = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { random, state, overview, draft, known, glossary } = await load(seed);
      const publishedIn = new Map(toEntities(state.workspace).map((e) => [entityRef(e), scopeKey(entityScope(e))]));
      moved += state.drafts.filter((d) => publishedIn.has(d.ref) && publishedIn.get(d.ref) !== scopeKey(d.scope)).length;
      for (const view of viewsOf(draft)) {
        const layers = loadable(layersFor(view).map(scopeKey), known);
        if (layers.length === 0) continue;
        // In one answer or several, as an app that keeps what it loaded would get them.
        const cut = random(layers.length);
        const parts = [layers.slice(0, cut), layers.slice(cut)].filter((part) => part.length > 0);
        const answers = await Promise.all(parts.map(glossary));
        expect(seenIn(shown(overview, answers), view), `seed ${seed}, ${scopeKey(view)}`).toBe(seenIn(draft, view));
        views++;
      }
    }
    expect(views).toBeGreaterThan(SEEDS * 10);
    expect(moved).toBeGreaterThan(0);
  });

  it("is a comparison that notices a missing layer and a changed order", async () => {
    const missed = { layer: 0, entries: 0, drafts: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { overview, draft, known, glossary } = await load(seed);
      for (const view of viewsOf(draft)) {
        const layers = loadable(layersFor(view).map(scopeKey), known);
        const answers = await Promise.all(layers.map((l) => glossary([l])));
        const expected = seenIn(draft, view);
        const holds = toEntities(draft).filter((e) => e.kind !== "project" && e.kind !== "inflection");
        const refsIn = (a: LayerGlossary) => [...a.entries.map((e) => entityRef(e.entity)), ...a.drafts.map((d) => d.ref)];
        // A layer with something on screen that no other answer brings along.
        const filled = layers.findIndex((l, i) => {
          const others = new Set(answers.toSpliced(i, 1).flatMap(refsIn));
          return holds.some((e) => scopeKey(entityScope(e)) === l && !others.has(entityRef(e)));
        });
        if (filled >= 0) {
          expect(seenIn(shown(overview, answers.toSpliced(filled, 1)), view)).not.toBe(expected);
          missed.layer++;
        }
        const backwards = answers.map((a) => ({ ...a, entries: a.entries.map((e) => ({ ...e, position: -e.position })) }));
        if (seenIn(shown(overview, backwards), view) !== expected) missed.entries++;
        const reversed = answers.map((a) => ({ ...a, drafts: a.drafts.map((d) => ({ ...d, stored: -d.stored })) }));
        if (seenIn(shown(overview, reversed), view) !== expected) missed.drafts++;
      }
    }
    expect(Math.min(...Object.values(missed))).toBeGreaterThan(0);
  });

  it("names the layers that have a rule, as the app's draft view does", async () => {
    let named = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { get, state, draft } = await load(seed);
      for (const ruleId of RULE_IDS) {
        const layers = [...new Set(draft.rules.filter((r) => r.ruleId === ruleId).map((r) => scopeKey(r.scope)))];
        const somewhere =
          state.workspace.rules.some((r) => r.ruleId === ruleId) ||
          state.drafts.some((d) => d.after?.kind === "rule" && d.after.value.ruleId === ruleId);
        const answer = await get<{ layers: string[] }>(`/api/rules/${ruleId}/overrides`);
        expect(answer.body.layers, `seed ${seed}, ${ruleId}`).toEqual(somewhere ? layers : undefined);
        expect(answer.status).toBe(somewhere ? 200 : 404);
        named += layers.length;
      }
    }
    expect(named).toBeGreaterThan(SEEDS);
  });
});

describe("what a glossary sends", () => {
  async function setUp() {
    const db = sqlite();
    await migrate(db);
    const published: Entity = { kind: "term", value: term("t1", at("blog", "de-DE"), "Cart", "Warenkorb") };
    await db.batch([
      ...publishEntities([change(null, { kind: "project", value: project("blog", LOCALES) }), change(null, published)], 1),
      { sql: "INSERT INTO entities (ref, position, entity) VALUES ('term:left', 5, ?)", params: [left] },
    ]);
    return { db, published, get: signedIn(db) };
  }
  // Spaces and a key order that packing the value again would change.
  const left = `{ "value": {"scope": {"project":"gone","source":"all","locale":"de-DE"}, "id":"left","source":"Old","translation":"Alt"}, "kind":"term" }`;

  it("writes entries and drafts as they are stored, also those of a deleted project", async () => {
    const { get } = await setUp();
    const answer = await get<LayerGlossary>(glossaryPath(["gone:all:de-DE"]));
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(
      `{"publish":0,"layers":{"gone:all:de-DE":{"drafts":0,"mark":"0:0"}},"entries":[{"position":5,"entity":${left}}],"drafts":[]}`,
    );
    const overview = await get<ConstellationOverview>("/api/overview");
    expect(Object.keys(overview.body.workspace.projects)).toEqual(["blog"]);
  });

  it("sends both versions of an entry whose waiting draft moves it, whichever layer is asked for", async () => {
    const { db, published, get } = await setUp();
    const moved: Entity = { kind: "term", value: term("t1", at("shared", "de-DE"), "Cart", "Korb") };
    await db.batch([saveDraft({ ...change(published, moved), at: "2026-12-10" })]);
    for (const layer of ["blog:all:de-DE", "shared:all:de-DE"]) {
      const { entries, drafts } = (await get<LayerGlossary>(glossaryPath([layer]))).body;
      expect(entries.map((e) => e.entity)).toEqual([published]);
      expect(drafts.map((d) => d.after)).toEqual([moved]);
    }
  });

  it("gives each draft the version the state gives it", async () => {
    const { db, published, get } = await setUp();
    await db.batch([saveDraft({ ...change(published, null), at: "2026-12-10" })]);
    const { drafts } = (await get<LayerGlossary>(glossaryPath(["blog:all:de-DE"]))).body;
    const state = (await get<ConstellationState>("/api/state")).body;
    expect(withoutStored(drafts)).toEqual(state.drafts);
    expect(drafts[0]?.version).toMatch(/^[0-9a-f]{16}$/);
  });

  it.each([
    ["Send between 1 and 100 layers", ""],
    ["A layer is project:source:locale", "layer=blog"],
    ["A layer is project:source:locale", "layer=blog:all"],
    ["A layer is project:source:locale", "layer=blog:all:de-DE:x"],
    ["layer.locale must be a locale tag", "layer=blog:all:nowhere"],
    ["Shared layers belong to no content source", "layer=shared:mobile:de-DE"],
    ["The layer blog:all:de-DE is sent twice", "layer=blog:all:de-DE&layer=blog:all:de-de"],
    ["Send between 1 and 100 layers", Array.from({ length: 101 }, (_, i) => `layer=p${i}:all:global`).join("&")],
  ])("says %j to a bad layer list", async (error, query) => {
    const { get } = await setUp();
    const answer = await get(`/api/glossary?${query}`);
    expect([answer.status, answer.body.error]).toEqual([400, expect.stringContaining(error)]);
  });

  it("takes 100 layers, and answers 404 for an unknown project or rule", async () => {
    const { get } = await setUp();
    const hundred = Array.from({ length: 100 }, (_, i) => `blog:s${i}:global`);
    expect((await get(glossaryPath(hundred))).status).toBe(200);
    const unknown = await get(glossaryPath(["blog:all:de-DE", "blo:all:de-DE"]));
    expect([unknown.status, unknown.body.error]).toEqual([404, "There's no project blo"]);
    const rules = await get("/api/rules/tone/overrides");
    expect([rules.status, rules.body.error]).toEqual([404, "There's no rule tone"]);
  });

  it("is for people who signed in, and keeps what admins see for them", async () => {
    const { db } = await setUp();
    await db.batch([
      ...publishEntities([change(null, { kind: "rule", value: rule("r1", "tone", at("shared", "global"), "Warm") })], 2),
      insertServiceAccount({
        id: "ci",
        name: "CI",
        disabled: false,
        grants: [{ project: "*", source: "*", locale: "*", permissions: ["glossary:read"] }],
      }),
    ]);
    const paths = ["/api/overview", glossaryPath(["blog:all:de-DE"]), "/api/rules/tone/overrides"];
    for (const path of paths) {
      for (const get of [signedIn(db, null), signedIn(db, "service-account:ci")]) {
        expect((await get(path, { authorization: `Bearer cst_${"a".repeat(43)}` })).status).toBe(401);
      }
      expect((await signedIn(db, "roberta@example.com")(path)).status).toBe(200);
    }
    const editor = await signedIn(db, "roberta@example.com")<ConstellationOverview>("/api/overview");
    const admin = await signedIn(db)<ConstellationOverview>("/api/overview");
    expect([editor.body.database, admin.body.database]).toEqual([null, expect.anything()]);
  });
});

describe("entries made through the routes", LONG, () => {
  const EDITOR = "roberta@example.com";

  /** Saves, publishes, asks, approves and imports as people do, and compares every view after each step. */
  async function session(seed: number) {
    const random = randomFrom(seed * 104_729);
    const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
    const db = sqlite();
    await migrate(db);
    await db.batch([savePerson({ email: EDITOR, name: "Roberta", grants: [{ project: "blog", source: "*", locale: "*" }] })]);
    const app = previewing(createConstellation)({
      db,
      snapshots: memorySnapshots(),
      admins: [ADMIN],
      identity: async (request) => ({ email: request.headers.get("x-user") ?? ADMIN }),
      formats: [{ id: "entities", label: "Entities", import: ({ content }) => JSON.parse(content) as Entity[] }],
      log: () => {},
    });
    const fetched = async (path: string, user: string, body?: unknown) => {
      const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
      const response = await app.fetch(
        new Request(`https://constellation.test${path}`, { ...init, headers: { "x-user": user, "content-type": "application/json" } }),
      );
      return { status: response.status, body: (await response.json()) as ConstellationState & { error?: string } };
    };
    const call = async (path: string, body: unknown, user = ADMIN) =>
      fetched(path, user, await asSeenNow(body, async () => (await fetched("/api/state", user)).body));
    const get = signedIn(db);
    let made = 0;
    const layer = (): Scope => at(pick(["blog", "docs", "shared"]), pick(["global", ...LOCALES]), "all");
    const entry = (scope: Scope, id = `e${++made % 9}`): Entity => {
      const home = scope.project === "shared" ? at("shared", scope.locale) : scope;
      const loc = home.locale === "global" ? pick(LOCALES) : home.locale;
      switch (random(4)) {
        case 0:
          return { kind: "rule", value: rule(id, pick(RULE_IDS), home, pick(["Warm", "Brief"])) };
        case 1:
          return { kind: "dnt", value: dnt(id, home, pick(["Acme", "Cart"])) };
        case 2:
          return { kind: "term", value: term(id, { ...home, locale: loc }, pick(["Acme", "Cart"]), pick(["eins", "zwei"])) };
        default:
          return { kind: "marker", value: marker(id, { ...home, locale: loc }, "dnt", pick(["Acme", "Cart"]), pick(["on", "off"])) };
      }
    };
    const compared = async (where: string) => {
      const state = (await get<ConstellationState>("/api/state")).body;
      const overview = (await get<ConstellationOverview>("/api/overview")).body;
      const draft = applyChanges(state.workspace, state.drafts);
      const known = new Set(["shared", ...Object.keys(state.workspace.projects), ...state.drafts.map((d) => d.scope.project)]);
      for (const view of viewsOf(draft)) {
        const layers = loadable(layersFor(view).map(scopeKey), known);
        if (layers.length === 0) continue;
        const answer = await get<LayerGlossary>(glossaryPath(layers));
        expect(answer.status, answer.text).toBe(200);
        expect(seenIn(shown(overview, [answer.body]), view), `${where}, ${scopeKey(view)}`).toBe(seenIn(draft, view));
      }
      const publishedIn = new Map(toEntities(state.workspace).map((e) => [entityRef(e), scopeKey(entityScope(e))]));
      return state.drafts.filter((d) => publishedIn.has(d.ref) && publishedIn.get(d.ref) !== scopeKey(d.scope)).length;
    };

    await call("/api/drafts", { items: ["blog", "docs"].map((id) => ({ after: { kind: "project", value: project(id, LOCALES) } })) });
    await call("/api/publish", { refs: ["project:blog", "project:docs"], note: "start" });
    let moved = 0;
    for (let step = 0; step < 40; step++) {
      const where = `seed ${seed}, step ${step}`;
      const state = (await get<ConstellationState>("/api/state")).body;
      const published = toEntities(state.workspace).filter((e) => e.kind !== "project");
      const roll = random(10);
      if (roll < 3) {
        const items = Array.from({ length: 1 + random(3) }, () => {
          const old = published.length > 0 && random(2) === 0 ? pick(published) : null;
          if (old && random(4) === 0) return { ref: entityRef(old), after: null };
          return { after: old && "id" in old.value ? entry(entityScope(old), old.value.id) : entry(layer()) };
        });
        await call("/api/drafts", { items }, pick([ADMIN, EDITOR]));
      } else if (roll < 5 && state.drafts.length > 0) {
        await call("/api/publish", { refs: state.drafts.filter(() => random(2) === 0).map((d) => d.ref), note: where });
      } else if (roll < 7) {
        // Asked for, then the same id is drafted in another layer while it waits; approving leaves both.
        const id = `w${step}`;
        const first = entry(at("blog", pick(LOCALES), "all"), id);
        await call("/api/drafts", { items: [{ after: first }] }, EDITOR);
        const asked = await call("/api/requests", { refs: [entityRef(first)], note: where }, EDITOR);
        if (asked.status !== 200) continue;
        const other = entry(at("docs", pick(LOCALES), "all"), id);
        if (other.kind === first.kind) await call("/api/drafts", { items: [{ after: other }] });
        const [pending] = await db.all("SELECT id FROM requests WHERE status = 'pending' ORDER BY at DESC LIMIT 1");
        // A refusal, such as two markers for one entry, leaves the request waiting.
        await call(`/api/requests/${String(pending?.id)}/approve`, { note: where });
      } else if (roll < 9) {
        const content = JSON.stringify(Array.from({ length: 1 + random(3) }, () => entry(layer())));
        await call("/api/import", { format: "entities", scope: GLOBAL, content });
      } else {
        await call("/api/drafts/discard", { drafts: state.drafts.slice(0, 1).map(({ ref, version }) => ({ ref, version })) });
      }
      moved += await compared(where);
    }
    return moved;
  }

  it("gives every view what the whole state gives it, after saves, publishes, approvals and imports", async () => {
    let moved = 0;
    for (let seed = 1; seed <= Math.max(10, SEEDS / 10); seed++) moved += await session(seed);
    expect(moved).toBeGreaterThan(0);
  });
});
