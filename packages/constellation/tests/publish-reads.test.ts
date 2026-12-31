import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type ApprovalRequest,
  type Change,
  type DeletionImpact,
  type Entity,
  type GlossaryBundle,
  type Person,
  type Project,
  type Scope,
  accountCan,
  entityRef,
  entityScope,
  rebaseOnto,
  recordChange,
  scopeKey,
  toEntities,
  touchesRemoved,
} from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import {
  type SqlDatabase,
  type SqlRow,
  type SqlStatement,
  createConstellation,
  memorySnapshots,
  migrate,
  parseEntity,
} from "../src/server/index.js";
import type { DraftsPreview } from "../src/server/preview.js";
import {
  insertCredential,
  insertPublish,
  insertServiceAccount,
  loadDrafts,
  loadPerson,
  loadReleases,
  loadRequest,
  loadRetiredSources,
  loadReviews,
  loadWorkspace,
  publishEntities,
  raiseReview,
  retireSource,
  saveDraft,
  saveModelSettings,
  savePerson,
  workspaceOf,
} from "../src/server/store.js";
import { loadChanged, reachedProjects } from "../src/server/project-parts.js";
import { sha256 } from "../src/sha256.js";
import {
  at,
  change,
  dnt,
  inflection,
  marker,
  project,
  randomFrom,
  rule,
  term,
  fingerprintOf,
  previewing,
  readingEverything,
} from "./fixtures.js";
import { Refused, namesOf, wholeDigest, wholePublish, wholeRecord } from "./whole-publish.js";

/** How many entries of a project are read at once. Few, so that small projects are read in parts too. */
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
const KEY = `cst_${"k".repeat(43)}`;
const LOCALES = ["de-DE", "ja-JP", "fr-FR"];
/** Ids whose layers sort in another order than the ids do, and ones an object lists before all others. */
const PROJECTS = ["blog", "a", "a-b", "a_b", "2024", "7", "20", "A"];
/** `SEEDS=2000 vitest run tests/publish-reads.test.ts` looks further than CI does. */
const SEEDS = Number(process.env.SEEDS ?? 200);

type Random = ReturnType<typeof randomFrom>;

/** Makes entries and changes as people make them, and as older versions, approvals and the API can leave them. */
function maker(random: Random) {
  let made = 0;
  const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
  const some = <T>(items: readonly T[]): T[] => items.filter(() => random(3) > 0);
  const anyLayer = (within?: string): Scope => {
    if (within === "shared" || (!within && random(4) === 0)) return at("shared", pick(["global", ...LOCALES]));
    return at(within ?? pick(PROJECTS), pick(["global", ...LOCALES]), pick(["all", "all", "default", "mobile"]));
  };
  const newProject = (id: string): Entity => {
    const locales = LOCALES.filter(() => random(4) > 0);
    const own = some(locales);
    const mobile = {
      id: "mobile",
      name: "Mobile",
      ...(random(2) === 0 && own.length > 0 ? { locales: own } : {}),
      ...(random(3) === 0 ? { sourceLocale: "fr-FR" } : {}),
    };
    const value = project(id, locales, {
      name: `Project ${id}`,
      sourceLocale: pick(["en", "de-DE"]),
      useShared: { rules: random(4) > 0, dnt: random(4) > 0, terms: random(4) > 0 },
      sources: [{ id: "default", name: "Default" }, ...(random(3) > 0 ? [mobile] : [])],
    });
    // Projects saved before a source locale was required have none.
    return random(8) === 0 ? { kind: "project", value: { ...value, sourceLocale: undefined } } : parseEntity({ kind: "project", value });
  };
  const entry = (scope: Scope, id = `e${++made}`, kind = random(12)): Entity => {
    const flags = { ...(random(3) === 0 ? { ignoreCase: true } : {}), ...(random(3) === 0 ? { inflections: true } : {}) };
    const text = pick(["Acme", "acme", "Cart", "Child"]);
    const rules = ["tone", "length", "dates"];
    if (kind < 4) return parseEntity({ kind: "rule", value: rule(id, pick(rules), scope, pick(["Warm", "Brief", "Kind"])) });
    if (kind < 6) return parseEntity({ kind: "dnt", value: dnt(id, scope, text, flags) });
    if (kind < 9) {
      const layer = scope.locale === "global" ? { ...scope, locale: pick(LOCALES) } : scope;
      return parseEntity({ kind: "term", value: term(id, layer, text, pick(["eins", "zwei"]), flags) });
    }
    if (kind === 9) return { kind: "readme", value: { scope, body: pick(["Hi", "Ho"]) } };
    if (kind === 10 && scope.project === "shared")
      return parseEntity({
        kind: "inflection",
        value: inflection(pick(["en", "de", "fr"]), pick<object>([{ suffixes: [["", "en"]] }, { words: [["child", "children"]] }])),
      });
    const list = pick(["rules", "dnt", "terms"] as const);
    // Nothing below Global to turn off, and only single languages have preferred translations.
    const everywhere = scope.locale === "global" && (scope.project === "shared" || list === "terms");
    const value = marker(
      id,
      everywhere ? { ...scope, locale: pick(LOCALES) } : scope,
      list,
      list === "rules" ? pick(rules) : text,
      pick(["on", "off"] as const),
    );
    return { kind: "marker", value: list === "rules" ? value : { ...value, ...(random(2) === 0 ? { ignoreCase: true } : {}) } };
  };
  /** A change to what's published now, most often one that can be published. */
  const changeTo = (published: Entity[], by: string, time: string): Change | null => {
    const within = random(3) > 0 ? pick([...PROJECTS, "shared"]) : undefined;
    const mine = published.filter((e) => !within || entityScope(e).project === within);
    const old = mine.length > 0 ? pick(mine) : undefined;
    const roll = random(12);
    let before: Entity | null = null;
    let after: Entity | null = null;
    const used = ({ project: id, source, locale }: Scope) => {
      const found = published.flatMap((e) => (e.kind === "project" && e.value.id === id ? [e.value] : []))[0];
      const own = found?.sources.find((x) => x.id === source);
      const locales = own ? (own.locales ?? found?.locales) : source === "all" ? found?.locales : undefined;
      return id === "shared" || (locales !== undefined && (locale === "global" || locales.includes(locale)));
    };
    if (roll < 4) {
      after = entry(anyLayer(within));
      // Mostly in layers that exist, or nearly every publish would be refused.
      for (let left = 8; left > 0 && !used(entityScope(after)) && random(12) > 0; left--)
        after = entry(anyLayer(random(3) ? within : undefined));
      const markers = published.flatMap((e) => (e.kind === "marker" ? [e.value] : []));
      if (markers.length > 0 && random(10) === 0) after = { kind: "marker", value: { ...pick(markers), id: `e${++made}` } };
      before = published.find((e) => entityRef(e) === entityRef(after as Entity)) ?? null;
    } else if (roll < 7 && old) before = old;
    else if (roll < 10 && old && "id" in old.value && old.kind !== "project") {
      const kind = { rule: 0, dnt: 4, term: 6, marker: 11, readme: 9, inflection: 10 }[old.kind];
      before = old;
      // An approval can leave a waiting draft that moves its entry to another layer.
      after = entry(random(6) === 0 ? anyLayer() : old.value.scope, old.value.id, kind);
    } else {
      const id = within && within !== "shared" ? within : pick(PROJECTS);
      before = published.find((e) => entityRef(e) === `project:${id}`) ?? null;
      after = before && random(5) === 0 ? null : newProject(id);
    }
    const subject = after ?? before;
    if (!subject) return null;
    // Someone published over it since.
    if (before && random(15) === 0) before = after && random(2) === 0 ? null : entryLike(before);
    const [kept] = recordChange<Change>([], {
      id: `c${++made}`,
      ref: entityRef(subject),
      scope: entityScope(subject),
      before,
      after,
      by,
      at: time,
    });
    return kept ?? null;
  };
  const entryLike = (e: Entity): Entity =>
    e.kind === "project" ? { ...e, value: { ...e.value, name: "Older name" } } : entry(e.value.scope);
  return { pick, some, newProject, entry, anyLayer, changeTo };
}

/** What the random workspaces must have met at least once, or they prove too little. */
const MET: Record<string, RegExp> = {
  published: /^published$/,
  approved: /^approved$/,
  "a person asked": /^person: asked$/,
  "a service account asked": /^service account: asked$/,
  "removed something": /^removed something$/,
  "closed a request": /^closed a request$/,
  "raised a flag": /^raised a flag$/,
  "changed a shared list": /^changed a shared list$/,
  "moved an entry": /^moved an entry$/,
  "refused for its rights": /^refused: You can't publish to/,
  "refused for a missing layer": /^refused: .*so these changes can't be published/,
  "refused for a conflict": /^refused: Someone published over/,
  "refused for a second marker": /^refused: Another entry already turns/,
  "refused for a request in its way": /^refused: This would remove part of/,
  "refused, not what the preview showed": /^refused: This isn't what the preview showed/,
  "refused for another removal": /^refused: What this removes changed/,
  "refused for inherited changes": /^refused: Inherited entries or inflection rules changed/,
  "service account refused for its rights": /^service account: .*can't draft/,
  "service account refused for a missing layer": /^service account: .*(There's no project|has no source|doesn't use)/,
};

/** Every table a publish, an approval or a request writes. */
const TABLES = ["entities", "drafts", "releases", "requests", "reviews", "retired_sources", "source_delivery", "model_settings", "events"];
const everything = async (db: SqlDatabase): Promise<Record<string, SqlRow[]>> =>
  Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await db.all(`SELECT * FROM ${t}`)])));

/** Entries as stored: JSON drops what's undefined. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const texts = (drafts: Change[]) => plain(drafts.map(({ ref, scope, before, after }) => ({ ref, scope, before, after })));

async function runSteps(seed: number, seen: Map<string, number>): Promise<void> {
  const random = randomFrom(seed * 7919);
  parts.atOnce = 1 + (seed % 5);
  const { pick, some, newProject, entry, anyLayer, changeTo } = maker(random);
  const db = sqlite();
  await migrate(db);
  const snapshots = memorySnapshots();
  let email = ADMIN;
  const app = readingEverything(createConstellation)({ db, snapshots, admins: [ADMIN], identity: async () => ({ email }), log: () => {} });
  const call = async (path: string, body: object, headers: Record<string, string> = {}) => {
    const response = await app.fetch(
      new Request(`https://constellation.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as { error?: string; id?: string } };
  };
  const count = (what: string) => {
    const [kind = what] = Object.entries(MET).find(([, pattern]) => pattern.test(what)) ?? [];
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
  };

  let time = 1_798_000_000_000;
  vi.setSystemTime(time);
  const start = [
    ...PROJECTS.filter(() => random(4) > 0).map(newProject),
    ...Array.from({ length: 10 + random(30) }, () => entry(anyLayer())),
  ].sort(() => random(3) - 1);
  const grant = () => ({ project: pick([...PROJECTS, "*"]), source: "*", locale: pick(["*", "*", "de-DE"]) });
  await db.batch([
    {
      // Places in another order than the rows, some shared by two. A later one with the same ref is left out.
      sql: `INSERT INTO entities (ref, position, entity) SELECT value ->> 'ref', value ->> 'position', value -> 'entity'
            FROM json_each(?) WHERE true ON CONFLICT DO NOTHING`,
      params: [JSON.stringify(start.map((entity) => ({ ref: entityRef(entity), entity, position: 1 + random(start.length * 4) })))],
    },
    savePerson({ email: ADMIN, name: "Inger", grants: [] }),
    savePerson({ email: EDITOR, name: "Roberta", grants: Array.from({ length: 3 }, grant) }),
    insertServiceAccount({
      id: "ci",
      name: "CI",
      disabled: false,
      grants: Array.from({ length: 3 }, () => ({ ...grant(), permissions: ["glossary:draft"] })),
    }),
    insertCredential(
      {
        id: "k",
        account: "ci",
        kind: "key",
        name: "k",
        subject: null,
        createdAt: "",
        createdBy: "",
        lastUsedAt: "2099-01-01",
        expiresAt: null,
        revokedAt: null,
      },
      await sha256(KEY),
    ),
    ...PROJECTS.filter(() => random(2) === 0).map((id) => ({
      sql: "INSERT INTO source_delivery (project, source, pin) VALUES (?, ?, ?)",
      params: [id, pick(["default", "mobile"]), pick([1, null])],
    })),
    ...some(PROJECTS).map((id) => saveModelSettings({ scope: anyLayer(id), settings: { maxTokens: 1024 }, revision: 1 })),
    ...some(start.slice(0, 5)).map((e) => raiseReview({ ref: entityRef(e), reason: "changed", at: "1" })),
  ]);

  for (let step = 0; step < 14; step++) {
    time += 1000;
    vi.setSystemTime(time);
    const published = toEntities(await loadWorkspace(db));
    const made = Array.from({ length: 1 + random(4) }, () => changeTo(published, pick([ADMIN, EDITOR]), new Date(time).toISOString()));
    await db.batch(made.flatMap((c) => (c ? [saveDraft(c)] : [])));
    email = random(4) === 0 ? EDITOR : ADMIN;
    const stored = await loadPerson(db, email);
    const me: Person = {
      email,
      name: stored?.name ?? email,
      grants: email === ADMIN ? [{ project: "*", source: "*", locale: "*" }] : (stored?.grants ?? []),
    };
    const drafts = await loadDrafts(db);
    const [pending] = await db.all("SELECT id FROM requests WHERE status = 'pending' ORDER BY at LIMIT 1");
    const roll = random(10);

    if (roll === 0) {
      const items = plain(made.flatMap((c) => (c ? [{ ref: c.ref, after: c.after }] : []))).filter(
        (i) => i.after?.kind !== "project" || i.after.value.sourceLocale,
      );
      if (items.length === 0) continue;
      const account = {
        id: "ci",
        name: "CI",
        disabled: false,
        grants: JSON.parse(String((await db.all("SELECT grants FROM service_accounts"))[0]?.grants)),
      };
      const expected = await wholeRecord(
        db,
        "service-account:ci",
        items.map((i) => (i.after ? { ref: i.ref, after: parseEntity(i.after) } : i)),
        (scope, retired) => accountCan(account, "glossary:draft", scope, retired),
      ).catch((error: unknown) => error);
      // Before the request is stored, because a removal's fingerprint names the requests it closes.
      const preview = expected instanceof Error ? "" : await wholeDigest(db, [ADMIN], expected as Change[]);
      const answer = await call("/api/v1/requests", { items }, { authorization: `Bearer ${KEY}` });
      if (expected instanceof Refused) {
        count(`service account: ${expected.message}`);
        expect([answer.status, answer.body.error]).toEqual([expected.status, expected.message]);
        continue;
      }
      if (expected instanceof Error) throw expected;
      count("service account: asked");
      expect(answer.status, answer.body.error).toBe(200);
      const request = await loadRequest(db, answer.body.id ?? "");
      expect(texts(request?.changes ?? [])).toEqual(texts(expected as Change[]));
      expect(request?.preview).toBe(preview);
      continue;
    }
    // Now and then one project's only, so a removal can close the request that asks for them.
    const only = random(3) === 0 ? drafts.at(-1)?.scope.project : undefined;
    const chosen = drafts.filter((d) => (only ? d.scope.project === only : made.some((c) => c?.ref === d.ref) || random(6) === 0));
    const naming = chosen.map(({ ref, version }) => ({ ref, version }));
    if (roll < 4) {
      if (chosen.length === 0) continue;
      const expected = await wholeDigest(db, [ADMIN], chosen);
      const answer = await call("/api/requests", { drafts: naming, note: `Ask ${step}` });
      expect(answer.status, answer.body.error).toBe(200);
      const [row] = await db.all("SELECT preview FROM requests ORDER BY rowid DESC LIMIT 1");
      count("person: asked");
      expect(row?.preview).toBe(expected);
      continue;
    }

    const approving = roll < 7 && pending ? await loadRequest(db, String(pending.id)) : null;
    if (!approving && chosen.length === 0) continue;
    const { publish } = approving ? {} : ((await call("/api/preview", { drafts: naming })).body as Partial<DraftsPreview>);
    // Like the app, it publishes what the preview lists. Now and then everything chosen, which has to be refused when that's more.
    const listed = random(4) > 0 ? publish?.drafts.map((d) => d.ref) : undefined;
    const sent = chosen.filter((d) => listed?.includes(d.ref) ?? true);
    const changes = approving?.changes ?? sent.map(({ version: _version, ...c }) => c);
    const fits = random(5) > 0;
    const confirm = fits ? await wholeDigest(db, [ADMIN], changes, approving?.id) : pick([undefined, "stale"]);
    const fingerprint = fits ? publish?.fingerprint : publish?.fingerprint.replace(/\..*/, ".stale");
    const movePins = email === ADMIN ? some(PROJECTS).flatMap((p) => ["default", "mobile"].map((source) => ({ project: p, source }))) : [];
    const note = `Step ${step}`;
    const check = approving
      ? { confirmed: confirm, requested: approving.preview, requestId: approving.id }
      : { asPreviewed: fits && publish?.drafts.length === sent.length };
    const expected = await wholePublish(db, [ADMIN], me, changes, note, check).catch((error: unknown) => error);
    const before = await everything(db);
    const retiredBefore = await loadRetiredSources(db);
    const answer = approving
      ? await call(`/api/requests/${approving.id}/approve`, { note, confirm, movePins })
      : await call("/api/publish", {
          drafts: sent.map(({ ref, version }) => ({ ref, version })),
          note,
          fingerprint: fingerprint ?? "nothing to publish",
          movePins,
        });
    const where = `seed ${seed}, step ${step}`;
    if (expected instanceof Refused) {
      count(`refused: ${expected.message}`);
      expect([answer.status, answer.body.error], where).toEqual([expected.status, expected.message]);
      expect(await everything(db), where).toEqual(before);
      continue;
    }
    if (expected instanceof Error) throw expected;
    const result = expected as Awaited<ReturnType<typeof wholePublish>>;
    expect(answer.body.error, where).toBeUndefined();
    count(approving ? "approved" : "published");
    if (result.impact) count("removed something");
    if (result.impact?.closes.length) count("closed a request");
    if (result.raised.length > 0) count("raised a flag");
    if (changes.some((c) => c.scope.project === "shared")) count("changed a shared list");
    if (changes.some((c) => c.after && c.before && scopeKey(entityScope(c.before)) !== scopeKey(entityScope(c.after))))
      count("moved an entry");

    expect(toEntities(await loadWorkspace(db)), where).toEqual(plain(result.entities));
    const after = await everything(db);
    const releases = after.releases?.slice(before.releases?.length) ?? [];
    const key = (r: { project?: unknown; source?: unknown }) => `${String(r.project)}/${String(r.source)}`;
    const added = releases.map(({ at: _at, snapshot: _snapshot, locales, dropped, ...r }) => ({
      ...r,
      locales: JSON.parse(String(locales)),
      dropped: JSON.parse(String(dropped)),
    }));
    expect(added, where).toEqual(result.releases);
    const files = releases.map((r) => [
      key(r),
      [snapshots.entries.get(String(r.snapshot)), snapshots.entries.get(String(r.snapshot).replace(/\.json$/, ".default.json"))],
    ]);
    expect(Object.fromEntries(files), where).toEqual(result.files);

    const flags = new Map((before.reviews ?? []).map((r) => [r.ref, r.reason]));
    for (const c of changes) flags.delete(c.ref);
    for (const r of result.raised) flags.set(r.ref, r.reason);
    for (const e of result.impact?.entries ?? []) flags.delete(entityRef(e));
    expect(new Map((after.reviews ?? []).map((r) => [r.ref, r.reason])), where).toEqual(flags);
    expect(new Set((await loadRetiredSources(db)).map(key)), where).toEqual(new Set([...retiredBefore.map(key), ...result.retired]));

    const gone = new Set(result.retired);
    const pins = (before.source_delivery ?? []).filter(
      (d) => !gone.has(key(d)) && !changes.some((c) => c.after === null && c.ref === `project:${String(d.project)}`),
    );
    const moved = pins.map((d) => {
      const release = result.releases.find((r) => key(r) === key(d) && movePins.some((p) => key(p) === key(d)));
      return [key(d), d.pin === null || !release ? d.pin : release.number];
    });
    expect(
      (after.source_delivery ?? []).map((d) => [key(d), d.pin]),
      where,
    ).toEqual(moved);

    const removed = result.impact?.removed ?? [];
    const waiting = drafts.flatMap((d): Change[] => {
      if (!approving) return sent.includes(d) ? [] : [d];
      const asked = changes.find((c) => c.ref === d.ref);
      const late = !approving.by.startsWith("service-account:") || d.at > approving.at;
      return asked && late && scopeKey(d.scope) === scopeKey(asked.scope) ? recordChange<Change>([], rebaseOnto(d, asked)) : [d];
    });
    expect(texts(await loadDrafts(db)), where).toEqual(texts(waiting.filter((d) => !touchesRemoved(removed, d))));
    const settled = new Map((after.requests ?? []).map((r) => [r.id, r]));
    for (const r of before.requests ?? []) {
      const closed = result.closed.find((c) => c.id === r.id);
      const status = r.id === approving?.id ? "approved" : closed ? "closed" : r.status;
      expect([settled.get(r.id)?.status, settled.get(r.id)?.comment], where).toEqual([status, closed?.detail ?? r.comment]);
    }
    expect((after.model_settings ?? []).length, where).toBe(
      (before.model_settings ?? []).length - (result.impact?.modelSettings.length ?? 0),
    );
    const names = await namesOf(db);
    expect(
      (after.events ?? []).map((e) => e.title),
      where,
    ).toContain(`${names(email)} ${approving ? "approved and published" : "published"} ${result.names}`);
  }
}

describe("publishing, compared with a calculation that reads everything", () => {
  const seen = new Map<string, number>();

  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves the same behind, or refuses with the same words, in random workspaces", { timeout: 1_200_000 }, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let seed = 1; seed <= SEEDS; seed++) await runSteps(seed, seen);
  });

  it("met every kind of publish and refusal in them", () => {
    if (process.env.SEEDS) console.log([...seen].map(([what, n]) => `${n} ${what}`).join("\n"));
    expect(Object.keys(MET).filter((what) => !seen.has(what))).toEqual([]);
  });
});

/** The fingerprint for publishing each of `drafts` on its own. */
async function fingerprintsOf(db: SqlDatabase, drafts: { ref: string }[]): Promise<Map<string, string>> {
  const identity = async () => ({ email: ADMIN });
  const app = readingEverything(createConstellation)({ db, snapshots: memorySnapshots(), admins: [ADMIN], identity, log: () => {} });
  const found = new Map<string, string>();
  for (const draft of drafts) found.set(draft.ref, await fingerprintOf(app, [draft]));
  return found;
}

describe("what publishing takes from other projects", () => {
  async function open(...entities: Entity[]) {
    const db = sqlite();
    await migrate(db);
    const snapshots = memorySnapshots();
    await db.batch([
      {
        sql: "INSERT INTO entities (ref, position, entity) SELECT value ->> 'ref', key + 1, value -> 'entity' FROM json_each(?)",
        params: [JSON.stringify(entities.map((entity) => ({ ref: entityRef(entity), entity })))],
      },
    ]);
    const app = readingEverything(previewing(createConstellation))({
      db,
      snapshots,
      admins: [ADMIN],
      identity: async () => ({ email: ADMIN }),
      log: () => {},
    });
    return {
      db,
      async publish(before: Entity | null, after: Entity | null) {
        await db.batch([saveDraft(change(before, after))]);
        const drafts = await loadDrafts(db);
        const body = JSON.stringify({ drafts: drafts.map(({ ref, version }) => ({ ref, version })) });
        const headers = { "content-type": "application/json" };
        const response = await app.fetch(new Request("https://constellation.test/api/publish", { method: "POST", headers, body }));
        expect(response.status, await response.clone().text()).toBe(200);
      },
      /** The projects that got a release, in the order the activity feed names them. */
      async released() {
        const [event] = await db.all("SELECT title FROM events WHERE type = 'publish' ORDER BY rowid DESC LIMIT 1");
        return [...String(event?.title).matchAll(/Project (\w+)/g)].map(([, id]) => id);
      },
      /** The instructions in a project's newest file for German, in order. */
      async rulesOf(id: string) {
        const release = (await loadReleases(db, { project: id, source: "default" })).at(-1);
        const file = JSON.parse(snapshots.entries.get(release?.snapshot ?? "") ?? "{}") as GlossaryBundle;
        return file.locales["de-DE"]?.styleRules.map((r) => r.instruction);
      },
    };
  }
  const ruled = (id: string, ruleId: string, scope: Scope, instruction: string): Entity => ({
    kind: "rule",
    value: rule(id, ruleId, scope, instruction),
  });
  const projects = ["blog", "shop"].map((id): Entity => ({ kind: "project", value: project(id, ["de-DE"]) }));

  const named = (id: string, locales = ["de-DE"]): Entity => ({ kind: "project", value: project(id, locales, { name: `Project ${id}` }) });
  const everywhere = at("shared", "global");
  const german = at("shared", "de-DE");
  const readme = (scope: Scope, body: string): Entity => ({ kind: "readme", value: { scope, body } });
  const word: Entity = { kind: "term", value: term("w", at("blog", "de-DE"), "child", "Kind", { inflections: true }) };
  const all = ["blog", "shop", "docs"];
  // One for each kind of change, because a project left out gets no release and nobody is told.
  it.each<[string, Entity | null, Entity | null, string[]]>([
    ["a shared instruction", null, ruled("n", "tone", everywhere, "Warm"), all],
    ["a shared instruction for one language", null, ruled("n", "tone", german, "Warm"), all],
    ["a shared Do not translate entry", null, { kind: "dnt", value: dnt("n", everywhere, "Acme") }, all],
    ["a shared preferred translation", null, { kind: "term", value: term("n", german, "cart", "Korb") }, all],
    ["a shared entry turned off", null, { kind: "marker", value: marker("n", german, "dnt", "Shared", "off") }, all],
    ["shared inflection rules", null, { kind: "inflection", value: inflection("de", { suffixes: [["", "en"]] }) }, all],
    ["a deleted shared entry", { kind: "dnt", value: dnt("shared", everywhere, "Shared", { inflections: true }) }, null, all],
    ["an entry that moves to the shared lists", word, { kind: "term", value: { ...word.value, scope: german } as never }, ["shop", "docs"]],
    [
      "an entry that moves out of the shared lists",
      { kind: "dnt", value: dnt("shared", everywhere, "Shared", { inflections: true }) },
      { kind: "dnt", value: dnt("shared", at("shop", "global"), "Shared", { inflections: true }) },
      ["blog", "docs"],
    ],
    [
      "an entry that moves to another project",
      word,
      { kind: "term", value: { ...word.value, scope: at("docs", "de-DE") } as never },
      ["blog", "docs"],
    ],
    ["one project's entry", null, ruled("n", "tone", at("shop", "global"), "Warm"), ["shop"]],
    ["one project's README", null, readme(at("shop", "global"), "Hi"), ["shop"]],
    ["one project's settings", named("shop"), named("shop", ["de-DE", "ja-JP"]), ["shop"]],
    ["a new project", null, named("new"), ["new"]],
  ])("releases every project it reaches: %s", async (_what, before, after, reached) => {
    const { publish, released } = await open(
      ...all.map((id) => named(id)),
      { kind: "dnt", value: dnt("shared", everywhere, "Shared", { inflections: true }) },
      word,
    );
    await publish(before, after);
    expect(await released()).toEqual(reached);
  });

  it("lists new projects before the ids that only have a deleted project's entries", async () => {
    const db = sqlite();
    await migrate(db);
    const left = [ruled("l", "tone", at("a-b", "global"), "Warm"), ruled("m", "tone", at("a", "global"), "Warm"), named("z"), named("7")];
    await db.batch(
      publishEntities(
        left.map((e) => change(null, e)),
        1,
      ),
    );
    const changes = [named("new"), named("a"), ruled("n", "tone", everywhere, "Warm")].map((e) => change(null, e));
    const changed = workspaceOf(await loadChanged(db, changes));
    expect(await reachedProjects(db, changes, changed)).toEqual(["7", "z", "new", "a", "a-b", "shared"]);
    expect(await reachedProjects(db, changes.slice(0, 1), changed)).toEqual(["new"]);
  });

  it("flags an entry a deleted project left behind when the shared rule below it changes", async () => {
    const shared = ruled("s", "tone", at("shared", "global"), "Warm");
    const { db, publish } = await open(...projects, shared, ruled("left", "tone", at("gone", "global"), "Brief"));
    await publish(shared, ruled("s", "tone", at("shared", "global"), "Kind"));
    expect((await loadReviews(db)).map(({ ref, reason }) => ({ ref, reason }))).toEqual([{ ref: "rule:left", reason: "changed" }]);
  });

  it.each(["publish", "requests"])(
    "never uses what someone else's publish made old, whichever read that lands before: %s",
    async (route) => {
      // So that it also lands between two parts of one project.
      parts.atOnce = 1;
      const shared = ruled("s", "tone", everywhere, "Warm");
      const answers: number[] = [];
      // One round for each read. The last rounds land after the publish is written, while its answer is read.
      for (let read = 0; answers.length === read; read++) {
        const raw = sqlite();
        await migrate(raw);
        await raw.batch(
          publishEntities(
            [...all.map((id) => named(id)), shared].map((e) => change(null, e)),
            1,
          ),
        );
        await raw.batch([
          insertPublish(1),
          saveDraft(change(shared, ruled("s", "tone", everywhere, "Kind"))),
          saveDraft(change(null, ruled("theirs", "length", everywhere, "Brief"))),
        ]);
        const drafts = await loadDrafts(raw);
        const snapshots = memorySnapshots();
        const { "rule:s": fingerprint } = Object.fromEntries(await fingerprintsOf(raw, drafts));
        const send = (db: SqlDatabase, path: string, ref: string, fingerprint?: string) => {
          const app = readingEverything(previewing(createConstellation))({
            db,
            snapshots,
            admins: [ADMIN],
            identity: async () => ({ email: ADMIN }),
            log: () => {},
          });
          const picked = drafts.filter((d) => d.ref === ref).map((d) => ({ ref: d.ref, version: d.version }));
          const body = JSON.stringify({ drafts: picked, fingerprint });
          const init = { method: "POST", headers: { "content-type": "application/json" }, body };
          return app.fetch(new Request(`https://constellation.test/api/${path}`, init));
        };
        const edit = drafts.filter((d) => d.ref === "rule:s");
        const early = await wholeDigest(raw, [ADMIN], edit);
        let left = read;
        const interrupted: SqlDatabase = {
          ...raw,
          async all(sql, params) {
            if (left-- === 0) expect((await send(raw, "publish", "rule:theirs")).status).toBe(200);
            return raw.all(sql, params);
          },
        };
        const { status } = await send(interrupted, route, "rule:s", fingerprint);
        if (left >= 0) break;
        answers.push(status);
        if (route === "requests") {
          const [request] = await raw.all("SELECT preview FROM requests");
          const digest = answers.includes(409) ? early : await wholeDigest(raw, [ADMIN], edit);
          expect(request?.preview).toBe(status === 200 ? digest : undefined);
          continue;
        }
        expect((await loadWorkspace(raw)).rules.map((r) => r.instruction)).toEqual([status === 200 ? "Kind" : "Warm", "Brief"]);
        for (const id of all) {
          const releases = await loadReleases(raw, { project: id, source: "default" });
          const file = JSON.parse(snapshots.entries.get(releases.at(-1)?.snapshot ?? "") ?? "{}") as GlossaryBundle;
          expect(releases.map((r) => r.number)).toEqual(status === 200 ? [1, 2] : [1]);
          expect(file.locales["de-DE"]?.styleRules.map((r) => r.instruction)).toEqual([status === 200 ? "Kind" : "Warm", "Brief"]);
        }
      }
      // Before it reads the publish number (too late for a publish, which has the number of its preview), in between, and after its write.
      expect(answers.join(" ")).toMatch(route === "publish" ? /^(409 ){6,}(200 ?)+$/ : /^(200 )+(409 ){5,}(200 ?)+$/);
    },
  );

  // Their publish adds, deletes or moves an entry in the rows being read, so a part can miss it or see it twice.
  it.each(["publish", "approve"].flatMap((route) => ["adds", "deletes", "moves"].map((theirs) => [route, theirs])))(
    "leaves nothing half done: %s, while someone else's publish %s an entry between two parts",
    async (route, theirs) => {
      parts.atOnce = 1;
      const [shared, old] = [ruled("s", "tone", everywhere, "Warm"), ruled("old", "length", everywhere, "Short")];
      const theirChange = {
        adds: change(null, ruled("theirs", "dates", everywhere, "Brief")),
        deletes: change(old, null),
        moves: change(old, ruled("old", "length", german, "Short")),
      }[theirs as "adds"];
      const answers: number[] = [];
      let betweenParts = 0;
      for (let read = 0; answers.length === read; read++) {
        const raw = sqlite();
        await migrate(raw);
        const snapshots = memorySnapshots();
        const identity = async () => ({ email: ADMIN });
        const app = (db: SqlDatabase) =>
          readingEverything(previewing(createConstellation))({ db, snapshots, admins: [ADMIN], identity, log: () => {} });
        const send = (db: SqlDatabase, path: string, body: object) => {
          const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
          return app(db).fetch(new Request(`https://constellation.test/api/${path}`, init));
        };
        const entities = [...all.map((id) => named(id)), shared, old];
        await raw.batch([
          ...publishEntities(
            entities.map((e) => change(null, e)),
            1,
          ),
          insertPublish(1),
        ]);
        const ours = change(shared, ruled("s", "tone", everywhere, "Kind"));
        await raw.batch([saveDraft(ours), saveDraft(theirChange)]);
        const drafts = await loadDrafts(raw);
        const seen = (ref: string) => drafts.filter((d) => d.ref === ref).map((d) => ({ ref, version: d.version }));
        const fingerprint = (await fingerprintsOf(raw, drafts)).get("rule:s");
        let requestId = "";
        if (route === "approve") {
          expect((await send(raw, "requests", { drafts: seen("rule:s"), note: "ours" })).status).toBe(200);
          requestId = String((await raw.all("SELECT id FROM requests"))[0]?.id);
        }
        let left = read;
        const interrupted: SqlDatabase = {
          ...raw,
          async all(sql, params) {
            if (left-- === 0) {
              if (sql.includes("(layer, ref) > (?, ?)") && params?.[1] !== "") betweenParts++;
              expect((await send(raw, "publish", { drafts: seen(theirChange.ref) })).status).toBe(200);
            }
            return raw.all(sql, params);
          },
        };
        const { status } = await (route === "approve"
          ? send(interrupted, `requests/${requestId}/approve`, { note: "ok" })
          : send(interrupted, "publish", { drafts: seen("rule:s"), fingerprint }));
        if (left >= 0) break;
        answers.push(status);
        const rules = (await loadWorkspace(raw)).rules;
        expect(rules.find((r) => r.id === "s")?.instruction).toBe(status === 200 ? "Kind" : "Warm");
        expect(rules.some((r) => r.id === "old")).toBe(theirs !== "deletes");
        expect(rules.find((r) => r.id === "old")?.scope.locale).toBe(
          { adds: "global", deletes: undefined, moves: "de-DE" }[theirs as "adds"],
        );
        for (const id of all) {
          const release = (await loadReleases(raw, { project: id, source: "default" })).at(-1);
          const file = JSON.parse(snapshots.entries.get(release?.snapshot ?? "") ?? "{}") as GlossaryBundle;
          const inFile = file.locales["de-DE"]?.styleRules.map((r) => r.instruction).sort();
          expect(inFile).toEqual(rules.map((r) => r.instruction).sort());
        }
      }
      // A publish after the read of the publish number fails this one, and an approval reads again and succeeds.
      expect(answers.join(" ")).toMatch(route === "publish" ? /^(409 ){6,}(200 ?)+$/ : /^(200 ?)+$/);
      expect(betweenParts).toBeGreaterThan(1);
    },
  );

  it("checks again when another publish turns off the same entry in the same layer between two reads", async () => {
    const answers: number[] = [];
    for (let read = 0; answers.length === read; read++) {
      const { db: raw } = await open(named("blog"), { kind: "dnt", value: dnt("shared", everywhere, "Shared") });
      const off = (id: string): Entity => ({ kind: "marker", value: marker(id, at("blog", "global"), "dnt", "Shared", "off") });
      await raw.batch([saveDraft(change(null, off("ours"))), saveDraft(change(null, off("theirs")))]);
      const drafts = await loadDrafts(raw);
      const fingerprints = await fingerprintsOf(raw, drafts);
      const send = (db: SqlDatabase, ref: string) => {
        const identity = async () => ({ email: ADMIN });
        const app = readingEverything(createConstellation)({ db, snapshots: memorySnapshots(), admins: [ADMIN], identity, log: () => {} });
        const picked = drafts.filter((d) => d.ref === ref).map((d) => ({ ref: d.ref, version: d.version }));
        const body = JSON.stringify({ drafts: picked, fingerprint: fingerprints.get(ref) });
        const init = { method: "POST", headers: { "content-type": "application/json" }, body };
        return app.fetch(new Request("https://constellation.test/api/publish", init));
      };
      let left = read;
      const interrupted: SqlDatabase = {
        ...raw,
        async all(sql, params) {
          if (left-- === 0) await send(raw, "marker:theirs");
          return raw.all(sql, params);
        },
      };
      const { status } = await send(interrupted, "marker:ours");
      if (left >= 0) break;
      answers.push(status);
      expect((await loadWorkspace(raw)).markers).toHaveLength(1);
    }
    expect(answers.join(" ")).toMatch(/^(409 ){5,}(200 ?)+$/);
  });

  it("names the layers a removal needs rights for in the order of their entries: instructions, then Do not translate", async () => {
    const { db } = await open(
      named("blog", ["de-DE", "ja-JP"]),
      { kind: "dnt", value: dnt("d", at("blog", "de-DE"), "Acme") },
      ruled("r", "tone", at("blog", "ja-JP"), "Warm"),
    );
    await db.batch([
      savePerson({ email: EDITOR, name: "Roberta", grants: [{ project: "blog", source: "*", locale: "global" }] }),
      saveDraft(change(named("blog", ["de-DE", "ja-JP"]), null)),
    ]);
    const identity = async () => ({ email: EDITOR });
    const app = readingEverything(previewing(createConstellation))({
      db,
      snapshots: memorySnapshots(),
      admins: [ADMIN],
      identity,
      log: () => {},
    });
    const drafts = (await loadDrafts(db)).map(({ ref, version }) => ({ ref, version }));
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ drafts }) };
    const response = await app.fetch(new Request("https://constellation.test/api/publish", init));
    expect(await response.json()).toMatchObject({
      error: "You can't publish to blog:all:ja-JP, blog:all:de-DE. Request approval instead.",
    });
  });

  it("keeps the place of a rule that moves to another project", async () => {
    const moving = ruled("m", "tone", at("blog", "global"), "Warm");
    const { publish, rulesOf } = await open(...projects, moving, ruled("s", "length", at("shop", "global"), "Brief"));
    await publish(moving, ruled("m", "tone", at("shop", "global"), "Warm"));
    expect(await rulesOf("shop")).toEqual(["Warm", "Brief"]);
    expect(await rulesOf("blog")).toEqual([]);
  });
});

describe("cases the random workspaces rarely reach, against the same calculation", () => {
  const admin: Person = { email: ADMIN, name: "Inger", grants: [{ project: "*", source: "*", locale: "*" }] };
  const key = (r: { project?: unknown; source?: unknown }) => `${String(r.project)}/${String(r.source)}`;
  const proj = (id: string, extra: Partial<Project> = {}): Entity => ({
    kind: "project",
    value: project(id, ["de-DE"], { name: `Project ${id}`, ...extra }),
  });
  const ruled = (id: string, scope: Scope, instruction: string, ruleId = id): Entity => ({
    kind: "rule",
    value: rule(id, ruleId, scope, instruction),
  });
  const global = (id: string) => at(id, "global");

  async function world(entities: Entity[], extra: SqlStatement[] = []) {
    const db = sqlite();
    await migrate(db);
    const snapshots = memorySnapshots();
    await db.batch([
      // Places below publish 1's, which no publish number has yet.
      ...publishEntities(
        entities.map((e) => change(null, e)),
        0,
      ),
      savePerson({ email: ADMIN, name: "Inger", grants: [] }),
      ...extra,
    ]);
    const app = readingEverything(createConstellation)({
      db,
      snapshots,
      admins: [ADMIN],
      identity: async () => ({ email: ADMIN }),
      log: () => {},
    });
    const call = async (path: string, body: object, headers: Record<string, string> = {}) => {
      const init = { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
      return { status: response.status, body: (await response.json()) as { error?: string; id?: string } };
    };

    /**
     * Publishes what a preview of `asked` lists (or approves `asked`) through the route, and checks what it leaves against the
     * calculation that reads everything. With `all`, it publishes also what the preview left out.
     */
    async function agree(
      asked: Change[],
      {
        approving,
        all = false,
        confirm = true,
        movePins = [],
      }: { approving?: ApprovalRequest; all?: boolean; confirm?: boolean; movePins?: { project: string; source: string }[] } = {},
    ) {
      if (!approving) await db.batch(asked.map(saveDraft));
      const naming = (await loadDrafts(db)).filter((d) => asked.some((c) => c.ref === d.ref)).map(({ ref, version }) => ({ ref, version }));
      const { publish } = approving ? {} : ((await call("/api/preview", { drafts: naming })).body as Partial<DraftsPreview>);
      const sent = all ? naming : (publish?.drafts ?? naming);
      const changes = approving ? asked : asked.filter((c) => sent.some((d) => d.ref === c.ref));
      const confirmed = confirm ? await wholeDigest(db, [ADMIN], changes, approving?.id) : undefined;
      const check = approving
        ? { confirmed, requested: approving.preview, requestId: approving.id }
        : { asPreviewed: publish?.drafts.length === sent.length };
      const expected = await wholePublish(db, [ADMIN], admin, changes, "note", check).catch((error: unknown) => error);
      const before = await everything(db);
      const retiredBefore = await loadRetiredSources(db);
      const answer = approving
        ? await call(`/api/requests/${approving.id}/approve`, { note: "note", confirm: confirmed, movePins })
        : await call("/api/publish", { drafts: sent, note: "note", fingerprint: publish?.fingerprint ?? "nothing to publish", movePins });
      if (expected instanceof Refused) {
        expect([answer.status, answer.body.error]).toEqual([expected.status, expected.message]);
        expect(await everything(db)).toEqual(before);
        return expected;
      }
      if (expected instanceof Error) throw expected;
      const result = expected as Awaited<ReturnType<typeof wholePublish>>;
      expect(answer.body.error).toBeUndefined();
      expect(toEntities(await loadWorkspace(db))).toEqual(plain(result.entities));
      const after = await everything(db);
      const releases = after.releases?.slice(before.releases?.length) ?? [];
      const added = releases.map(({ at: _at, snapshot: _snapshot, locales, dropped, ...r }) => ({
        ...r,
        locales: JSON.parse(String(locales)),
        dropped: JSON.parse(String(dropped)),
      }));
      expect(added).toEqual(result.releases);
      const files = releases.map((r) => [
        key(r),
        [snapshots.entries.get(String(r.snapshot)), snapshots.entries.get(String(r.snapshot).replace(/\.json$/, ".default.json"))],
      ]);
      expect(Object.fromEntries(files)).toEqual(result.files);
      expect(new Set((await loadRetiredSources(db)).map(key))).toEqual(new Set([...retiredBefore.map(key), ...result.retired]));
      const flags = new Map((before.reviews ?? []).map((r) => [r.ref, r.reason]));
      for (const c of changes) flags.delete(c.ref);
      for (const r of result.raised) flags.set(r.ref, r.reason);
      for (const e of result.impact?.entries ?? []) flags.delete(entityRef(e));
      expect(new Map((after.reviews ?? []).map((r) => [r.ref, r.reason]))).toEqual(flags);
      const gone = new Set(result.retired);
      const moved = (before.source_delivery ?? [])
        .filter((d) => !gone.has(key(d)))
        .map((d) => {
          const release = result.releases.find((r) => key(r) === key(d) && movePins.some((p) => key(p) === key(d)));
          return [key(d), d.pin === null || !release ? d.pin : release.number];
        });
      expect((after.source_delivery ?? []).map((d) => [key(d), d.pin])).toEqual(moved);
      return result;
    }
    return { db, snapshots, call, agree };
  }

  it("approves a removal a service account asked for, with the fingerprint it was asked with", async () => {
    const account = {
      id: "ci",
      name: "CI",
      disabled: false,
      grants: [{ project: "*", source: "*", locale: "*", permissions: ["glossary:draft" as const] }],
    };
    const credential = {
      id: "k",
      account: "ci",
      kind: "key" as const,
      name: "k",
      subject: null,
      createdAt: "",
      createdBy: "",
      lastUsedAt: "2099-01-01",
      expiresAt: null,
      revokedAt: null,
    };
    const { db, call, agree } = await world(
      [
        proj("blog"),
        proj("shop"),
        ruled("b", global("blog"), "Warm"),
        ruled("s", global("shop"), "Brief"),
        ruled("all", at("shared", "global"), "Kind"),
      ],
      [insertServiceAccount(account), insertCredential(credential, await sha256(KEY))],
    );
    const items = [{ ref: "project:shop", after: null }];
    const asked = await wholeRecord(db, "service-account:ci", items, (scope, retired) =>
      accountCan(account, "glossary:draft", scope, retired),
    );
    const preview = await wholeDigest(db, [ADMIN], asked);
    const answer = await call("/api/v1/requests", { items }, { authorization: `Bearer ${KEY}` });
    expect(answer.status, answer.body.error).toBe(200);
    const request = await loadRequest(db, answer.body.id ?? "");
    expect(request?.preview).toBe(preview);
    expect(texts(request?.changes ?? [])).toEqual(texts(asked));
    // Without a confirmation of its own, the approval is checked against the request's.
    const result = await agree(request?.changes ?? [], { approving: request as ApprovalRequest, confirm: false });
    expect(result).not.toBeInstanceOf(Refused);
    expect((await loadWorkspace(db)).projects.shop).toBeUndefined();
    expect((await loadWorkspace(db)).rules.map((r) => r.id)).toEqual(["b", "all"]);
  });

  it("asks for and approves a publish that touches exactly two projects", async () => {
    const [b, s, d] = [ruled("b", global("blog"), "Warm"), ruled("s", global("shop"), "Brief"), ruled("d", global("docs"), "Kind")];
    const { db, call, agree } = await world([proj("blog"), proj("shop"), proj("docs"), b, s, d]);
    const changes = [change(b, ruled("b", global("blog"), "Cold")), change(s, ruled("s", global("shop"), "Short"))];
    await db.batch(changes.map(saveDraft));
    const preview = await wholeDigest(db, [ADMIN], changes);
    const drafts = (await loadDrafts(db)).map(({ ref, version }) => ({ ref, version }));
    expect((await call("/api/requests", { drafts, note: "two" })).status).toBe(200);
    const [row] = await db.all("SELECT id, preview FROM requests");
    expect(row?.preview).toBe(preview);
    const request = await loadRequest(db, String(row?.id));
    const result = await agree(request?.changes ?? [], { approving: request as ApprovalRequest });
    expect((result as { releases: { project: string }[] }).releases.map((r) => r.project)).toEqual(["blog", "shop"]);
  });

  it("moves pins across several projects when one publish changes a shared rule, deletes a project and adds another", async () => {
    const shared = ruled("s", at("shared", "global"), "Warm");
    const pins = ["blog", "shop", "docs"].map((id) => ({
      sql: "INSERT INTO source_delivery (project, source, pin) VALUES (?, ?, 1)",
      params: [id, "default"],
    }));
    const { db, agree } = await world([proj("blog"), proj("shop"), proj("docs"), shared, ruled("x", global("shop"), "Brief")], pins);
    const kind = ruled("s", at("shared", "global"), "Kind");
    await agree([change(shared, kind)]);
    const movePins = ["blog", "shop", "docs", "new"].map((project) => ({ project, source: "default" }));
    const result = await agree(
      [
        change(kind, ruled("s", at("shared", "global"), "Brief")),
        change(proj("shop"), null),
        change(null, proj("new")),
        change(null, ruled("n", global("new"), "Hi")),
      ],
      { movePins },
    );
    expect(result).not.toBeInstanceOf(Refused);
    const delivery = await db.all("SELECT project, pin FROM source_delivery ORDER BY project");
    expect(delivery).toEqual([
      { project: "blog", pin: 2 },
      { project: "docs", pin: 2 },
    ]);
  });

  it.each<[string, (blog: Entity, without: Entity) => Change[], number]>([
    ["only the source", (blog, without) => [change(blog, without)], 0],
    [
      "with the entries in it deleted and another edited",
      (blog, without) => [
        change(blog, without),
        change(ruled("m", at("blog", "de-DE", "mobile"), "Warm"), null),
        change(ruled("d", global("blog"), "Brief"), ruled("d", global("blog"), "Long")),
      ],
      1,
    ],
    [
      "with an entry in it edited",
      (blog, without) => [
        change(blog, without),
        change(ruled("m", at("blog", "de-DE", "mobile"), "Warm"), ruled("m", at("blog", "de-DE", "mobile"), "Cold")),
      ],
      1,
    ],
    [
      "with an entry added to it",
      (blog, without) => [change(blog, without), change(null, ruled("n", at("blog", "de-DE", "mobile"), "New"))],
      1,
    ],
  ])("removes a source %s", async (_what, build, discards) => {
    const sources = [
      { id: "default", name: "Default" },
      { id: "mobile", name: "Mobile" },
    ];
    const blog = proj("blog", { sources });
    const make = () =>
      world(
        [blog, ruled("m", at("blog", "de-DE", "mobile"), "Warm"), ruled("d", global("blog"), "Brief")],
        [{ sql: "INSERT INTO source_delivery (project, source, pin) VALUES ('blog', 'mobile', 1)", params: [] }],
      );
    const changes = build(blog, proj("blog", { sources: sources.slice(0, 1) }));
    const { db, agree } = await make();
    const result = await agree(changes);
    expect(result).not.toBeInstanceOf(Refused);
    expect((result as { impact: DeletionImpact }).impact.drafts).toHaveLength(discards);
    expect(await loadDrafts(db)).toEqual([]);
    // The preview left out what the removal takes anyway, so its fingerprint isn't for all of them.
    expect((await (await make()).agree(changes, { all: true })) instanceof Refused).toBe(discards > 0);
  });

  it.each<[string, (legacy: Entity) => Change[], boolean]>([
    ["the first shared rule, when there are none", () => [change(null, ruled("s", at("shared", "global"), "Warm"))], false],
    ["an entry in a project that doesn't exist", () => [change(null, ruled("g", global("ghost"), "Warm"))], true],
    ["a project with the id of a deleted one", () => [change(null, proj("gone"))], true],
    [
      "a project that has no source locale yet",
      (legacy) => [change(legacy, proj("legacy", { name: "Renamed", sourceLocale: undefined }))],
      false,
    ],
    ["an empty project", () => [change(proj("blog"), null)], false],
  ])("publishes %s", async (_what, build, refused) => {
    const legacy = proj("legacy", { sourceLocale: undefined });
    const { agree } = await world([legacy, proj("blog")], [retireSource({ project: "gone", source: "default" })]);
    expect((await agree(build(legacy))) instanceof Refused).toBe(refused);
  });

  it("lists the layers of ids that are prefixes of each other, and of deleted projects, in the right order", async () => {
    const ids = ["a", "a-b", "a_b", "20", "2024", "A", "0"];
    const leftovers = ["a-c", "2", "B"].map((id) => ruled(`left-${id}`, global(id), "Old", "tone"));
    const shared = ruled("s", at("shared", "global"), "Warm", "tone");
    const { agree } = await world([
      ...ids.map((id) => proj(id)),
      ...leftovers,
      ...ids.map((id): Entity => ({ kind: "dnt", value: dnt(`r-${id}`, global(id), `Own ${id}`) })),
      shared,
    ]);
    // "B" is both new and left behind: it is listed with the new ones, after "zz".
    const result = await agree([
      change(shared, ruled("s", at("shared", "global"), "Kind", "tone")),
      change(null, proj("zz")),
      change(null, proj("B")),
      change(null, proj("2")),
    ]);
    expect((result as { releases: { project: string }[] }).releases.map((r) => r.project)).toEqual([
      "0",
      "2",
      "20",
      "2024",
      "a",
      "a-b",
      "a_b",
      "A",
      "zz",
      "B",
    ]);
  });

  it("holds one project's entries at a time: it writes a project's files before it reads the next project", async () => {
    const ids = ["a", "a-b", "a_b", "2024"];
    const shared = ruled("s", at("shared", "global"), "Warm");
    const { db: raw } = await world([...ids.map((id) => proj(id)), shared]);
    const log: string[] = [];
    const db: SqlDatabase = {
      ...raw,
      async all(sql, params) {
        if (/FROM entities\s*$/.test(sql.trim())) log.push("read everything");
        if (sql.includes("(layer, ref) > (?, ?)")) log.push(`read ${String(params?.[2])}`);
        return raw.all(sql, params);
      },
    };
    const snapshots = {
      ...memorySnapshots(),
      async put(file: string) {
        log.push(`write ${file.split("/")[1]}`);
      },
    };
    const app = createConstellation({
      db,
      snapshots,
      admins: [ADMIN],
      identity: async () => ({ email: ADMIN }),
      log: () => {},
    });
    await raw.batch([saveDraft(change(shared, ruled("s", at("shared", "global"), "Kind")))]);
    const drafts = (await loadDrafts(raw)).map(({ ref, version }) => ({ ref, version }));
    const fingerprint = await fingerprintOf(app, drafts);
    log.length = 0;
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ drafts, fingerprint }) };
    expect((await app.fetch(new Request("https://constellation.test/api/publish?answer=overview", init))).status).toBe(200);
    const steps = log.filter((line, i, all) => line !== all[i - 1]);
    // The shared entries are read once, then each project's in turn, and its two files come before the next read.
    expect(steps).toEqual(["read shared", ...["2024", "a", "a-b", "a_b"].flatMap((id) => [`read ${id}`, `write ${id}`])]);
  });
});

describe("storing the files of many projects", () => {
  const ids = Array.from({ length: 8 }, (_, i) => `p${i}`);
  const shared: Entity = { kind: "rule", value: rule("s", "tone", at("shared", "global"), "Warm") };
  const later = (ms = 5) => new Promise<void>((done) => setTimeout(done, ms));

  /** Publishes a shared change that gives each of `projects` two files. `put` stores one and `read` runs before each read of a project. */
  async function publishAll(
    projects: string[],
    put: (nth: number) => Promise<void>,
    read: (nth: number) => void | Promise<void> = () => {},
  ) {
    const raw = sqlite();
    await migrate(raw);
    const start: Entity[] = [...projects.map((id): Entity => ({ kind: "project", value: project(id, ["de-DE"]) })), shared];
    await raw.batch([
      ...publishEntities(
        start.map((e) => change(null, e)),
        0,
      ),
      saveDraft(change(shared, { kind: "rule", value: rule("s", "tone", at("shared", "global"), "Kind") })),
    ]);
    const drafts = (await loadDrafts(raw)).map(({ ref, version }) => ({ ref, version }));
    let [uploads, reads] = [0, 0];
    const db: SqlDatabase = {
      ...raw,
      async all(sql, params) {
        if (sql.includes("(layer, ref) > (?, ?)") && params?.[2] !== "shared") await read(++reads);
        return raw.all(sql, params);
      },
    };
    const snapshots = { ...memorySnapshots(), put: () => put(++uploads) };
    const app = readingEverything(createConstellation)({
      db,
      snapshots,
      admins: [ADMIN],
      identity: async () => ({ email: ADMIN }),
      log: () => {},
    });
    const fingerprint = (await fingerprintsOf(raw, drafts)).get("rule:s");
    const body = JSON.stringify({ drafts, fingerprint });
    const headers = { "content-type": "application/json" };
    await app.fetch(new Request("https://constellation.test/api/overview"));
    const before = await everything(raw);
    const { status } = await app.fetch(new Request("https://constellation.test/api/publish", { method: "POST", headers, body }));
    const started = uploads;
    // Uploads that were still running end now. Vitest fails the run if nobody handles one that fails.
    await later(30);
    expect(uploads).toBe(started);
    return { status, uploads, unchanged: JSON.stringify(await everything(raw)) === JSON.stringify(before) };
  }

  it("uploads up to six at once, and waits for all of them before it writes", async () => {
    let [running, most, done] = [0, 0, 0];
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const result = await publishAll(ids, async (nth) => {
      most = Math.max(most, ++running);
      // Nothing finishes until six run, plus time in which a seventh would start.
      if (nth === 6) void later(20).then(release);
      await released;
      running--;
      done++;
    });
    expect(result).toEqual({ status: 200, uploads: 16, unchanged: false });
    expect([most, done]).toEqual([6, 16]);
  });

  it("starts no upload after one failed while others wait for their turn, and writes nothing", async () => {
    let atFailure = 0;
    let started = 0;
    const result = await publishAll(ids, async (nth) => {
      started = nth;
      await later(nth === 2 ? 1 : 10);
      if (nth !== 2) return;
      atFailure = started;
      throw new Error("R2 is down");
    });
    expect(result).toEqual({ status: 500, uploads: atFailure, unchanged: true });
    expect(atFailure).toBeLessThan(16);
  });

  it("starts no upload after one failed while there was room for more, and writes nothing", async () => {
    const result = await publishAll(
      ids,
      async (nth) => {
        if (nth === 2) throw new Error("R2 is down");
      },
      () => later(),
    );
    expect(result).toEqual({ status: 500, uploads: 2, unchanged: true });
  });

  it("starts no upload after a read failed, and writes nothing, also when running uploads fail after it", async () => {
    let failUploads = () => {};
    const uploading = new Promise<void>((_, reject) => (failUploads = () => reject(new Error("R2 is down"))));
    const result = await publishAll(
      ids,
      () => uploading,
      (nth) => {
        if (nth !== 3) return;
        void later().then(failUploads);
        throw new Error("D1 is down");
      },
    );
    expect(result).toEqual({ status: 500, uploads: 4, unchanged: true });
  });

  it("writes nothing when the last upload fails after every project was read", async () => {
    const result = await publishAll(ids.slice(0, 2), async (nth) => {
      await later(nth === 4 ? 15 : 1);
      if (nth === 4) throw new Error("R2 is down");
    });
    expect(result).toEqual({ status: 500, uploads: 4, unchanged: true });
  });
});
