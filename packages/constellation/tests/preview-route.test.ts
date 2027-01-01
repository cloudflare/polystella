import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import {
  type Change,
  type DeletionImpact,
  type DeploymentModels,
  type Entity,
  type Project,
  type Scope,
  applyChanges,
  deletionImpact,
  entityRef,
  entityScope,
  findConflicts,
  inRemoved,
  latestRelease,
  planReleases,
  previewDigest,
  recordChange,
  scopeKey,
  toEntities,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { HEADLINES_AT_ONCE } from "../src/labels.js";
import type { DraftList, FullDraft, Headline, OpenedRequest } from "../src/server/drafts.js";
import type { DraftsPreview, RemovalPreview, RequestPreview } from "../src/server/preview.js";
import { type SqlDatabase, type SqlRow, createConstellation, memorySnapshots, migrate, parseEntity } from "../src/server/index.js";
import {
  insertServiceAccount,
  loadDrafts,
  loadWorkspace,
  publishEntities,
  raiseReview,
  saveDraft,
  saveModelSettings,
  savePerson,
  saveRequest,
} from "../src/server/store.js";
import {
  impactLines,
  layersOf,
  proposedRemoval,
  publishPlan,
  removalTitle,
  requestLabel,
  uncoveredLayers,
  whoCanPublish,
  summarizeSources,
} from "./app-calculation.js";
import { type PublishSummary, summaryOf as rowsOf } from "../ui/src/summary.js";
import { describeChange } from "./describe-change.js";
import {
  GLOBAL,
  at,
  change,
  dnt,
  inflection,
  marker,
  project,
  randomFrom,
  rule,
  term,
  readingEverything,
  type EverythingAnswer,
} from "./fixtures.js";

/** How many entries of a project are read at once. Few, so that the random workspaces are read in parts too. */
const parts = vi.hoisted(() => ({ atOnce: 10_000 }));
vi.mock("../src/server/store.js", async (original) => {
  const store = await original<typeof import("../src/server/store.js")>();
  return { ...store, loadEntriesInParts: (db: SqlDatabase, project: string) => store.loadEntriesInParts(db, project, parts.atOnce) };
});
afterEach(() => {
  parts.atOnce = 10_000;
});

const ADMIN = "inger@example.com";
const EDITOR = "roberta@example.com";
const LOCALES = ["de-DE", "ja-JP", "fr-FR"];
/** Whole numbers, because an object lists those first. */
const PROJECTS = ["blog", "a", "a-b", "2024", "7"];
/** `SEEDS=5000 vitest run tests/preview-route.test.ts` looks further than CI does. */
const SEEDS = Number(process.env.SEEDS ?? 100);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const TABLES = ["entities", "drafts", "releases", "requests", "reviews", "retired_sources", "source_delivery", "model_settings", "events"];
const everything = async (db: SqlDatabase): Promise<Record<string, SqlRow[]>> =>
  Object.fromEntries(await Promise.all([...TABLES, "publishes", "people"].map(async (t) => [t, await db.all(`SELECT * FROM ${t}`)])));

function signedIn(db: SqlDatabase, email = ADMIN, snapshots = memorySnapshots(), models?: DeploymentModels) {
  const app = readingEverything(createConstellation)({
    db,
    snapshots,
    admins: [ADMIN],
    identity: async () => ({ email }),
    models,
    log: () => {},
  });
  return async <T = EverythingAnswer>(path: string, body?: object) => {
    const init = body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
    return { status: response.status, body: (await response.json()) as T & { error?: string; code?: string } };
  };
}

const seen = new Map<string, number>();
const count = (what: string, when = true) => when && seen.set(what, (seen.get(what) ?? 0) + 1);

/** A random database: projects, entries, people with some rights, drafts, requests, pins, flags, releases and model settings. */
async function world(seed: number, crowded = false) {
  const random = randomFrom(seed * 104_729);
  const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
  const some = <T>(items: readonly T[], of = 2): T[] => items.filter(() => random(of) > 0);
  let made = 0;
  const layer = (id = pick(crowded ? ["blog", "blog", "a", "shared"] : [...PROJECTS, "shared"])): Scope =>
    id === "shared"
      ? at("shared", pick(["global", ...LOCALES]))
      : at(id, pick(["global", ...LOCALES]), pick(["all", "all", "default", "mobile"]));
  const newProject = (id: string): Entity => {
    const locales = LOCALES.filter(() => random(4) > 0);
    const own = some(locales);
    const mobile = { id: "mobile", name: "Mobile", ...(random(2) > 0 && own.length > 0 ? { locales: own } : {}) };
    const value = project(id, locales, {
      name: pick([`Project ${id}`, `Renamed ${id}`]),
      sourceLocale: pick(["en", "de-DE"]),
      useShared: { rules: random(4) > 0, dnt: random(4) > 0, terms: random(4) > 0 },
      sources: [
        { id: "default", name: "Default", ...(random(5) === 0 ? { format: "json" as const } : {}) },
        ...(random(3) > 0 ? [mobile] : []),
      ],
    });
    return parseEntity({ kind: "project", value });
  };
  const inOneLanguage = (scope: Scope): Scope => (scope.locale === "global" ? { ...scope, locale: pick(LOCALES) } : scope);
  const entry = (scope: Scope, id = `e${++made}`, kind = random(12)): Entity => {
    const text = pick(["Acme", "acme", "ACME", "Cart", "İ", "i\u0307"]);
    const flags = { ...(random(3) === 0 ? { inflections: true } : {}), ...(random(3) === 0 ? { ignoreCase: random(2) > 0 } : {}) };
    const category = pick(["tone", "length", "dates"]);
    if (kind < 5) return parseEntity({ kind: "rule", value: rule(id, category, scope, pick(["Warm", "Brief", "Kind"])) });
    if (kind < 7) return parseEntity({ kind: "dnt", value: dnt(id, scope, text, flags) });
    if (kind < 9) return parseEntity({ kind: "term", value: term(id, inOneLanguage(scope), text, pick(["eins", "zwei"]), flags) });
    if (kind === 9) return { kind: "readme", value: { scope, body: pick(["Hi", "Ho"]) } };
    if (kind === 10 && scope.project === "shared")
      return parseEntity({ kind: "inflection", value: inflection(pick(["en", "de"]), { suffixes: [["", pick(["en", "s"])]] }) });
    return { kind: "marker", value: marker(id, inOneLanguage(scope), "rules", category, pick(["on", "off"] as const)) };
  };
  const db = sqlite();
  await migrate(db);
  const start = [
    ...PROJECTS.filter(() => random(5) > 0).map(newProject),
    ...Array.from({ length: crowded ? 60 + random(60) : 12 + random(30) }, () => entry(layer())),
  ];
  const now = [...new Map(start.map((e) => [entityRef(e), e])).values()];
  const changesBy = (n: number, by: string): Change[] => {
    let list: Change[] = [];
    for (let i = 0; i < n; i++) {
      const roll = random(10);
      let before: Entity | null = null;
      let after: Entity | null = null;
      if (roll < 3) after = entry(layer());
      else if (roll < 5) before = pick(now);
      else if (roll < 7) {
        before = pick(now);
        if (before.kind === "project") after = newProject(before.value.id);
        else if ("id" in before.value) {
          const kind = { rule: 0, dnt: 5, term: 7, marker: 11, readme: 9, inflection: 10 }[before.kind];
          // An approval can leave a waiting draft that moves its entry to another layer.
          after = entry(random(6) > 0 ? before.value.scope : layer(), before.value.id, kind);
        }
      } else {
        const id = pick(PROJECTS);
        after = random(3) === 0 && now.some((e) => entityRef(e) === `project:${id}`) ? null : newProject(id);
        before = after ? null : (now.find((e) => entityRef(e) === `project:${id}`) ?? null);
      }
      const subject = after ?? before;
      if (!subject) continue;
      before = now.find((e) => entityRef(e) === entityRef(subject)) ?? null;
      // Someone published over it since.
      if (before?.kind === "project" && random(8) === 0) before = newProject(before.value.id);
      const time = `2026-12-${10 + (made % 18)}`;
      list = recordChange<Change>(list, {
        id: `c${++made}`,
        ref: entityRef(subject),
        scope: entityScope(subject),
        before,
        after,
        by,
        at: time,
      });
    }
    return plain(list);
  };
  const grants = (n: number) =>
    Array.from({ length: n }, () => {
      const id = pick([...PROJECTS, "*", "shared"]);
      const source = id === "*" || id === "shared" ? "*" : pick(["*", "*", "mobile"]);
      return { project: id, source, locale: pick(["*", "*", "de-DE", "global"]) };
    });
  const waiting = { note: "Please", status: "pending" as const, settledBy: null, settledAt: null, comment: "", preview: "" };
  const requests = Array.from({ length: random(4) }, (_, i) => ({
    ...waiting,
    id: `r${i}`,
    by: crowded && random(2) === 0 ? "service-account:ci" : EDITOR,
    at: `2026-12-0${i + 1}`,
    changes: changesBy(1 + random(2), EDITOR),
  })).filter((r) => r.changes.length > 0);
  await db.batch([
    ...publishEntities(
      now.map((e) => change(null, e)),
      0,
    ),
    savePerson({ email: ADMIN, name: "Inger", grants: [] }),
    savePerson({ email: EDITOR, name: "Roberta", grants: grants(4) }),
    savePerson({ email: "ada@example.com", name: "Ada", grants: grants(3) }),
    insertServiceAccount({
      id: "ci",
      name: "CI",
      disabled: false,
      grants: grants(2).map((g) => ({ ...g, permissions: ["glossary:read"] })),
    }),
    ...PROJECTS.filter(() => random(2) === 0).map((id) => ({
      sql: "INSERT INTO source_delivery (project, source, pin) VALUES (?, ?, 1)",
      params: [id, pick(["default", "mobile"])],
    })),
    ...some(PROJECTS).map((id) => ({
      sql: "INSERT INTO releases (project, source, number, locales, dropped, note, by, at, snapshot) VALUES (?, 'default', ?, '[]', '[]', '', '', '', ?)",
      params: [id, 1 + random(4), id],
    })),
    ...some([...PROJECTS, "shared", "shared"]).map((id) =>
      saveModelSettings({ scope: layer(id), settings: { maxTokens: 1024 }, revision: 1 }),
    ),
    ...some(now)
      .slice(0, 6)
      .map((e) => raiseReview({ ref: entityRef(e), reason: "changed", at: "1" })),
    ...requests.map(saveRequest),
    ...changesBy(crowded ? 12 + random(20) : 2 + random(9), pick([ADMIN, EDITOR])).map(saveDraft),
  ]);
  return { db, random, pick, some, newProject, requests };
}

/**
 * What the app showed when it worked this out itself, apart from two things where the publish is right and the app isn't. A new project whose id is a
 * whole number comes first. And the entries a removal deletes count for the releases, which only matters to one that names
 * no language.
 */
function summaryOf(state: EverythingAnswer, changes: Change[], impact: DeletionImpact | null): PublishSummary {
  const { workspace: published, releases } = state;
  const { rows, unchanged } = summarizeSources(published, changes, releases);
  const edited = applyChanges(published, changes);
  // As `whole-publish.ts` does it.
  const cleanup = toEntities(edited)
    .filter((e) => e.kind !== "project" && impact !== null && inRemoved(impact.removed, entityScope(e)))
    .map((e): Change => ({ id: "", ref: entityRef(e), scope: entityScope(e), before: e, after: null, by: "", at: "" }));
  const plans = planReleases(published, applyChanges(edited, cleanup), [...changes, ...cleanup]);
  const right = rows.map((row) => {
    const plan = plans.find((p) => p.project === row.project && p.source === row.source);
    const release = plan
      ? { number: latestRelease(releases, row.project, row.source) + 1, locales: plan.locales, dropped: plan.dropped }
      : null;
    if (JSON.stringify(release) !== JSON.stringify(row.release)) {
      expect([release, row.release]).toEqual(expect.arrayContaining([null, expect.objectContaining({ locales: [], dropped: [] })]));
      count(release ? "a release the app doesn't name" : "a release the app names that isn't made");
      if (process.env.SEEDS && !release) console.log(JSON.stringify([row.project, row.source, impact?.removed, changes]));
    }
    return { ...row, release };
  });
  const order = Object.keys({ ...published.projects, ...edited.projects });
  return plain({ rows: right.toSorted((a, b) => order.indexOf(a.project) - order.indexOf(b.project)), unchanged });
}

const removalOf = (state: EverythingAnswer, changes: Change[], impact: DeletionImpact | null): RemovalPreview | null =>
  impact && {
    title: removalTitle(state.workspace, impact.removed),
    lines: impactLines(state, changes, impact),
    blockedBy: impact.blocks.map((r) => requestLabel(state, r)),
    needs: uncoveredLayers(state, state.me.grants, impact.requires),
    who: whoCanPublish(state, changes, impact),
  };

/** Compares the list, the headlines and each full draft with what the state's drafts say. Resolves to every draft's title. */
async function compareDraftRoutes(
  call: ReturnType<typeof signedIn>,
  { workspace, drafts }: EverythingAnswer,
  where: string,
): Promise<Map<string, string>> {
  const conflicts = new Set(findConflicts(workspace, drafts).map((c) => c.ref));
  const layerOf = ({ scope }: { scope: Scope }) => JSON.stringify(scope);
  const { layers } = (await call<DraftList>("/api/drafts")).body;
  expect(layers.map(layerOf).toSorted(), where).toEqual([...new Set(drafts.map(layerOf))].toSorted());
  for (const layer of layers) {
    const own = drafts.filter((d) => layerOf(d) === layerOf(layer));
    expect(layer.drafts, where).toEqual(own.map((d) => [d.ref, d.version]));
    expect(layer.conflicts, where).toEqual(own.filter((d) => conflicts.has(d.ref)).map((d) => d.ref));
    expect(new Set(layer.by), where).toEqual(new Set(own.map((d) => d.by)));
  }
  if (drafts.length === 0) return new Map();
  expect(drafts.length, where).toBeLessThanOrEqual(HEADLINES_AT_ONCE);
  const view = applyChanges(workspace, drafts);
  const refs = drafts.map((d) => d.ref);
  const { headlines } = (await call<{ headlines: Headline[] }>("/api/drafts/headlines", { refs })).body;
  expect(headlines.length, where).toBe(drafts.length);
  for (const [i, draft] of drafts.entries()) {
    const { ref, version, by, at: time } = draft;
    const { kind, title } = describeChange(draft, view);
    const isOverride = kind === "New override";
    // Only an opened draft says what it overrides.
    const shown = isOverride ? `New ${ref.startsWith("rule:") ? "rule" : "term"}` : kind;
    expect(headlines[i], `${where}, ${ref}`).toEqual({ ref, version, by, at: time, title, kind: shown });
    const { draft: whole, overrides } = (await call<FullDraft>(`/api/drafts/${encodeURIComponent(ref)}`)).body;
    expect([whole, overrides !== null], `${where}, ${ref}`).toEqual([draft, isOverride]);
    count("a draft that overrides another", isOverride);
  }
  count("a draft published over", conflicts.size > 0);
  return new Map(headlines.map((h) => [h.ref, h.title]));
}

describe("a preview, compared with what the app works out from everything", () => {
  /** Refusals a publish gives for reasons a preview doesn't look at, or shows in another way. */
  const REFUSED =
    /so these changes can't be published|Someone published over some of these|Another entry already turns|This would remove part of/;

  afterAll(() => {
    if (process.env.SEEDS) console.log([...seen].map(([what, n]) => `${n} ${what}`).join("\n"));
  });

  it("says the same in random workspaces, and publishing it does what it said", { timeout: 1_200_000 }, async () => {
    // The second half has more entries and drafts in fewer layers, so removals list more than the 8 names a line shows.
    for (let seed = 1; seed <= SEEDS * 2; seed++) {
      parts.atOnce = 1 + (seed % 5);
      const { db, random, pick, some, newProject, requests } = await world(seed, seed > SEEDS);
      const call = signedIn(db, random(3) === 0 ? ADMIN : EDITOR);
      const { body: state } = await call("/api/everything");
      const stored = await everything(db);
      const published = state.workspace;
      const versions = (drafts: { ref: string; version: string }[]) => drafts.map(({ ref, version }) => ({ ref, version }));

      const titles = await compareDraftRoutes(call, state, `seed ${seed}, the list of drafts`);

      let last: DraftsPreview | undefined;
      let removing: DeletionImpact | null = null;
      for (let round = 0; round < 4; round++) {
        const ticked = round === 0 ? state.drafts : some(state.drafts, 3);
        if (ticked.length === 0) continue;
        const where = `seed ${seed}, round ${round}`;
        const plan = publishPlan(state, new Set(ticked.map((d) => d.ref)));
        const { direct, needsApproval, chosen, impact, requestImpact } = plan;
        const summary = summaryOf(state, direct.length > 0 ? direct : chosen, direct.length > 0 ? impact : requestImpact);
        const { status, body: preview } = await call<DraftsPreview>("/api/preview", { drafts: versions(ticked) });
        expect(status, `${where}: ${preview.error}`).toBe(200);
        const byRef = (drafts: { ref: string; version: string }[]) => versions(drafts).sort((a, b) => (a.ref < b.ref ? -1 : 1));
        expect(byRef(preview.publish?.drafts ?? []), where).toEqual(byRef(direct));
        expect(byRef(preview.request?.drafts ?? []), where).toEqual(byRef(needsApproval));
        expect(new Map(preview.discarded.flatMap(({ why, refs }) => refs.map((ref) => [ref, why]))), where).toEqual(plan.discarded);
        expect(preview.conflicts, where).toEqual(findConflicts(published, chosen).map((c) => c.ref));
        expect(preview.titles, where).toEqual(chosen.slice(0, 5).map((c) => titles.get(c.ref)));
        expect(plain(rowsOf(preview, state.workspace.projects)), where).toEqual(summary);
        expect(preview.publish?.removes ?? null, where).toEqual(plain(removalOf(state, direct, impact)));
        expect(preview.request?.removes ?? null, where).toEqual(plain(removalOf(state, needsApproval, requestImpact)));
        expect(preview.request?.needs ?? [], where).toEqual(
          uncoveredLayers(state, state.me.grants, needsApproval.length > 0 ? layersOf(needsApproval, requestImpact) : []),
        );
        count("part to publish, part to approve", direct.length > 0 && needsApproval.length > 0);
        count("nothing to publish without approval", direct.length === 0);
        count("a removal to publish", impact !== null);
        count("a removal to approve", requestImpact !== null);
        count("drafts a removal discards", plan.discarded.size > 0);
        count("a request in the way", (impact?.blocks.length ?? 0) > 0);
        count("a request that closes", (impact?.closes.length ?? 0) > 0);
        count("a conflict", preview.conflicts.length > 0);
        count(
          "more names than a line lists",
          [preview.publish, preview.request].some((p) => p?.removes?.lines.some((l) => l.more > 0)),
        );
        [last, removing] = [preview, impact];
      }

      const drafted = applyChanges(state.workspace, state.drafts);
      for (const request of requests) {
        const words = (await call<OpenedRequest>(`/api/requests/${request.id}`)).body.changes.map(({ kind, title }) => ({ kind, title }));
        const expected = request.changes.map((c) => describeChange(c, drafted));
        expect(words, `seed ${seed}, ${request.id}`).toEqual(expected.map(({ kind, title }) => ({ kind, title })));
        for (const { kind, title } of words) {
          count("a request that overrides another entry", kind === "New override");
          count("a request that turns a rule on or off, by its name", title.startsWith("Rule: "));
        }
        const where = `seed ${seed}, request ${request.id}`;
        const impact = deletionImpact(state, request.changes, request.id);
        const summary = summaryOf(state, request.changes, impact);
        const { body: preview } = await call<RequestPreview>("/api/preview", { request: request.id });
        expect(preview.error, where).toBeUndefined();
        expect(preview.confirm, where).toBe(await previewDigest(published, request.changes, impact));
        expect(preview.moved, where).toBe(true);
        expect(plain(rowsOf(preview, state.workspace.projects)), where).toEqual(summary);
        expect(preview.removes, where).toEqual(plain(removalOf(state, request.changes, impact)));
        expect(preview.conflicts, where).toEqual(findConflicts(published, request.changes).map((c) => c.ref));
        count("a request that removes something", impact !== null);
      }

      const id = pick(PROJECTS);
      const next = random(2) === 0 ? null : (newProject(id).value as Project);
      const proposal = proposedRemoval(state, id, next);
      const answer = await call<{ removes: RemovalPreview | null }>("/api/preview", { project: { id, after: next } });
      expect(answer.body.error).toBeUndefined();
      expect(answer.body.removes, `seed ${seed}, project ${id}`).toEqual(
        plain(proposal && removalOf(state, [proposal.change], proposal.impact)),
      );
      count("a project change that removes something", proposal !== null);
      count("a project change that removes nothing", proposal === null);
      expect(await everything(db), `seed ${seed}: a preview writes nothing`).toEqual(stored);

      if (!last?.publish) continue;
      const { drafts, fingerprint } = last.publish;
      const result = await call("/api/publish", { drafts, fingerprint });
      const where = `seed ${seed}, publish: ${result.body.error}`;
      if (result.status !== 200) {
        expect(result.body.error, where).toMatch(REFUSED);
        expect(await everything(db), where).toEqual(stored);
        count("refused after its preview");
        continue;
      }
      count("published after its preview");
      const after = await everything(db);
      const releases = after.releases?.filter((r) => !stored.releases?.some((o) => JSON.stringify(o) === JSON.stringify(r))) ?? [];
      const named = last.sources.flatMap(({ project: p, source, release }) => (release ? [{ project: p, source, ...release }] : []));
      const made = releases.map((r) => ({
        project: r.project,
        source: r.source,
        number: r.number,
        locales: JSON.parse(String(r.locales)),
        dropped: JSON.parse(String(r.dropped)),
      }));
      expect(made, where).toEqual(named);
      const own = new Map(state.drafts.filter((d) => drafts.some((x) => x.ref === d.ref)).map((d) => [d.ref, d]));
      const left = toEntities(applyChanges(published, [...own.values()])).map(entityRef);
      const removed = new Set(removing?.entries.map(entityRef));
      expect(new Set(toEntities(await loadWorkspace(db)).map(entityRef)), where).toEqual(new Set(left.filter((ref) => !removed.has(ref))));
      const gone = new Set([...drafts.map((d) => d.ref), ...(removing?.drafts.map((d) => d.ref) ?? [])]);
      expect(new Set(after.drafts?.map((d) => d.ref)), where).toEqual(
        new Set(state.drafts.flatMap((d) => (gone.has(d.ref) ? [] : [d.ref]))),
      );
      const closed = after.requests?.filter((r) => r.status === "closed").map((r) => r.id);
      expect(closed, where).toEqual(removing?.closes.map((r) => r.id).toSorted() ?? []);
    }
  });

  it("met every kind of preview in them", () => {
    const kinds = [
      "part to publish, part to approve",
      "nothing to publish without approval",
      "a removal to publish",
      "a removal to approve",
      "drafts a removal discards",
      "a request in the way",
      "a request that closes",
      "a conflict",
      "more names than a line lists",
      "a request that removes something",
      "a project change that removes something",
      "a project change that removes nothing",
      "refused after its preview",
      "published after its preview",
    ];
    expect(kinds.filter((kind) => !seen.has(kind))).toEqual([]);
  });
});

/** A database with these entries, drafts of `changes`, and Roberta, who may publish the blog and delete it. */
async function opened(entities: Entity[], ...changes: Change[]) {
  const db = sqlite();
  await migrate(db);
  await db.batch([
    ...publishEntities(
      entities.map((e) => change(null, e)),
      0,
    ),
    savePerson({ email: ADMIN, name: "Inger", grants: [] }),
    savePerson({ email: EDITOR, name: "Roberta", grants: [{ project: "blog", source: "*", locale: "*" }] }),
    ...changes.map(saveDraft),
  ]);
  const snapshots = memorySnapshots();
  const call = signedIn(db, ADMIN, snapshots);
  await call("/api/everything");
  const drafts = async (...refs: string[]) =>
    (await loadDrafts(db)).filter((d) => refs.length === 0 || refs.includes(d.ref)).map(({ ref, version }) => ({ ref, version }));
  const preview = async (...refs: string[]) => (await call<DraftsPreview>("/api/preview", { drafts: await drafts(...refs) })).body;
  return { db, snapshots, call, drafts, preview };
}
const named = (id: string, locales = ["de-DE"], extra: Partial<Project> = {}): Entity => ({
  kind: "project",
  value: project(id, locales, { name: id === "blog" ? "Blog" : "Shop", ...extra }),
});
const ruled = (id: string, scope: Scope, instruction: string): Entity => ({ kind: "rule", value: rule(id, id, scope, instruction) });
const word = (id: string, scope: Scope, source: string, translation: string): Entity => ({
  kind: "term",
  value: term(id, scope, source, translation),
});
const everywhere = at("shared", "global");

describe("what a preview says", () => {
  it("names a release that comes only from the entries a removal deletes", async () => {
    // The shop is written in German and also offers it as a language. Its app is only translated into Japanese.
    const shop = (locales: string[]) =>
      named("shop", locales, {
        sourceLocale: "de-DE",
        sources: [
          { id: "site", name: "Site" },
          { id: "app", name: "App", locales: ["ja-JP"] },
        ],
      });
    const [before, after] = [shop(["de-DE", "ja-JP"]), shop(["ja-JP"])];
    // Translation requests into German read this instruction, for the app too, and removing German deletes it.
    const { db, call, preview } = await opened([before, ruled("tone", at("shop", "de-DE"), "Be warm.")], change(before, after));
    const { sources, publish } = await preview();
    expect(sources.map(({ name, release }) => [name, release])).toEqual([
      ["Shop · Site", { number: 1, locales: [], dropped: ["de-DE"] }],
      ["Shop · App", { number: 1, locales: [], dropped: [] }],
    ]);

    const { body: state } = await call("/api/everything");
    const today = summarizeSources(state.workspace, state.drafts, state.releases).rows;
    expect(today.map((r) => [r.name, r.release?.number])).toEqual([
      ["Shop · Site", 1],
      ["Shop · App", undefined],
    ]);
    expect((await call("/api/publish", { ...publish })).status).toBe(200);
    expect((await db.all("SELECT source, number FROM releases ORDER BY source")).map((r) => ({ ...r }))).toEqual([
      { source: "app", number: 1 },
      { source: "site", number: 1 },
    ]);
  });

  it("names no release for a new source whose only entries the removal deletes", async () => {
    const sources = [{ id: "site", name: "Site" }];
    const before = named("shop", ["de-DE"], { sourceLocale: "en", sources });
    const after = named("shop", [], { sourceLocale: "de-DE", sources: [...sources, { id: "app", name: "App" }] });
    const { db, call, preview } = await opened([before, ruled("tone", at("shop", "de-DE"), "Be warm.")], change(before, after));
    const { sources: rows, publish } = await preview();
    expect(rows.map(({ name, release }) => [name, release?.number])).toEqual([
      ["Shop · Site", 1],
      ["Shop · App", undefined],
    ]);
    const { body: state } = await call("/api/everything");
    expect(summarizeSources(state.workspace, state.drafts, state.releases).rows.map((r) => r.release?.number)).toEqual([1, 1]);
    expect((await call("/api/publish", { ...publish })).status).toBe(200);
    expect((await db.all("SELECT source FROM releases")).map((r) => r.source)).toEqual(["site"]);
  });

  it("sends a line that changes many sources once", async () => {
    const { preview } = await opened([named("blog"), named("shop")], change(null, ruled("tone", everywhere, "Be warm.")));
    const { sources, lines } = await preview();
    expect(lines).toEqual([{ list: "styleRules", entry: { category: "tone", instruction: "Be warm." } }]);
    expect(sources.map((s) => s.diffs)).toEqual([
      [{ locale: "de-DE", removed: [], added: [0] }],
      [{ locale: "de-DE", removed: [], added: [0] }],
    ]);
  });

  it("names a release for rules that only change places, without lines", async () => {
    const [first, second] = [ruled("a", everywhere, "Warm"), ruled("b", at("blog", "global"), "Brief")];
    const { preview } = await opened(
      [named("blog"), first, second],
      change(first, null),
      // The same text in the project's own layer, which comes after the project's other rule.
      change(null, { kind: "rule", value: rule("a2", "a", at("blog", "global"), "Warm") }),
    );
    expect((await preview()).sources).toMatchObject([{ release: { number: 1, locales: ["de-DE"], dropped: [] }, diffs: [] }]);
  });

  it("lists words in the same order whatever language the server runs in", async () => {
    // Swedish sorts Ä after Z, and English next to A.
    const words = ["Zebra", "Äpfel", "Apfel"].map((w) => change(null, word(w, at("blog", "de-DE"), w, "x")));
    const swedish = new Intl.Collator("sv");
    const native = String.prototype.localeCompare;
    String.prototype.localeCompare = function (other: string, ...rest: [Intl.LocalesArgument?, Intl.CollatorOptions?]) {
      return rest.length > 0 ? native.call(this, other, ...rest) : swedish.compare(String(this), other);
    };
    try {
      const { lines } = await (await opened([named("blog")], ...words)).preview();
      expect(lines.map((l) => (l.list === "preferredTranslations" ? l.source : ""))).toEqual(["Apfel", "Äpfel", "Zebra"]);
    } finally {
      String.prototype.localeCompare = native;
    }
  });

  it("splits what someone can publish from what they have to ask for, and publishes the first part alone", async () => {
    const { db, drafts } = await opened(
      [named("blog"), named("shop")],
      change(null, word("mine", at("blog", "de-DE"), "cart", "Korb")),
      change(null, word("theirs", at("shop", "de-DE"), "cart", "Wagen")),
    );
    const read: unknown[] = [];
    const watched: SqlDatabase = {
      ...db,
      async all(sql, params) {
        if (sql.includes("(layer, ref) > (?, ?)")) read.push(params?.[2]);
        return db.all(sql, params);
      },
    };
    const { body } = await signedIn(watched, EDITOR)<DraftsPreview>("/api/preview", { drafts: await drafts() });
    // The answer is about the first part, so the project only the second one changes is neither read nor called unchanged.
    expect(read).toEqual(["shared", "blog"]);
    expect(body.unchanged).toEqual([]);
    const roberta = signedIn(db, EDITOR);
    expect(body.publish?.drafts.map((d) => d.ref)).toEqual(["term:mine"]);
    expect(body.request).toMatchObject({ drafts: [{ ref: "term:theirs" }], removes: null, needs: ["Shop · de-DE"] });
    expect(body.sources.map((s) => s.project)).toEqual(["blog"]);
    expect((await roberta("/api/publish", { ...body.publish })).status).toBe(200);
    expect((await drafts()).map((d) => d.ref)).toEqual(["term:theirs"]);
  });

  it("asks for approval of two removals that only together close a request the person has no rights to", async () => {
    const both = [named("blog"), named("shop")];
    const { db, drafts } = await opened(both, ...both.map((p) => change(p, null)));
    const german = ["blog", "shop"].map((id) => change(null, word(id, at(id, "de-DE"), "cart", "Korb")));
    const request = { id: "r", by: ADMIN, at: "2026-12-01", note: "", status: "pending" as const, changes: german, preview: "" };
    await db.batch([
      // Enough for the projects themselves, but not for what the request changes in German.
      savePerson({
        email: EDITOR,
        name: "Roberta",
        grants: ["blog", "shop"].map((id) => ({ project: id, source: "*", locale: "global" })),
      }),
      saveRequest({ ...request, settledBy: null, settledAt: null, comment: "" }),
    ]);
    const { body } = await signedIn(db, EDITOR)<DraftsPreview>("/api/preview", { drafts: await drafts() });
    expect(body.publish).toBeNull();
    expect(body.request).toMatchObject({ drafts: await drafts(), needs: ["Blog · de-DE", "Shop · de-DE"] });
  });

  it("confirms an approval, and says when it does something else than when it was asked for", async () => {
    const mine = change(null, word("mine", at("blog", "de-DE"), "cart", "Korb"));
    const shared = word("shared", at("shared", "de-DE"), "cart", "Wagen");
    const { db, call, drafts, preview } = await opened([named("blog")], mine);
    await signedIn(db, EDITOR)("/api/requests", { drafts: await drafts() });
    const [request] = (await call("/api/everything")).body.requests;
    const ask = async () => (await call<RequestPreview>("/api/preview", { request: request?.id })).body;
    expect(await ask()).toMatchObject({ moved: false, confirm: request?.preview });
    // Now approving replaces the shared translation.
    await db.batch([saveDraft(change(null, shared))]);
    expect((await call("/api/publish", { ...(await preview("term:shared")).publish })).status).toBe(200);
    const again = await ask();
    expect(again).toMatchObject({ moved: true, sources: [{ release: { number: 2 } }] });
    expect((await call(`/api/requests/${request?.id}/approve`, {})).status).toBe(409);
    expect((await call(`/api/requests/${request?.id}/approve`, { confirm: again.confirm })).status).toBe(200);
  });
});

describe("what a preview refuses", () => {
  const blog = named("blog");
  it.each<[string, object, number, RegExp]>([
    ["nothing", {}, 400, /^Send one of drafts, request and project$/],
    ["two at once", { drafts: [], request: "x" }, 400, /^Send one of/],
    ["no drafts", { drafts: [] }, 400, /^Pick at least one/],
    ["drafts that aren't a list", { drafts: "all" }, 400, /^drafts must list the ref and version/],
    ["another version of a draft", { drafts: [{ ref: "term:w", version: "old" }] }, 409, /some of these drafts changed or are gone/],
    ["a draft that is gone", { drafts: [{ ref: "term:gone", version: "1" }] }, 409, /some of these drafts changed or are gone/],
    ["a request that isn't there", { request: "gone" }, 404, /^No such request$/],
    ["a project without its change", { project: { id: "blog" } }, 400, /./],
    ["a project id that is a number", { project: { id: 2024, after: null } }, 400, /./],
    ["a project that is null", { project: null }, 400, /./],
    ["a request that is null", { request: null }, 400, /./],
    ["drafts that are null", { drafts: null }, 400, /^drafts must list the ref and version/],
    ["a draft whose ref isn't text", { drafts: [{ ref: 1, version: "x" }] }, 400, /./],
    ["a draft without a version", { drafts: [{ ref: "term:w" }] }, 400, /./],
    ["a project under another id", { project: { id: "blog", after: { ...named("shop").value } } }, 400, /must have the id/],
    ["a project that isn't valid", { project: { id: "blog", after: { id: "blog" } } }, 400, /./],
  ])("%s", async (_what, body, status, error) => {
    const { db, call } = await opened([blog], change(null, word("w", at("blog", "de-DE"), "cart", "Korb")));
    const before = await everything(db);
    const answer = await call("/api/preview", body);
    expect([answer.status, answer.body.error]).toEqual([status, expect.stringMatching(error)]);
    expect(answer.body.code).toBe({ 400: "INVALID_REQUEST", 404: "REQUEST_NOT_FOUND", 409: "DRAFTS_CHANGED" }[status]);
    expect(await everything(db)).toEqual(before);
  });

  it("a request that is closed, and callers who aren't signed in as a person", async () => {
    const { db, call, drafts } = await opened([blog], change(null, word("w", at("blog", "de-DE"), "cart", "Korb")));
    const [request] = (await call("/api/requests", { drafts: await drafts() })).body.requests;
    await call(`/api/requests/${request?.id}/withdraw`, {});
    expect(await call("/api/preview", { request: request?.id })).toMatchObject({
      status: 409,
      body: { error: "This request is already closed", code: "REQUEST_CLOSED" },
    });
    for (const identity of [null, { service: "ci" }, { email: "service-account:ci" }] as unknown[]) {
      const app = readingEverything(createConstellation)({
        db,
        snapshots: memorySnapshots(),
        admins: [ADMIN],
        identity: async () => identity as { email: string },
        log: () => {},
      });
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request: request?.id }) };
      expect((await app.fetch(new Request("https://constellation.test/api/preview", init))).status).toBe(401);
    }
  });
});

describe("publishing what a preview showed, after something changed", () => {
  const blog = named("blog", ["de-DE", "ja-JP"], {
    sources: [
      { id: "default", name: "Site" },
      { id: "app", name: "App" },
    ],
  });
  const smaller = named("blog", ["de-DE", "ja-JP"], { sources: [{ id: "default", name: "Site" }] });
  const inApp = word("app", at("blog", "de-DE", "app"), "cart", "Korb");
  const rest = [named("shop"), inApp, word("own", at("blog", "de-DE"), "price", "Preis")];
  const removal = change(blog, smaller);
  const edit = change(word("own", at("blog", "de-DE"), "price", "Preis"), word("own", at("blog", "de-DE"), "price", "Kosten"));
  const other = change(null, word("other", at("shop", "de-DE"), "cart", "Wagen"));
  const late = change(null, word("late", at("blog", "ja-JP", "app"), "cart", "x"));
  const asked = (changes: Change[]) => ({
    ...{ id: "r", by: EDITOR, at: "2026-12-01", note: "", status: "pending" as const, settledBy: null, settledAt: null, comment: "" },
    ...{ preview: "", changes },
  });
  const pinned = { sql: "INSERT INTO source_delivery (project, source, pin) VALUES ('blog', 'app', 1)" };
  const appSettings = (revision: number) =>
    saveModelSettings({ scope: at("blog", "de-DE", "app"), settings: { maxTokens: 512 }, revision });

  const DRAFTS = /some of these drafts changed or are gone/;
  const REMOVES = /^What this removes changed since it was reviewed/;
  type World = Awaited<ReturnType<typeof opened>>;
  it.each<[string, Change[], (w: World) => Promise<unknown>, RegExp, string]>([
    ["a picked draft was stored again", [edit], ({ db }) => db.batch([saveDraft({ ...edit, at: "2026-12-30" })]), DRAFTS, "DRAFTS_CHANGED"],
    [
      "a picked draft is gone",
      [edit],
      ({ db }) => db.batch([{ sql: "DELETE FROM drafts WHERE ref = 'term:own'" }]),
      DRAFTS,
      "DRAFTS_CHANGED",
    ],
    [
      "someone published something else",
      [edit],
      async ({ db, call, preview }) => {
        await db.batch([saveDraft(other)]);
        expect((await call("/api/publish", { ...(await preview("term:other")).publish })).status).toBe(200);
      },
      /^Someone else published since you opened this/,
      "PUBLISHED_SINCE",
    ],
    ["a draft was added to what it removes", [removal], ({ db }) => db.batch([saveDraft(late)]), REMOVES, "PREVIEW_OUTDATED"],
    [
      "a draft in what it removes was stored again",
      [removal, late],
      ({ db }) => db.batch([saveDraft({ ...late, at: "2026-12-30" })]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    [
      "a draft in what it removes got another text, with the same id and time",
      [removal, late],
      ({ db }) => db.batch([saveDraft({ ...late, after: word("late", at("blog", "ja-JP", "app"), "cart", "y") })]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    [
      "a draft in what it removes is gone",
      [removal, late],
      ({ db }) => db.batch([{ sql: "DELETE FROM drafts WHERE ref = 'term:late'" }]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    ["someone asked for a change inside it", [removal], ({ db }) => db.batch([saveRequest(asked([late]))]), REMOVES, "PREVIEW_OUTDATED"],
    [
      "someone asked for a change partly inside it",
      [removal],
      ({ db }) => db.batch([saveRequest(asked([late, other]))]),
      /^This would remove part of/,
      "REMOVAL_BLOCKED",
    ],
    [
      "a request inside it was withdrawn",
      [removal],
      ({ db }) => db.batch([saveRequest({ ...asked([late]), status: "withdrawn" })]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    [
      "a review flag was raised inside it",
      [removal],
      ({ db }) => db.batch([raiseReview({ ref: "term:app", reason: "changed", at: "2" })]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    ["a source inside it was pinned", [removal], ({ db }) => db.batch([pinned]), REMOVES, "PREVIEW_OUTDATED"],
    [
      "someone got rights inside it",
      [removal],
      ({ db }) =>
        db.batch([savePerson({ email: "ada@example.com", name: "Ada", grants: [{ project: "blog", source: "app", locale: "*" }] })]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    ["model settings were saved inside it", [removal], ({ db }) => db.batch([appSettings(1)]), REMOVES, "PREVIEW_OUTDATED"],
    ["model settings inside it were saved again", [removal], ({ db }) => db.batch([appSettings(2)]), REMOVES, "PREVIEW_OUTDATED"],
    [
      "a pin inside it moved",
      [removal],
      ({ db }) => db.batch([{ sql: "UPDATE source_delivery SET pin = 2" }]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    ["a review flag inside it was cleared", [removal], ({ db }) => db.batch([{ sql: "DELETE FROM reviews" }]), REMOVES, "PREVIEW_OUTDATED"],
    [
      "someone lost rights inside it",
      [removal],
      ({ db }) => db.batch([savePerson({ email: "ada@example.com", name: "Ada", grants: [] })]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
    [
      "a service account got rights inside it",
      [removal],
      ({ db }) =>
        db.batch([
          insertServiceAccount({
            id: "ci",
            name: "CI",
            disabled: false,
            grants: [{ project: "blog", source: "app", locale: "*", permissions: ["glossary:read"] }],
          }),
        ]),
      REMOVES,
      "PREVIEW_OUTDATED",
    ],
  ])("refuses when %s, and writes nothing", async (what, changes, meanwhile, error, code) => {
    const world = await opened([blog, ...rest], ...changes);
    const { db, call, snapshots, drafts, preview } = world;
    if (what.includes("withdrawn")) await db.batch([saveRequest(asked([late]))]);
    // What the change after the preview takes away or replaces has to be there first.
    if (what.includes("saved again")) await db.batch([appSettings(1)]);
    if (what.includes("moved")) await db.batch([pinned]);
    if (what.includes("cleared")) await db.batch([raiseReview({ ref: "term:app", reason: "changed", at: "2" })]);
    if (what.includes("lost rights")) {
      await db.batch([savePerson({ email: "ada@example.com", name: "Ada", grants: [{ project: "blog", source: "app", locale: "*" }] })]);
    }
    const picked = changes[0]?.ref ?? "";
    const { publish } = await preview(picked);
    expect(publish?.drafts).toEqual(await drafts(picked));
    await meanwhile(world);
    const before = await everything(db);
    const files = snapshots.entries.size;
    const answer = await call("/api/publish", { ...publish });
    expect([answer.status, answer.body.error, answer.body.code]).toEqual([409, expect.stringMatching(error), code]);
    expect(await everything(db)).toEqual(before);
    expect(snapshots.entries.size).toBe(files);
    // What the new preview shows can be published, unless the request is in its way or the draft is gone.
    const again = await preview(picked);
    const now = await call("/api/publish", { ...again.publish });
    expect(now.status).toBe(what.includes("partly") || what.includes("picked draft is gone") ? (again.publish ? 409 : 400) : 200);
  });

  it("refuses the fingerprint of other drafts, or of other versions", async () => {
    const { call, drafts, preview } = await opened([blog, ...rest], edit, other);
    const { publish } = await preview("term:own");
    const both = await call("/api/publish", { drafts: await drafts(), fingerprint: publish?.fingerprint });
    expect([both.status, both.body.error, both.body.code]).toEqual([
      409,
      expect.stringMatching(/^This isn't what the preview showed/),
      "PREVIEW_OUTDATED",
    ]);
  });

  it.each<[string, (right: string) => string, string]>([
    ["an earlier publish", (right) => right.replace(/^\d+/, "1"), "PUBLISHED_SINCE"],
    ["a later publish than there was", (right) => right.replace(/^\d+/, "3"), "PREVIEW_OUTDATED"],
    ["the same publish, but something else", () => `2.${"0".repeat(64)}`, "PREVIEW_OUTDATED"],
    ["no preview", () => "made up", "PREVIEW_OUTDATED"],
    ["an approval, which starts with a digit", () => `1b${"0".repeat(62)}`, "PREVIEW_OUTDATED"],
    ["a number that only starts like one", (right) => right.replace(/^\d+/, "1b"), "PREVIEW_OUTDATED"],
    ["nothing before the dot", (right) => right.replace(/^\d+/, ""), "PREVIEW_OUTDATED"],
    ["nothing", () => "", "PREVIEW_OUTDATED"],
    ["a negative number", (right) => right.replace(/^\d+/, "-1"), "PREVIEW_OUTDATED"],
    ["NaN", (right) => right.replace(/^\d+/, "NaN"), "PREVIEW_OUTDATED"],
    ["Infinity", (right) => right.replace(/^\d+/, "Infinity"), "PREVIEW_OUTDATED"],
    ["a number too big to be exact", (right) => right.replace(/^\d+/, "99999999999999999999"), "PREVIEW_OUTDATED"],
    ["the right number written with zeros in front", (right) => `00${right}`, "PREVIEW_OUTDATED"],
    ["the right one with a space after it", (right) => `${right} `, "PREVIEW_OUTDATED"],
    ["the right one in capitals", (right) => right.toUpperCase(), "PREVIEW_OUTDATED"],
    ["the right one with more after it", (right) => `${right}.x`, "PREVIEW_OUTDATED"],
  ])("refuses a fingerprint from %s, and says that someone published only for a lower number", async (_what, sent, code) => {
    const { db, snapshots, call, drafts, preview } = await opened([blog, ...rest], edit);
    await db.batch([{ sql: "INSERT INTO publishes (number) VALUES (1), (2)" }]);
    const { fingerprint = "" } = (await preview()).publish ?? {};
    expect(fingerprint).toMatch(/^2\.[0-9a-f]{64}$/);
    const before = await everything(db);
    const answer = await call("/api/publish", { drafts: await drafts(), fingerprint: sent(fingerprint) });
    const text = code === "PUBLISHED_SINCE" ? /^Someone else published since you opened this/ : /^This isn't what the preview showed/;
    expect([answer.status, answer.body.error, answer.body.code]).toEqual([409, expect.stringMatching(text), code]);
    expect(await everything(db)).toEqual(before);
    expect(snapshots.entries.size).toBe(0);
  });

  it("refuses a publish without a fingerprint, or with one that isn't text, and writes nothing", async () => {
    const { db, call, drafts } = await opened([blog, ...rest], edit);
    const before = await everything(db);
    for (const old of [{}, { confirm: "a".repeat(64) }]) {
      const answer = await call("/api/publish", { drafts: await drafts(), note: "", ...old });
      expect([answer.status, answer.body.error]).toEqual([400, "fingerprint must be the one of a preview of these drafts"]);
    }
    expect((await call("/api/publish", { drafts: await drafts(), fingerprint: 5 })).status).toBe(400);
    expect(await everything(db)).toEqual(before);
  });

  it.each([[null], [["2.x"]], [{}], [true], ["a".repeat(101)]])(
    "refuses the fingerprint %j with a 400, and writes nothing",
    async (fingerprint) => {
      const { db, snapshots, call, drafts } = await opened([blog, ...rest], edit);
      const before = await everything(db);
      const answer = await call("/api/publish", { drafts: await drafts(), fingerprint });
      expect([answer.status, answer.body.error]).toEqual([400, expect.stringMatching(/^fingerprint must be a string of at most 100/)]);
      expect(await everything(db)).toEqual(before);
      expect(snapshots.entries.size).toBe(0);
      // 100 characters are text the server compares, and not the same as the preview's.
      expect((await call("/api/publish", { drafts: await drafts(), fingerprint: "a".repeat(100) })).status).toBe(409);
    },
  );

  it("refuses the fingerprint of more drafts than are sent", async () => {
    const { db, call, drafts, preview } = await opened([blog, ...rest], edit, other);
    const { publish } = await preview();
    const before = await everything(db);
    const answer = await call("/api/publish", { drafts: await drafts("term:own"), fingerprint: publish?.fingerprint });
    expect([answer.status, answer.body.error]).toEqual([409, expect.stringMatching(/^This isn't what the preview showed/)]);
    expect(await everything(db)).toEqual(before);
  });

  it("says no to a person who may not publish the drafts, even with their exact fingerprint", async () => {
    const { db, drafts, preview } = await opened([blog, ...rest], edit, other);
    const { publish } = await preview("term:other");
    const before = await everything(db);
    // Roberta may publish the blog only, and this is in the shop.
    const snapshots = memorySnapshots();
    const asRoberta = signedIn(db, EDITOR, snapshots);
    const answer = await asRoberta("/api/publish", { drafts: await drafts("term:other"), fingerprint: publish?.fingerprint });
    expect(answer.status).toBe(403);
    expect(await everything(db)).toEqual(before);
    expect(snapshots.entries.size).toBe(0);
  });

  it("lets only one of two identical publishes sent at once through", async () => {
    const { db, drafts, preview } = await opened([blog, ...rest], edit);
    const { publish } = await preview();
    const body = { drafts: await drafts(), fingerprint: publish?.fingerprint };
    const answers = await Promise.all([1, 2].map(() => signedIn(db)("/api/publish", body)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    // The one that lost may have uploaded files nothing refers to, but it takes no publish number and cuts no release.
    expect(await db.all("SELECT number FROM publishes")).toHaveLength(1);
    expect(await db.all("SELECT number FROM releases WHERE project = 'blog' AND source = 'default'")).toHaveLength(1);
  });

  /** `raw`, running `meanwhile` before its read number `nth`. `reached` tells whether there was one. */
  function interrupted(raw: SqlDatabase, nth: number, meanwhile: () => Promise<unknown>) {
    let left = nth;
    const db: SqlDatabase = {
      ...raw,
      async all(sql, params) {
        if (left-- === 0) await meanwhile();
        return raw.all(sql, params);
      },
    };
    return { db, reached: () => left < 0 };
  }

  it.each([
    ["an edit", edit],
    ["a removal", removal],
  ])("never makes a valid fingerprint for %s when someone publishes between two reads of the preview", async (_what, picked) => {
    const outcomes: string[] = [];
    for (let read = 0; outcomes.length === read; read++) {
      const { db: raw, call, drafts } = await opened([blog, ...rest], picked, other);
      const theirs = async () => {
        const { publish } = (await call<DraftsPreview>("/api/preview", { drafts: await drafts("term:other") })).body;
        expect((await call("/api/publish", { ...publish })).status).toBe(200);
      };
      const mine = await drafts(picked.ref);
      const { db, reached } = interrupted(raw, read, theirs);
      const app = signedIn(db);
      const { status, body } = await app<DraftsPreview>("/api/preview", { drafts: mine });
      if (!reached()) break;
      expect(status).toBe(200);
      const answer = await call("/api/publish", { ...body.publish });
      outcomes.push(answer.status === 200 ? "valid" : (answer.body.code ?? "refused"));
    }
    // Valid only when the publish came before the preview read the number: while it signed the person in.
    expect(outcomes.join(" ")).toMatch(/^(valid )+(PUBLISHED_SINCE ?){6,}$/);
  });

  it("keeps a failed write's own error when someone else published meanwhile", async () => {
    const { db: raw, call, preview } = await opened([blog, ...rest], edit, other);
    const { publish } = await preview("term:own");
    const theirs = (await preview("term:other")).publish;
    let armed = true;
    const db: SqlDatabase = {
      all: (sql, params) => raw.all(sql, params),
      async batch(statements) {
        if (armed && statements.some((st) => st.sql.includes("INSERT INTO publishes"))) {
          armed = false;
          expect((await call("/api/publish", { ...theirs })).status).toBe(200);
          throw new Error("disk I/O error");
        }
        return raw.batch(statements);
      },
    };
    const answer = await signedIn(db)("/api/publish", { ...publish });
    expect([answer.status, answer.body.code]).toEqual([500, undefined]);
    const [own] = await raw.all("SELECT entity FROM entities WHERE ref = 'term:own'");
    expect(String(own?.entity).includes("Kosten")).toBe(false);
  });

  it("says that someone else published, too, when that lands between two reads of the publish or right before its write", async () => {
    const outcomes: string[] = [];
    for (let read = 0; outcomes.length === read; read++) {
      const { db: raw, call, preview } = await opened([blog, ...rest], edit, other);
      const { publish } = await preview("term:own");
      const theirs = async () => {
        const other = (await preview("term:other")).publish;
        expect((await call("/api/publish", { ...other })).status).toBe(200);
      };
      const { db, reached } = interrupted(raw, read, theirs);
      const answer = await signedIn(db)("/api/publish", { ...publish });
      if (!reached()) break;
      outcomes.push(answer.status === 200 ? "published" : (answer.body.code ?? "refused"));
      const [own] = await raw.all("SELECT entity FROM entities WHERE ref = 'term:own'");
      expect(String(own?.entity).includes("Kosten")).toBe(answer.status === 200);
    }
    // The last ones are the reads for the answer, after the write.
    expect(outcomes.join(" ")).toMatch(/^(PUBLISHED_SINCE ){8,}(published ?)+$/);
  });
});

type Call = ReturnType<typeof signedIn>;

/** What the preview says about `refs` (all drafts when none), after checking it against the app's own calculation of the same ticks. */
async function likeTheApp(call: Call, ...refs: string[]): Promise<DraftsPreview> {
  const { body: state } = await call("/api/everything");
  const ticked = state.drafts.filter((d) => refs.length === 0 || refs.includes(d.ref));
  const plan = publishPlan(state, new Set(ticked.map((d) => d.ref)));
  const { status, body } = await call<DraftsPreview>("/api/preview", { drafts: ticked.map(({ ref, version }) => ({ ref, version })) });
  expect(status, body.error).toBe(200);
  expect(body.publish?.removes ?? null).toEqual(plain(removalOf(state, plan.direct, plan.impact)));
  expect(body.request?.removes ?? null).toEqual(plain(removalOf(state, plan.needsApproval, plan.requestImpact)));
  return body;
}

describe("what a preview says about removals, next to the app's own words", () => {
  const shop = named("shop", ["de-DE", "ja-JP"], {
    sources: [
      { id: "site", name: "Site" },
      { id: "app", name: "App" },
    ],
  });
  const gone = change(shop, null);

  it("names the first 8 of more removed entries in the order the app lists them, whatever was edited since", async () => {
    const entries: Entity[] = [
      ...["a", "b", "c"].map((id) => ruled(`rule-${id}`, at("shop", "global", id === "c" ? "app" : "all"), `Be ${id}.`)),
      ...[0, 1, 2, 3].map((i) => word(`word-${i}`, at("shop", i % 2 ? "ja-JP" : "de-DE", i === 3 ? "app" : "all"), `cart ${i}`, `x${i}`)),
      { kind: "dnt", value: dnt("keep", at("shop", "de-DE"), "Acme") },
      { kind: "dnt", value: dnt("keep-too", at("shop", "ja-JP"), "Acme Pay") },
      { kind: "readme", value: { scope: at("shop", "global"), body: "Hi" } },
      { kind: "marker", value: marker("mark", at("shop", "de-DE"), "rules", "tone", "off") },
      ruled("another", at("shop", "de-DE", "site"), "Be kind."),
    ];
    const { db, call, preview } = await opened([shop, named("blog"), ...entries], gone);
    // An edit keeps an entry's place, deleting and adding it again moves it last.
    await db.batch([saveDraft(change(entries[3] ?? null, word("word-0", at("shop", "de-DE"), "cart 0", "edited")))]);
    await db.batch([saveDraft(change(null, word("late", at("shop", "de-DE"), "late", "x")))]);
    const { publish } = await preview("term:word-0");
    expect((await call("/api/publish", { ...publish })).status).toBe(200);
    const body = await likeTheApp(call, "project:shop");
    const [deletes] = body.publish?.removes?.lines ?? [];
    expect(deletes).toMatchObject({ text: "Deletes 12 published entries", more: 4 });
    expect(deletes?.items).toHaveLength(8);
    // The preview doesn't miss a draft that sat in the removed part: it was discarded, not listed twice.
    expect(body.publish?.removes?.lines.map((l) => l.text)).toContain("Discards 1 draft");
  });
});

describe("what a preview says about the things around a removal", () => {
  const shop = (locales: string[], sources = ["default", "app"]) =>
    named("shop", locales, { sources: sources.map((id) => ({ id, name: id === "app" ? "App" : "Site" })) });
  const texts = (r: RemovalPreview | null | undefined) => r?.lines.map((l) => l.text) ?? [];
  const waiting = { note: "", status: "pending" as const, settledBy: null, settledAt: null, comment: "", preview: "" };
  const pin = (source: string, number: number) => ({
    sql: "INSERT INTO source_delivery (project, source, pin) VALUES ('shop', ?, ?)",
    params: [source, number],
  });
  const asks = (id: string, by: string, ...changes: Change[]) => saveRequest({ ...waiting, id, by, at: "2026-12-01", changes });

  it("says which pins go and which keep serving a removed language, and the publish does what it said", async () => {
    const [before, after] = [shop(["de-DE", "ja-JP"]), shop(["de-DE"], ["default"])];
    const { db, call } = await opened([before, ruled("tone", at("shop", "ja-JP"), "Be warm.")], change(before, after));
    await db.batch([pin("app", 3), pin("default", 2)]);
    const preview = await likeTheApp(call);
    expect(texts(preview.publish?.removes)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/'s pin on release 3 goes with it$/),
        expect.stringMatching(/stays pinned to release 2, which keeps serving ja-JP until someone moves the pin$/),
      ]),
    );
    expect((await call("/api/publish", { ...preview.publish })).status).toBe(200);
    expect((await db.all("SELECT source, pin FROM source_delivery")).map((r) => ({ ...r }))).toEqual([{ source: "default", pin: 2 }]);
  });

  it("lists every project of a publish once, in the order the publish makes its releases", async () => {
    // 7 and 2024 are whole numbers, which an object lists before the others.
    const [blog, shopBefore] = [named("blog", ["de-DE", "ja-JP"]), shop(["de-DE"], ["default"])];
    const { db, call, drafts } = await opened(
      [blog, shopBefore, word("old", at("blog", "ja-JP"), "cart", "x")],
      change(blog, named("blog", ["de-DE"])),
      change(shopBefore, null),
      change(null, named("7")),
      change(null, named("2024")),
    );
    const body = await likeTheApp(call);
    expect(body.sources.map((s) => s.project)).toEqual(["7", "2024", "blog", "shop"]);
    expect(body.publish?.removes?.title).toBe("Remove ja-JP from Blog, delete the project Shop");
    expect((await call("/api/publish", { ...body.publish })).status).toBe(200);
    expect((await db.all("SELECT project, number FROM releases ORDER BY rowid")).map((r) => ({ ...r }))).toEqual(
      body.sources.flatMap((s) => (s.release ? [{ project: s.project, number: s.release.number }] : [])),
    );
    expect(await drafts()).toEqual([]);
  });

  it("counts releases on from the ones before a language was removed and added again", async () => {
    const [both, one] = [named("blog", ["de-DE", "ja-JP"]), named("blog", ["de-DE"])];
    const { db, call } = await opened([both, word("w", at("blog", "ja-JP"), "cart", "x")], change(both, one));
    await db.batch(
      [1, 2, 3].map((number) => ({
        sql: "INSERT INTO releases (project, source, number, locales, dropped, note, by, at, snapshot) VALUES ('blog', 'default', ?, '[]', '[]', '', '', '', 'x')",
        params: [number],
      })),
    );
    for (const expected of [4, 5]) {
      const body = await likeTheApp(call);
      expect(body.sources).toMatchObject([{ release: { number: expected } }]);
      expect((await call("/api/publish", { ...body.publish })).status).toBe(200);
      // The language comes back: nothing it had is left, and the project's numbers go on.
      if (expected === 4) await db.batch([saveDraft(change(one, both))]);
    }
    expect((await db.all("SELECT number FROM releases ORDER BY number")).map((r) => r.number)).toEqual([1, 2, 3, 4, 5]);
  });

  describe("an approval card for a request that removes a source", () => {
    const [before, after] = [shop(["de-DE"]), shop(["de-DE"], ["default"])];
    const inApp = word("in-app", at("shop", "de-DE", "app"), "cart", "Korb");
    const closing = asks("closing", "service-account:ci", change(null, inApp));
    const blocking = asks(
      "blocking",
      EDITOR,
      change(null, word("out", at("shop", "de-DE", "app"), "pay", "Zahlen")),
      change(null, word("b", at("blog", "de-DE"), "pay", "x")),
    );

    async function card(...others: ReturnType<typeof asks>[]) {
      const asked = change(before, after);
      const world = await opened([before, named("blog")]);
      await world.db.batch([
        insertServiceAccount({ id: "ci", name: "CI", disabled: false, grants: [] }),
        asks("removing", EDITOR, asked),
        ...others,
      ]);
      const ask = async () => (await world.call<RequestPreview>("/api/preview", { request: "removing" })).body;
      return { ...world, ask };
    }

    it("names a blocking request, and a closed one that a service account made, and refuses to approve while blocked", async () => {
      const { db, call, ask } = await card(closing, blocking);
      const body = await ask();
      expect(body.removes?.blockedBy).toEqual([expect.stringMatching(/^Roberta's request from 2026-12-01$/)]);
      expect(texts(body.removes)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Blocked by 1 pending request/),
          "Closes 1 pending request entirely inside it, saying why",
        ]),
      );
      const closes = body.removes?.lines.find((l) => l.text.startsWith("Closes"));
      expect(closes?.items).toEqual(["CI (service account)'s request from 2026-12-01"]);
      const stored = await everything(db);
      const answer = await call("/api/requests/removing/approve", { confirm: body.confirm });
      expect(answer.status).toBe(409);
      expect(answer.body.error).toMatch(/also change/);
      expect(await everything(db)).toEqual(stored);
    });

    it("moves when someone's draft lands inside what it removes, and approves only what the new preview showed", async () => {
      const { db, call, ask } = await card(closing);
      const first = await ask();
      expect(texts(first.removes)).not.toContain("Discards 1 draft");
      await db.batch([saveDraft(change(null, word("late", at("shop", "de-DE", "default"), "late", "x")))]);
      await db.batch([saveDraft(change(null, word("later", at("shop", "de-DE", "app"), "later", "x")))]);
      const second = await ask();
      expect(second.confirm).not.toBe(first.confirm);
      expect(texts(second.removes)).toContain("Discards 1 draft");
      const stored = await everything(db);
      expect((await call("/api/requests/removing/approve", { confirm: first.confirm })).status).toBe(409);
      expect(await everything(db)).toEqual(stored);
      expect((await call("/api/requests/removing/approve", { confirm: second.confirm })).status).toBe(200);
      expect((await loadDrafts(db)).map((d) => d.ref)).toEqual(["term:late"]);
      expect((await db.all("SELECT id, status FROM requests ORDER BY id")).map((r) => ({ ...r }))).toEqual([
        { id: "closing", status: "closed" },
        { id: "removing", status: "approved" },
      ]);
    });
  });

  describe("what stays stored when the last project using a language drops it", () => {
    const projectsIn = (locales: string[], extra: Partial<Project> = {}): [Entity, Entity] => [
      named("blog", locales, extra),
      named(
        "shop",
        ["de-DE", "ja-JP"].filter((l) => l !== "de-DE" || locales.includes("de-DE")),
      ),
    ];
    const shared = [
      word("s1", at("shared", "de-DE"), "cart", "Korb"),
      ruled("s2", at("shared", "de-DE"), "Be warm."),
      word("s3", at("shared", "ja-JP"), "cart", "x"),
    ];
    const settings = (locale: string) => saveModelSettings({ scope: at("shared", locale), settings: { maxTokens: 512 }, revision: 1 });

    async function dropping(sourceLocale: string, ...more: Change[]) {
      const [blog, shop] = projectsIn(["de-DE", "ja-JP"], { sourceLocale });
      const [blogAfter, shopAfter] = projectsIn(["ja-JP"], { sourceLocale });
      const world = await opened([blog, shop, ...shared], change(blog, blogAfter), change(shop, shopAfter), ...more);
      await world.db.batch([settings("de-DE"), settings("ja-JP")]);
      return { ...world, body: await likeTheApp(world.call) };
    }

    it("counts shared entries and says the language's model settings still apply when content is written in it", async () => {
      const { body } = await dropping("de-DE");
      expect(texts(body.publish?.removes)).toEqual(
        expect.arrayContaining([
          "2 shared entries for de-DE stay stored, but the editor hides them while no project uses that locale",
          expect.stringMatching(/^Model settings for Shared · de-DE stay stored and still apply to translations into de-DE, because/),
        ]),
      );
    });

    it("says the settings apply nowhere when no content is, and counts a shared entry the same publish adds", async () => {
      const { body } = await dropping("en", change(null, word("s4", at("shared", "de-DE"), "pay", "Zahlen")));
      expect(texts(body.publish?.removes)).toEqual(
        expect.arrayContaining([
          "3 shared entries for de-DE stay stored, but the editor hides them while no project uses that locale",
          "Model settings for Shared · de-DE stay stored, but apply nowhere while no project uses that locale",
        ]),
      );
    });

    it("says nothing about them while another project still uses the language", async () => {
      const [blog, shop] = projectsIn(["de-DE", "ja-JP"]);
      const { call } = await opened([blog, shop, ...shared], change(blog, named("blog", ["ja-JP"])));
      const body = await likeTheApp(call);
      expect(texts(body.publish?.removes).filter((t) => /stay stored|stays stored/.test(t))).toEqual([]);
    });
  });

  it("shows a renamed source without a release, and one whose id changes as a deleted one and a new one", async () => {
    const withSource = (source: { id: string; name: string }) =>
      named("shop", ["de-DE"], { sources: [{ id: "default", name: "Default" }, source] });
    const [before, renamed, moved] = [
      withSource({ id: "site", name: "Site" }),
      withSource({ id: "site", name: "Website" }),
      withSource({ id: "web", name: "Site" }),
    ];
    const entries = [before, ruled("tone", at("shop", "de-DE", "site"), "Be warm.")];
    for (const [what, after] of [
      ["renamed", renamed],
      ["moved", moved],
    ] as const) {
      const { call } = await opened(entries, change(before, after));
      const body = await likeTheApp(call);
      const { body: state } = await call("/api/everything");
      expect(plain(rowsOf(body, state.workspace.projects)), what).toEqual(
        summaryOf(state, state.drafts, deletionImpact(state, state.drafts)),
      );
      expect(
        body.sources.map((s) => [s.source, s.deleted, s.settings, s.release?.number]),
        what,
      ).toEqual(
        what === "renamed"
          ? [
              ["default", false, false, undefined],
              ["site", false, true, undefined],
            ]
          : [
              ["default", false, false, undefined],
              ["web", false, false, 1],
              ["site", true, false, undefined],
            ],
      );
      expect(
        texts(body.publish?.removes).some((t) => t.startsWith("Deletes 1")),
        what,
      ).toBe(what === "moved");
      expect((await call("/api/publish", { ...body.publish })).status, what).toBe(200);
    }
  });

  it("explains a project change with its own draft left out, and a draft in what it removes put in", async () => {
    const asProject = (e: Entity): Project => {
      if (e.kind !== "project") throw new Error("not a project");
      return e.value;
    };
    const both = shop(["de-DE", "ja-JP"], ["default"]);
    const { call } = await opened(
      [both],
      change(both, shop(["ja-JP"], ["default"])),
      change(null, word("ja", at("shop", "ja-JP"), "cart", "x")),
    );
    const { body: state } = await call("/api/everything");
    const next = asProject(shop(["de-DE"], ["default"]));
    const proposal = proposedRemoval(state, "shop", next);
    const answer = await call<{ removes: RemovalPreview | null }>("/api/preview", { project: { id: "shop", after: next } });
    expect([answer.status, answer.body.error]).toEqual([200, undefined]);
    expect(answer.body.removes).toEqual(plain(proposal && removalOf(state, [proposal.change], proposal.impact)));
    expect(answer.body.removes?.title).toBe("Remove ja-JP from Shop");
    // The draft that removes German is the project's own, which saving replaces, so only the Japanese word is discarded.
    expect(answer.body.removes?.lines.find((l) => l.text === "Discards 1 draft")?.items).toEqual(["cart · inger"]);
    for (const [id, after] of [
      ["shop", asProject(both)],
      ["nobody", null],
      ["shop", { ...asProject(both), name: "Renamed" }],
    ] as const) {
      expect((await call("/api/preview", { project: { id, after } })).body, id).toEqual({ removes: null });
    }
  });

  it("names who can publish a removal, and what the person asking lacks when nothing can be published", async () => {
    const both = shop(["de-DE", "ja-JP"], ["default"]);
    const world = await opened(
      [both, ruled("tone", at("shop", "ja-JP"), "Be warm."), named("blog")],
      change(both, null),
      change(null, word("b", at("blog", "de-DE"), "x", "y")),
    );
    await world.db.batch([
      savePerson({ email: "ada@example.com", name: "Ada", grants: [{ project: "shop", source: "*", locale: "*" }] }),
      // Not enough for the entry the removal deletes.
      savePerson({ email: "bob@example.com", name: "Bob", grants: [{ project: "shop", source: "*", locale: "de-DE" }] }),
    ]);
    const stored = await everything(world.db);
    const asBob = signedIn(world.db, "bob@example.com");
    const body = await likeTheApp(asBob, "project:shop");
    expect(body.publish).toBeNull();
    expect(body.request).toMatchObject({
      drafts: [{ ref: "project:shop" }],
      needs: ["Shop · all locales", "Shop · ja-JP"],
      removes: { who: ["Ada", "Inger (admin)"], needs: ["Shop · ja-JP"] },
    });
    // What would be asked for is still described: its sources and what it deletes.
    expect(body.sources.map((s) => [s.project, s.deleted])).toEqual([["shop", true]]);
    expect(await everything(world.db)).toEqual(stored);
    expect((await asBob("/api/publish", { drafts: await world.drafts("project:shop"), fingerprint: "0.x" })).status).toBe(403);
  });

  it("keeps a request's confirmation when an unrelated project publishes, and publishes a draft listed twice", async () => {
    const mine = change(null, word("mine", at("blog", "de-DE"), "cart", "Korb"));
    const other = change(null, word("other", at("shop", "de-DE"), "cart", "Wagen"));
    const { db, call, drafts } = await opened([named("blog"), named("shop")], mine, other);
    await signedIn(db, EDITOR)("/api/requests", { drafts: await drafts("term:mine") });
    const [request] = (await call("/api/everything")).body.requests;
    const [one] = await drafts("term:other");
    const twice = await call<DraftsPreview>("/api/preview", { drafts: [one, one] });
    expect(twice.status).toBe(200);
    expect(await call("/api/publish", { drafts: [one, one], fingerprint: twice.body.publish?.fingerprint })).toMatchObject({ status: 200 });
    const ask = (await call<RequestPreview>("/api/preview", { request: request?.id })).body;
    expect(ask).toMatchObject({ moved: false, confirm: request?.preview });
    expect((await call(`/api/requests/${request?.id}/approve`, { confirm: ask.confirm })).status).toBe(200);
    expect(await drafts()).toEqual([]);
  });

  it("names the models in the settings a removal deletes, as the app does", async () => {
    const [before, after] = [shop(["de-DE", "ja-JP"], ["default"]), shop(["ja-JP"], ["default"])];
    const { db } = await opened([before], change(before, after));
    await db.batch([
      saveModelSettings({
        scope: at("shop", "de-DE"),
        settings: { chain: ["deepseek", "gpt"], allowed: ["deepseek", "gpt"], maxTokens: 512 },
        revision: 1,
      }),
      saveModelSettings({ scope: at("shop", "ja-JP"), settings: {}, revision: 1 }),
    ]);
    const models = {
      available: [
        { id: "deepseek", label: "DeepSeek" },
        { id: "gpt", label: "GPT" },
      ],
      limits: { maxTokens: 8192 },
    };
    const body = await likeTheApp(signedIn(db, ADMIN, memorySnapshots(), models));
    expect(body.publish?.removes?.lines.find((l) => l.text.startsWith("Deletes the model"))).toMatchObject({
      text: "Deletes the model settings of 1 layer",
      items: ["Shop · de-DE · Chain: DeepSeek, then GPT · Allowed: DeepSeek, GPT · Max output tokens 512"],
    });
  });

  it("closes a request that only two removals together cover, and is blocked by it when only one is picked", async () => {
    const [blog, shopBefore] = [named("blog", ["de-DE", "ja-JP"]), shop(["de-DE", "ja-JP"], ["default"])];
    const german = [change(null, word("b", at("blog", "de-DE"), "pay", "x")), change(null, word("s", at("shop", "de-DE"), "pay", "y"))];
    const { db, call, drafts, snapshots } = await opened(
      [blog, shopBefore],
      change(blog, named("blog", ["ja-JP"])),
      change(shopBefore, shop(["ja-JP"], ["default"])),
    );
    await db.batch([asks("both", EDITOR, ...german)]);
    const alone = await likeTheApp(call, "project:blog");
    expect(alone.publish?.removes?.blockedBy).toEqual(["Roberta's request from 2026-12-01"]);
    const [stored, files] = [await everything(db), snapshots.entries.size];
    const blocked = await call("/api/publish", { drafts: await drafts("project:blog"), fingerprint: alone.publish?.fingerprint });
    expect([blocked.status, blocked.body.error]).toEqual([409, expect.stringMatching(/also change/)]);
    expect(await everything(db)).toEqual(stored);
    expect(snapshots.entries.size).toBe(files);

    const together = await likeTheApp(call);
    expect(together.publish?.removes).toMatchObject({ blockedBy: [], needs: [] });
    expect(texts(together.publish?.removes)).toContain("Closes 1 pending request entirely inside it, saying why");
    // Listing the drafts the other way round says the same, and the publish accepts either order.
    const [one, two] = await drafts();
    const reversed = await call<DraftsPreview>("/api/preview", { drafts: [two, one] });
    expect(reversed.body.publish?.fingerprint).toBe(together.publish?.fingerprint);
    expect((await call("/api/publish", { drafts: [two, one], fingerprint: together.publish?.fingerprint })).status).toBe(200);
    expect((await db.all("SELECT id, status FROM requests")).map((r) => ({ ...r }))).toEqual([{ id: "both", status: "closed" }]);
  });

  it("refuses a draft listed twice when one of them isn't the version that was shown", async () => {
    const { call, drafts } = await opened([named("blog")], change(null, word("w", at("blog", "de-DE"), "cart", "Korb")));
    const [draft] = await drafts();
    for (const path of ["/api/preview", "/api/publish"]) {
      const answer = await call(path, { drafts: [draft, { ...draft, version: "old" }], fingerprint: "0.x" });
      expect([path, answer.status]).toEqual([path, 409]);
    }
  });
});

describe("what a request's words say, next to the app's own", () => {
  const ASKING = {
    by: EDITOR,
    at: "2026-12-01",
    note: "",
    status: "pending" as const,
    settledBy: null,
    settledAt: null,
    comment: "",
    preview: "",
  };
  const MOBILE_DE = at("blog", "de-DE", "mobile");
  const blog = () =>
    named("blog", ["de-DE", "ja-JP"], {
      sources: [
        { id: "default", name: "Default" },
        { id: "mobile", name: "Mobile" },
      ],
    });
  const newRule = (id: string, scope: Scope, name = id): Change =>
    change(null, { kind: "rule", value: rule(id, id, scope, "x", { category: name }) });
  const aRule = (ruleId: string, scope: Scope, category: string, id = `${ruleId}@${scopeKey(scope)}`): Entity => ({
    kind: "rule",
    value: rule(id, ruleId, scope, "x", { category }),
  });

  /** Saves `changes` as a request, opens it, and returns its words once they equal what the app works out from every draft. */
  async function wordsOf(entities: Entity[], drafts: Change[], changes: Change[]) {
    const { db, call } = await opened(entities, ...drafts);
    await db.batch([saveRequest({ ...ASKING, id: "r", changes })]);
    const { workspace, drafts: kept } = (await call("/api/everything")).body;
    const drafted = applyChanges(workspace, kept);
    const answer = (await call<OpenedRequest>("/api/requests/r")).body;
    const words = answer.changes.map(({ kind, title }) => ({ kind, title }));
    expect(words).toEqual(changes.map((c) => describeChange(c, drafted)).map(({ kind, title }) => ({ kind, title })));
    return words;
  }

  it("say New override exactly when a layer below has the entry, however it got there and whatever the Ignore capitalisation", async () => {
    const below = [at("blog", "global", "mobile"), at("blog", "de-DE"), at("blog", "global"), at("shared", "de-DE"), GLOBAL];
    const apart = [at("blog", "de-DE", "default"), at("blog", "ja-JP"), at("shared", "ja-JP"), at("elsewhere", "de-DE"), MOBILE_DE];
    const flags = [{}, { ignoreCase: false }, { ignoreCase: true }];
    // İ is two characters in lower case, and lower-cases to something that is not a plain i.
    const texts = [
      ["Acme", "Acme"],
      ["Acme", "acme"],
      ["acme", "ACME"],
      ["İstanbul", "i\u0307stanbul"],
      ["İstanbul", "istanbul"],
      ["i\u0307stanbul", "İSTANBUL"],
    ] as const;
    const pairs = texts.flatMap(([up, low]) => flags.flatMap((upFlags) => flags.map((lowFlags) => ({ up, low, upFlags, lowFlags }))));
    const makes = pairs.map((p, n) => {
      const folds = p.upFlags.ignoreCase === true || p.lowFlags.ignoreCase === true;
      const same = folds ? p.up.toLowerCase() === p.low.toLowerCase() : p.up === p.low;
      return { ...p, n, same };
    });
    const states = [
      "published",
      "drafted",
      "deleted by a draft",
      "edited by a draft",
      "moved away by a draft",
      "moved in by a draft",
    ] as const;
    let overrides = 0;
    for (const layer of [...below, ...apart]) {
      // A term needs a language; rules don't.
      const withTerms = layer.locale !== "global";
      const entries = (scope: Scope): Entity[] => [
        aRule("tone", scope, "tone", "below"),
        ...(scope.locale === "global"
          ? []
          : makes.map((m): Entity => ({ kind: "term", value: term(`t${m.n}`, scope, `${m.n}:${m.low}`, "x", m.lowFlags) }))),
      ];
      const edited = (e: Entity): Entity =>
        e.kind === "term"
          ? { kind: "term", value: { ...e.value, translation: "z" } }
          : e.kind === "rule"
            ? { kind: "rule", value: { ...e.value, instruction: "z" } }
            : e;
      const away = withTerms ? at("blog", "ja-JP", "mobile") : at("blog", "global", "default");
      const other = withTerms ? at("blog", "de-DE", "default") : at("blog", "global", "default");
      for (const state of states) {
        const own = entries(layer);
        const [published, drafts] = ((): [Entity[], Change[]] => {
          if (state === "published") return [own, []];
          if (state === "drafted") return [[], own.map((e) => change(null, e))];
          if (state === "deleted by a draft") return [own, own.map((e) => change(e, null))];
          if (state === "edited by a draft") return [own, own.map((e) => change(e, edited(e)))];
          if (state === "moved away by a draft") return [own, own.map((e, i) => change(e, entries(away)[i] ?? null))];
          return [entries(other), entries(other).map((e, i) => change(e, own[i] ?? null))];
        })();
        const asked = [
          newRule("tone", MOBILE_DE),
          ...makes.map((m) => change(null, { kind: "term", value: term(`u${m.n}`, MOBILE_DE, `${m.n}:${m.up}`, "y", m.upFlags) })),
        ];
        const words = await wordsOf([blog(), ...published], drafts, asked);
        const reached = below.includes(layer) && !["deleted by a draft", "moved away by a draft"].includes(state);
        const expected = [
          reached ? "New override" : "New rule",
          ...makes.map((m) => (reached && withTerms && m.same ? "New override" : "New term")),
        ];
        expect(
          words.map((w) => w.kind),
          `${scopeKey(layer)}, ${state}`,
        ).toEqual(expected);
        overrides += expected.filter((kind) => kind === "New override").length;
      }
    }
    expect(overrides).toBeGreaterThan(200);
  });

  it("name the rule a marker turns on or off by the nearest layer's name for it, as drafts leave it", async () => {
    const mark = (key: string, list: "rules" | "dnt" | "terms" = "rules", scope = MOBILE_DE) =>
      ({ kind: "marker", value: marker(`m-${key}`, scope, list, key, "on") }) as Entity;
    const [far, near, source] = [GLOBAL, at("blog", "global"), at("blog", "global", "mobile")];
    const published = [
      blog(),
      aRule("rA", far, "Global A"),
      aRule("rA", near, "Blog A"),
      aRule("rB", far, "Global B"),
      aRule("rC", far, "Global C"),
      aRule("rC", at("blog", "de-DE"), "Blog C"),
      aRule("rD", at("blog", "de-DE"), "Blog D"),
      aRule("rE", far, "Global E"),
      aRule("rE", at("blog", "de-DE"), "Blog E", "e"),
      aRule("rF", at("blog", "de-DE", "default"), "Elsewhere F"),
      aRule("rH", near, "Blog H"),
      aRule("rH", source, "Source H"),
      aRule("rI", far, "Global I"),
      aRule("rI", at("blog", "de-DE", "default"), "Blog I", "i"),
      aRule("rJ", near, "Blog J"),
      aRule("rO", near, "Blog O"),
      aRule("rO", MOBILE_DE, "Own O"),
      aRule("rK", at("gone", "global"), "Gone K"),
    ];
    const drafts = [
      change(null, aRule("rB", at("blog", "de-DE"), "Draft B")),
      change(aRule("rC", at("blog", "de-DE"), "Blog C"), null),
      change(aRule("rD", at("blog", "de-DE"), "Blog D"), aRule("rD", at("blog", "de-DE"), "Renamed D")),
      change(aRule("rE", at("blog", "de-DE"), "Blog E", "e"), aRule("rE", at("blog", "de-DE", "default"), "Blog E", "e")),
      change(aRule("rI", at("blog", "de-DE", "default"), "Blog I", "i"), aRule("rI", at("blog", "de-DE"), "Blog I", "i")),
    ];
    const asked = [
      ...["rA", "rB", "rC", "rD", "rE", "rF", "rG", "rH", "rI", "rO"].map((key) => change(null, mark(key))),
      change(null, mark("rK", "rules", at("gone", "de-DE", "mobile"))),
      change(mark("rJ"), null),
      change(mark("Acme", "terms"), mark("Acme", "terms")),
      change(null, mark("rA", "dnt")),
    ];
    const words = await wordsOf(published, drafts, asked);
    expect(words.map((w) => `${w.kind}: ${w.title}`)).toEqual([
      "Turned on: Rule: Blog A",
      "Turned on: Rule: Draft B",
      "Turned on: Rule: Global C",
      "Turned on: Rule: Renamed D",
      "Turned on: Rule: Global E",
      "Turned on: Rule: rF",
      "Turned on: Rule: rG",
      "Turned on: Rule: Source H",
      "Turned on: Rule: Blog I",
      "Turned on: Rule: Own O",
      "Turned on: Rule: Gone K",
      "Reset: Rule: Blog J",
      "Turned on: Preferred translation: Acme",
      "Turned on: Do not translate: rA",
    ]);
  });

  it("keeps a long title whole, and still opens with nothing below, nothing asked, or the project gone", async () => {
    const long = `İ${"x".repeat(299)}`;
    const [title] = (await wordsOf([blog()], [], [change(null, { kind: "term", value: term("t", at("blog", "de-DE"), long, "y") })])).map(
      (w) => w.title,
    );
    expect(title).toBe(long);
    expect(await wordsOf([], [], [])).toEqual([]);
    expect((await wordsOf([], [], [newRule("tone", at("blog", "de-DE"))])).map((w) => w.kind)).toEqual(["New rule"]);
    const gone = [newRule("tone", at("gone", "de-DE")), change({ kind: "project", value: project("gone", ["de-DE"]) }, null)];
    expect((await wordsOf([aRule("tone", GLOBAL, "tone")], [], gone)).map((w) => w.kind)).toEqual(["New override", "Removed project"]);
  });
});
