import { type ApprovalRequest, type Change, type Entity, toWorkspace } from "../changes.js";
import type {
  ActivityEvent,
  Credential,
  Person,
  Project,
  RetiredSource,
  Scope,
  ServiceAccount,
  SourceDelivery,
  Workspace,
} from "../model.js";
import { type RemovedScope, inRemoved } from "../deletions.js";
import type { LayerModelSettings } from "../models.js";
import type { Release } from "../releases.js";
import { type RequestSummary, summarizeChanges } from "../requests.js";
import type { ReviewFlag } from "../reviews.js";
import type { StoredPrice } from "./prices.js";
import type { SqlDatabase, SqlRow, SqlStatement, SqlValue } from "./sql.js";

// Every JSON column holds values this module wrote, so parsing trusts their shape.
const json = <T>(value: SqlValue | undefined): T => JSON.parse(String(value)) as T;
const jsonOrNull = <T>(value: SqlValue | undefined): T | null => (value === null || value === undefined ? null : json<T>(value));
const text = (value: SqlValue | undefined): string => String(value ?? "");
const textOrNull = (value: SqlValue | undefined): string | null => (value === null || value === undefined ? null : String(value));
const numberOrNull = (value: SqlValue | undefined): number | null => (value === null || value === undefined ? null : Number(value));

export interface StoredRelease extends Release {
  /** Snapshot store key of the release's bundle. */
  snapshot: string;
}

// Sorted here because D1 bills every row that SQL sorts twice. `stored` is the rowid, which settles ties the way SQLite does.
const inOrder = (rows: SqlRow[], by: (a: SqlRow, b: SqlRow) => number): SqlRow[] =>
  rows.sort((a, b) => by(a, b) || Number(a.stored) - Number(b.stored));

/** The published entries `where` picks, or all of them. */
export async function loadWorkspace(db: SqlDatabase, where = "", params: SqlValue[] = []): Promise<Workspace> {
  const rows = await db.all(`SELECT rowid AS stored, position, entity FROM entities ${where}`, params);
  return toWorkspace(inOrder(rows, (a, b) => Number(a.position) - Number(b.position)).map((r) => json<Entity>(r.entity)));
}

/** A published entry with its place, so entries read apart can be put in one order. */
export interface PlacedEntry {
  ref: string;
  position: number;
  stored: number;
  entity: Entity;
}

const toPlaced = (r: SqlRow): PlacedEntry => ({
  ref: text(r.ref),
  position: Number(r.position),
  stored: Number(r.stored),
  entity: json<Entity>(r.entity),
});

/** The published entries `where` picks, each with its place. */
export const loadEntries = async (db: SqlDatabase, where: string, params: SqlValue[]): Promise<PlacedEntry[]> =>
  (await db.all(`SELECT rowid AS stored, ref, position, entity FROM entities ${where}`, params)).map(toPlaced);

/** Picks a project's layers, or the shared ones, through the index on `layer`: ";" is the character after ":". */
const LAYERS_OF = "layer >= ? || ':' AND layer < ? || ';'";

/** Everything published in a project's layers and the project itself, or in the shared layers. */
export const loadEntriesOf = (db: SqlDatabase, project: string): Promise<PlacedEntry[]> =>
  loadEntries(db, `WHERE ${LAYERS_OF}`, [project, project]);

/**
 * `loadEntriesOf`, never holding more than `atOnce` rows, which take several times the memory of their entries. Someone can
 * publish between two parts, so only for a result that is refused then: by its publish number, or by its digest when approving.
 */
export async function loadEntriesInParts(db: SqlDatabase, project: string, atOnce = 10_000): Promise<PlacedEntry[]> {
  const entries: PlacedEntry[] = [];
  let after: SqlValue[] = [`${project}:`, ""];
  for (;;) {
    const rows = await db.all(
      `SELECT rowid AS stored, layer, ref, position, entity FROM entities
       WHERE (layer, ref) > (?, ?) AND layer < ? || ';' ORDER BY layer, ref LIMIT ?`,
      [...after, project, atOnce],
    );
    for (const r of rows) entries.push(toPlaced(r));
    const last = rows.at(-1);
    if (!last || rows.length < atOnce) return entries;
    after = [text(last.layer), text(last.ref)];
  }
}

/** `lists` together as one workspace, in the order `loadWorkspace` would give. An entry may be in several. */
export const workspaceOf = (...lists: PlacedEntry[][]): Workspace =>
  toWorkspace(
    [...new Map(lists.flat().map((e) => [e.ref, e])).values()]
      .sort((a, b) => a.position - b.position || a.stored - b.stored)
      .map((e) => e.entity),
  );

/** The ids of all projects in order, and of everything with an entry in its layers: those, SHARED, and deleted projects that left some. */
export async function loadProjectIds(db: SqlDatabase): Promise<{ projects: string[]; layered: string[] }> {
  const [projects, layers] = await Promise.all([
    db.all("SELECT rowid AS stored, position, substr(ref, 9) AS id FROM entities WHERE ref GLOB 'project:*'"),
    // Jumps from one id's layers to the next id's, so it reads a few rows for each project however much they hold.
    db.all(`WITH RECURSIVE ids(id) AS (
              SELECT (SELECT substr(layer, 1, instr(layer, ':') - 1) FROM entities WHERE layer > '' ORDER BY layer LIMIT 1)
              UNION ALL
              SELECT (SELECT substr(layer, 1, instr(layer, ':') - 1) FROM entities WHERE layer >= ids.id || ';' ORDER BY layer LIMIT 1)
              FROM ids WHERE ids.id IS NOT NULL
            ) SELECT id FROM ids WHERE id IS NOT NULL`),
  ]);
  return {
    projects: inOrder(projects, (a, b) => Number(a.position) - Number(b.position)).map((r) => text(r.id)),
    layered: layers.map((r) => text(r.id)),
  };
}

/** The layer a `layer` column names. */
function scopeOf(layer: SqlValue | undefined): Scope {
  const [project = "", source = "", locale = ""] = text(layer).split(":");
  return { project, source, locale };
}

/** Which entries a removal deletes, without what they say, in the order `toEntities` has them. */
export async function loadRemoved(db: SqlDatabase, removed: RemovedScope[]): Promise<Pick<Change, "ref" | "scope">[]> {
  const places: Record<Entity["kind"], number> = { project: 0, rule: 1, dnt: 2, term: 3, readme: 4, marker: 5, inflection: 6 };
  const kindOf = (r: SqlRow): number => places[text(r.ref).split(":")[0] as Entity["kind"]];
  const rows: SqlRow[] = [];
  for (const project of new Set(removed.map((r) => r.project)))
    rows.push(...(await db.all(`SELECT rowid AS stored, position, ref, layer FROM entities WHERE ${LAYERS_OF}`, [project, project])));
  return inOrder(
    rows.filter((r) => kindOf(r) !== places.project),
    (a, b) => kindOf(a) - kindOf(b) || Number(a.position) - Number(b.position),
  ).flatMap((r) => {
    const scope = scopeOf(r.layer);
    return inRemoved(removed, scope) ? [{ ref: text(r.ref), scope }] : [];
  });
}

/** One published project, without loading the rest of the workspace. */
export async function loadProject(db: SqlDatabase, id: string): Promise<Project | null> {
  const [row] = await db.all("SELECT entity FROM entities WHERE ref = ?", [`project:${id}`]);
  const entity = row ? json<Entity>(row.entity) : null;
  return entity?.kind === "project" ? entity.value : null;
}

/** Every published project by id, without loading the glossaries. */
export async function loadProjects(db: SqlDatabase): Promise<Record<string, Project>> {
  const rows = await db.all("SELECT entity FROM entities WHERE ref GLOB 'project:*' ORDER BY position");
  return toWorkspace(rows.map((r) => json<Entity>(r.entity))).projects;
}

/** A draft with the version the database gave it: another one means the draft was stored again. */
export interface Draft extends Change {
  version: string;
}

/** The version of a draft someone has on screen. */
export type SeenDraft = Pick<Draft, "ref" | "version">;

const toDraft = (r: SqlRow): Draft => ({
  id: text(r.id),
  ref: text(r.ref),
  scope: json(r.scope),
  before: jsonOrNull(r.before),
  after: jsonOrNull(r.after),
  by: text(r.by),
  at: text(r.at),
  version: text(r.version),
});

/** Draft rows that have their rowid as `stored`, oldest first. Ones from one request keep its order, so new rules publish as they were written. */
export const oldestFirst = (rows: SqlRow[]): SqlRow[] =>
  inOrder(rows, (a, b) => (text(a.at) < text(b.at) ? -1 : text(a.at) > text(b.at) ? 1 : 0));

/** The rows of the drafts `where` picks, or of all of them, `oldestFirst`. */
export const loadDraftRows = async (db: SqlDatabase, where = "", params: SqlValue[] = []): Promise<SqlRow[]> =>
  oldestFirst(await db.all(`SELECT rowid AS stored, * FROM drafts ${where}`, params));

/** A draft with what orders it among drafts of the same `at`, for a reader who gets drafts in several answers. */
export type PlacedDraft = Draft & { stored: number };

export const toPlacedDraft = (r: SqlRow): PlacedDraft => ({ ...toDraft(r), stored: Number(r.stored) });

/** The drafts `where` picks, or all of them, oldest first. */
export const loadDrafts = async (db: SqlDatabase, where = "", params: SqlValue[] = []): Promise<Draft[]> =>
  (await loadDraftRows(db, where, params)).map(toDraft);

/** A draft without its text. `conflict`: someone published over it since it was drafted. */
export interface ListedDraft extends SeenDraft {
  scope: Scope;
  by: string;
  conflict: boolean;
}

/**
 * Every draft without its text, oldest first. Both texts compared were written by `JSON.stringify`, so the database finds
 * the conflicts `findConflicts` does, and no text leaves it.
 */
export async function loadDraftList(db: SqlDatabase): Promise<ListedDraft[]> {
  const rows = await db.all(
    `SELECT d.rowid AS stored, d.ref, d.version, d.layer, d.by, d.at, d.before IS NOT e.entity AS conflict
     FROM drafts AS d LEFT JOIN entities AS e ON e.ref = d.ref`,
  );
  return oldestFirst(rows).map((r) => ({
    ref: text(r.ref),
    version: text(r.version),
    scope: scopeOf(r.layer),
    by: text(r.by),
    conflict: Number(r.conflict) === 1,
  }));
}

/** The drafts of the entries `refs` names. */
export const loadDraftsOf = (db: SqlDatabase, refs: string[]): Promise<Draft[]> =>
  loadDrafts(db, "WHERE ref IN (SELECT value FROM json_each(?))", [JSON.stringify(refs)]);

/**
 * The entries `refs` names and every on and off marker in the layers `markersIn` (scope keys), as published and as drafted.
 * A marker counts when either version of it is in one of those layers, and then both are loaded.
 */
export async function loadRelated(
  db: SqlDatabase,
  refs: string[],
  markersIn: string[],
): Promise<{ published: Workspace; drafts: Draft[] }> {
  const markers = (table: string) => `SELECT ref FROM ${table} WHERE layer IN (SELECT value FROM json_each(?)) AND ref GLOB 'marker:*'`;
  // The refs go in as one JSON parameter, so thousands of them stay within D1's 100 parameters.
  const related = `WHERE ref IN (SELECT value FROM json_each(?) UNION ${markers("entities")} UNION ${markers("drafts")})`;
  const layers = JSON.stringify(markersIn);
  const params = [JSON.stringify(refs), layers, layers];
  const [published, drafts] = await Promise.all([loadWorkspace(db, related, params), loadDrafts(db, related, params)]);
  return { published, drafts };
}

const VIEWED = `SELECT ref FROM entities WHERE ref GLOB 'project:*'
  UNION ALL SELECT ref FROM drafts WHERE ref GLOB 'project:*'
  UNION ALL SELECT e.ref FROM json_each(?) AS p JOIN entities AS e ON e.layer >= p.value || ':' AND e.layer < p.value || ';'
  UNION ALL SELECT d.ref FROM json_each(?) AS p JOIN drafts AS d ON d.layer >= p.value || ':' AND d.layer < p.value || ';'`;

/**
 * Every project's record, and what's in the layers of `projects`, each entry as published and as drafted: a draft can be
 * in another layer than the entry it changes, and then both come.
 */
export async function loadView(db: SqlDatabase, projects: string[]): Promise<{ published: Workspace; drafts: Draft[] }> {
  const where = `WHERE ref IN (${VIEWED})`;
  const params = [JSON.stringify(projects), JSON.stringify(projects)];
  const [published, drafts] = await Promise.all([loadWorkspace(db, where, params), loadDrafts(db, where, params)]);
  return { published, drafts };
}

export const saveDraft = (c: Change): SqlStatement => ({
  sql: `INSERT INTO drafts (ref, id, scope, before, after, by, at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ref) DO UPDATE SET id = excluded.id, scope = excluded.scope, before = excluded.before, after = excluded.after, by = excluded.by, at = excluded.at`,
  params: [c.ref, c.id, JSON.stringify(c.scope), c.before && JSON.stringify(c.before), c.after && JSON.stringify(c.after), c.by, c.at],
});

/** The database's message when `sameVersions` fails; no other write leaves this column empty. */
export const DRAFTS_CHANGED = "NOT NULL constraint failed: drafts.version";

/**
 * Fails the whole batch when one of `seen` was stored again since, or, unless `mayBeGone`, is no longer there.
 * A null version says there was no draft, so one that is there now fails it too.
 */
const sameVersions = (seen: { ref: string; version: string | null }[], mayBeGone = false): SqlStatement => ({
  // shortcut: one JSON parameter, so past about 30,000 drafts it could pass D1's 2 MB; batch it then.
  // A draft without a version breaks NOT NULL, which stops the batch. Its scope is JSON, because `layer` is worked out first.
  sql: `INSERT INTO drafts (ref, id, scope, by, at, version) SELECT 'changed', '', '{}', '', '', NULL WHERE EXISTS (
          SELECT 1 FROM json_each(?) AS seen ${mayBeGone ? "" : "LEFT"} JOIN drafts ON drafts.ref = (seen.value ->> 0)
          WHERE drafts.version IS NOT (seen.value ->> 1))`,
  params: [JSON.stringify(seen.map(({ ref, version }) => [ref, version]))],
});

/** Deletes the drafts someone saw, or fails the whole batch as `sameVersions` does. */
export const takeDrafts = (seen: SeenDraft[], { mayBeGone }: { mayBeGone: boolean }): SqlStatement[] => [
  sameVersions(seen, mayBeGone),
  { sql: "DELETE FROM drafts WHERE ref IN (SELECT value FROM json_each(?))", params: [JSON.stringify(seen.map((s) => s.ref))] },
];

/** Fails the whole batch unless each of `refs` still has the draft it has in `drafts`, or still has none. */
export function draftsAsRead(refs: Iterable<string>, drafts: Draft[]): SqlStatement {
  const versions = new Map(drafts.map((d) => [d.ref, d.version]));
  return sameVersions([...refs].map((ref) => ({ ref, version: versions.get(ref) ?? null })));
}

/**
 * How much all drafts together may take, not counting versions. Publishing all of them at once holds them all, a Worker has
 * 128 MB for everything, and D1 takes at most 2 MB in the one value that names each one and its version.
 */
export const MAX_DRAFT_BYTES = 10_000_000;

const DRAFT_BYTES = ["ref", "id", "scope", "before", "after", "by", "at"]
  .map((column) => `COALESCE(LENGTH(CAST(${column} AS BLOB)), 0)`)
  .join(" + ");

export const draftBytes = async (db: SqlDatabase): Promise<number> =>
  Number((await db.all(`SELECT COALESCE(SUM(${DRAFT_BYTES}), 0) AS bytes FROM drafts`))[0]?.bytes);

/** What the database's message names when `writeDrafts` fails for lack of room; no other write leaves this column empty. */
export const NO_DRAFT_ROOM = "drafts.id";

/**
 * Saves each ref's draft, or drops it without one. Unless this makes the drafts smaller, the whole batch fails when they'd
 * take more than MAX_DRAFT_BYTES. It counts inside the batch, so two saves at once can't pass the limit together.
 */
export function writeDrafts(drafts: [ref: string, draft: Change | undefined][]): SqlStatement[] {
  const saves = drafts.flatMap(([, draft]) => (draft ? [saveDraft(draft)] : []));
  const encoder = new TextEncoder();
  const bytes = saves.flatMap((s) => s.params ?? []).reduce<number>((sum, p) => sum + encoder.encode(String(p ?? "")).length, 0);
  return [
    {
      // A draft without an id breaks NOT NULL, which stops the batch.
      sql: `INSERT INTO drafts (ref) SELECT 'full' FROM (
              SELECT COALESCE(SUM(${DRAFT_BYTES}), 0) AS stored,
                COALESCE(SUM(CASE WHEN ref IN (SELECT value FROM json_each(?)) THEN ${DRAFT_BYTES} END), 0) AS replaced
              FROM drafts
            ) WHERE ? > replaced AND stored - replaced + ? > ?`,
      params: [JSON.stringify(drafts.map(([ref]) => ref)), bytes, bytes, MAX_DRAFT_BYTES],
    },
    ...drafts.flatMap(([ref, draft]) => (draft ? [] : [{ sql: "DELETE FROM drafts WHERE ref = ?", params: [ref] }])),
    ...saves,
  ];
}

/**
 * Writes the changes of publish `number`, in order. An edited entry keeps its place and a new one goes last: a publish has
 * far fewer than a million changes (`MAX_DRAFT_BYTES`), so these positions are above every earlier publish's without looking for the highest.
 */
export const publishEntities = (changes: Change[], number: number): SqlStatement[] =>
  changes.map((c, i) =>
    c.after === null
      ? { sql: "DELETE FROM entities WHERE ref = ?", params: [c.ref] }
      : {
          sql: "INSERT INTO entities (ref, position, entity) VALUES (?, ?, ?) ON CONFLICT(ref) DO UPDATE SET entity = excluded.entity",
          params: [c.ref, number * 1_000_000 + i, JSON.stringify(c.after)],
        },
  );

export async function loadReleases(db: SqlDatabase, source?: { project: string; source: string }): Promise<StoredRelease[]> {
  const rows =
    source === undefined
      ? await db.all("SELECT * FROM releases ORDER BY project, source, number")
      : await db.all("SELECT * FROM releases WHERE project = ? AND source = ? ORDER BY number", [source.project, source.source]);
  return rows.map((r) => ({
    project: text(r.project),
    source: text(r.source),
    number: Number(r.number),
    locales: json<string[]>(r.locales),
    dropped: json<string[]>(r.dropped),
    note: text(r.note),
    by: text(r.by),
    at: text(r.at),
    snapshot: text(r.snapshot),
  }));
}

/** The number of the last release of each content source in `projects`, 0 for one without any. */
export async function lastReleases(db: SqlDatabase, projects: string[]): Promise<(source: { project: string; source: string }) => number> {
  if (projects.length === 0) return () => 0;
  const rows = await db.all(
    "SELECT project, source, MAX(number) AS number FROM releases WHERE project IN (SELECT value FROM json_each(?)) GROUP BY project, source",
    [JSON.stringify([...new Set(projects)])],
  );
  const last = new Map(rows.map((r) => [`${text(r.project)}/${text(r.source)}`, Number(r.number)]));
  return ({ project, source }) => last.get(`${project}/${source}`) ?? 0;
}

/** The release a content source serves: `asked`, else its pin, else its latest. `number` is null for the latest. */
export async function loadServedRelease(
  db: SqlDatabase,
  source: { project: string; source: string },
  asked?: number,
): Promise<{ number: number | null; release: StoredRelease | undefined }> {
  // The pin first: a publish can move it to a release that a list read earlier doesn't have.
  const [delivery] = await loadSourceDelivery(db, source);
  const number = asked ?? delivery?.pin ?? null;
  const releases = await loadReleases(db, source);
  return { number, release: number === null ? releases.at(-1) : releases.find((r) => r.number === number) };
}

export const insertRelease = (r: StoredRelease): SqlStatement => ({
  sql: "INSERT INTO releases (project, source, number, locales, dropped, note, by, at, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  params: [r.project, r.source, r.number, JSON.stringify(r.locales), JSON.stringify(r.dropped), r.note, r.by, r.at, r.snapshot],
});

const toPerson = (r: SqlRow): Person => ({ email: text(r.email), name: text(r.name), grants: json(r.grants) });

export const loadPeople = async (db: SqlDatabase): Promise<Person[]> => (await db.all("SELECT * FROM people ORDER BY name")).map(toPerson);

export async function loadPerson(db: SqlDatabase, email: string): Promise<Person | null> {
  const [row] = await db.all("SELECT * FROM people WHERE email = ?", [email]);
  return row ? toPerson(row) : null;
}

export const savePerson = (p: Person): SqlStatement => ({
  sql: "INSERT INTO people (email, name, grants) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET name = excluded.name, grants = excluded.grants",
  params: [p.email, p.name, JSON.stringify(p.grants)],
});

export async function loadSourceDelivery(db: SqlDatabase, source?: { project: string; source: string }): Promise<SourceDelivery[]> {
  const rows =
    source === undefined
      ? await db.all("SELECT * FROM source_delivery ORDER BY project, source")
      : await db.all("SELECT * FROM source_delivery WHERE project = ? AND source = ?", [source.project, source.source]);
  return rows.map((r) => ({
    project: text(r.project),
    source: text(r.source),
    pin: numberOrNull(r.pin),
    fetchedAt: textOrNull(r.fetched_at),
    fetchedRelease: numberOrNull(r.fetched_release),
  }));
}

const toServiceAccount = (r: SqlRow): ServiceAccount => ({
  id: text(r.id),
  name: text(r.name),
  grants: json(r.grants),
  disabled: Number(r.disabled) === 1,
});

export const loadServiceAccounts = async (db: SqlDatabase): Promise<ServiceAccount[]> =>
  (await db.all("SELECT * FROM service_accounts ORDER BY name, id")).map(toServiceAccount);

export async function loadServiceAccount(db: SqlDatabase, by: { id: string }): Promise<ServiceAccount | null> {
  const [row] = await db.all("SELECT * FROM service_accounts WHERE id = ?", [by.id]);
  return row ? toServiceAccount(row) : null;
}

export const insertServiceAccount = (a: ServiceAccount): SqlStatement => ({
  sql: "INSERT INTO service_accounts (id, name, grants, disabled) VALUES (?, ?, ?, ?)",
  params: [a.id, a.name, JSON.stringify(a.grants), a.disabled ? 1 : 0],
});

export const updateServiceAccount = (a: ServiceAccount): SqlStatement => ({
  sql: "UPDATE service_accounts SET name = ?, grants = ?, disabled = ? WHERE id = ?",
  params: [a.name, JSON.stringify(a.grants), a.disabled ? 1 : 0, a.id],
});

const toCredential = (r: SqlRow): Credential => ({
  id: text(r.id),
  account: text(r.account),
  kind: text(r.kind) === "identity" ? "identity" : "key",
  name: text(r.name),
  subject: textOrNull(r.subject),
  createdAt: text(r.created_at),
  createdBy: text(r.created_by),
  lastUsedAt: textOrNull(r.last_used_at),
  expiresAt: textOrNull(r.expires_at),
  revokedAt: textOrNull(r.revoked_at),
});

/** Every credential's details, never a key's hash. */
export const loadCredentials = async (db: SqlDatabase, by?: { id: string }): Promise<Credential[]> =>
  (by === undefined
    ? await db.all("SELECT * FROM credentials ORDER BY created_at, id")
    : await db.all("SELECT * FROM credentials WHERE id = ?", [by.id])
  ).map(toCredential);

/** A key by its SHA-256, or the unrevoked identity linking `subject`, with its account. */
export async function loadCaller(
  db: SqlDatabase,
  by: { secretHash: string } | { subject: string },
): Promise<{ account: ServiceAccount; credential: Credential } | null> {
  const [row] =
    "secretHash" in by
      ? await db.all("SELECT * FROM credentials WHERE kind = 'key' AND secret_hash = ?", [by.secretHash])
      : await db.all("SELECT * FROM credentials WHERE kind = 'identity' AND subject = ? AND revoked_at IS NULL", [by.subject]);
  const account = row ? await loadServiceAccount(db, { id: text(row.account) }) : null;
  return row && account ? { account, credential: toCredential(row) } : null;
}

export const insertCredential = (c: Credential, secretHash: string | null): SqlStatement => ({
  sql: `INSERT INTO credentials (id, account, kind, name, secret_hash, subject, created_at, created_by, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  params: [c.id, c.account, c.kind, c.name, secretHash, c.subject, c.createdAt, c.createdBy, c.expiresAt],
});

export const revokeCredential = (id: string, at: string, by: string): SqlStatement => ({
  sql: "UPDATE credentials SET revoked_at = ?, revoked_by = ? WHERE id = ?",
  params: [at, by, id],
});

/** Records a use unless one after `staleBefore` already was, so calls arriving together write once. */
export const touchCredential = (id: string, at: string, staleBefore: string): SqlStatement => ({
  sql: "UPDATE credentials SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)",
  params: [at, id, staleBefore],
});

/** Deleted sources of every project, or only of `projects`. */
export const loadRetiredSources = async (db: SqlDatabase, projects?: string[]): Promise<RetiredSource[]> =>
  (projects === undefined
    ? await db.all("SELECT * FROM retired_sources ORDER BY project, source")
    : await db.all("SELECT * FROM retired_sources WHERE project IN (SELECT value FROM json_each(?))", [JSON.stringify(projects)])
  ).map((r) => ({ project: text(r.project), source: text(r.source) }));

export const retireSource = (r: RetiredSource): SqlStatement => ({
  sql: "INSERT INTO retired_sources (project, source) VALUES (?, ?) ON CONFLICT(project, source) DO NOTHING",
  params: [r.project, r.source],
});

export async function lastPublish(db: SqlDatabase): Promise<number> {
  const [row] = await db.all("SELECT COALESCE(MAX(number), 0) AS number FROM publishes");
  return Number(row?.number ?? 0);
}

export const insertPublish = (number: number): SqlStatement => ({ sql: "INSERT INTO publishes (number) VALUES (?)", params: [number] });

/** Whether a write lost to another publish, which took the same publish or release number. */
export const lostToPublish = (error: string): boolean => /UNIQUE constraint failed: (publishes|releases)\./.test(error);

/** Fails the write, as `lostToPublish` tells, when a publish landed after `number` was read, so checks made against what was published still hold. */
export const noPublishSince = (number: number): SqlStatement => ({
  sql: "INSERT INTO publishes (number) SELECT MAX(number) FROM publishes HAVING MAX(number) > ?",
  params: [number],
});

export const toReview = (r: SqlRow): ReviewFlag => ({
  ref: text(r.ref),
  reason: text(r.reason) === "unmatched" ? "unmatched" : "changed",
  at: text(r.at),
});

export const loadReviews = async (db: SqlDatabase): Promise<ReviewFlag[]> =>
  (await db.all("SELECT * FROM reviews ORDER BY at, ref")).map(toReview);

export const raiseReview = (r: ReviewFlag): SqlStatement => ({
  sql: "INSERT INTO reviews (ref, reason, at) VALUES (?, ?, ?) ON CONFLICT(ref) DO UPDATE SET reason = excluded.reason, at = excluded.at",
  params: [r.ref, r.reason, r.at],
});

export const clearReview = (ref: string): SqlStatement => ({ sql: "DELETE FROM reviews WHERE ref = ?", params: [ref] });

const toRequest = (r: SqlRow): Omit<ApprovalRequest, "changes"> => ({
  id: text(r.id),
  by: text(r.by),
  at: text(r.at),
  note: text(r.note),
  status: text(r.status) as ApprovalRequest["status"],
  settledBy: textOrNull(r.settled_by),
  settledAt: textOrNull(r.settled_at),
  comment: text(r.comment),
  preview: text(r.preview),
});

/** One request with its changes. */
export async function loadRequest(db: SqlDatabase, id: string): Promise<ApprovalRequest | null> {
  const [row] = await db.all("SELECT * FROM requests WHERE id = ?", [id]);
  return row ? { ...toRequest(row), changes: json(row.changes) } : null;
}

/** `summarizeChanges` in SQL. A project's value has no scope, but its change has the same one. */
const SUMMARY_FROM_CHANGES = `(
  SELECT json_object('changeCount', json_array_length(requests.changes), 'scopes', json_group_array(json(scope))) FROM (
    SELECT DISTINCT s.value AS scope FROM json_each(requests.changes) AS c,
      json_each(json_array(c.value -> '$.scope', c.value -> '$.before.value.scope', c.value -> '$.after.value.scope')) AS s
    WHERE s.value IS NOT NULL))`;

/**
 * Every pending request and the 200 newest, without their changes: a result with those could pass D1's 50 MB. A request
 * stored before summaries were gets its own here until it's settled; nothing reads a settled one's.
 */
export async function loadRequests(db: SqlDatabase): Promise<RequestSummary[]> {
  const rows = await db.all(
    `SELECT id, by, at, note, status, settled_by, settled_at, comment, preview,
       CASE WHEN summary IS NULL AND status = 'pending' THEN ${SUMMARY_FROM_CHANGES} ELSE summary END AS summary FROM requests
     WHERE status = 'pending' OR id IN (SELECT id FROM requests ORDER BY at DESC LIMIT 200) ORDER BY at DESC`,
  );
  return rows.map((row) => ({
    ...toRequest(row),
    ...(jsonOrNull<ReturnType<typeof summarizeChanges>>(row.summary) ?? summarizeChanges([])),
  }));
}

export const saveRequest = (r: ApprovalRequest): SqlStatement => ({
  sql: `INSERT INTO requests (id, by, at, note, changes, status, settled_by, settled_at, comment, preview, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, settled_by = excluded.settled_by, settled_at = excluded.settled_at, comment = excluded.comment`,
  params: [
    r.id,
    r.by,
    r.at,
    r.note,
    JSON.stringify(r.changes),
    r.status,
    r.settledBy,
    r.settledAt,
    r.comment,
    r.preview,
    JSON.stringify(summarizeChanges(r.changes)),
  ],
});

export const loadEvents = async (db: SqlDatabase): Promise<ActivityEvent[]> =>
  (await db.all("SELECT * FROM events ORDER BY at DESC, rowid DESC LIMIT 200")).map((r) => ({
    id: text(r.id),
    at: text(r.at),
    by: text(r.by),
    type: text(r.type) as ActivityEvent["type"],
    title: text(r.title),
    detail: text(r.detail),
    requestId: textOrNull(r.request_id),
    credential: textOrNull(r.credential),
  }));

/** With `when`, the event is only recorded if that condition holds inside the same write. */
export const insertEvent = (e: ActivityEvent, when?: SqlStatement): SqlStatement => ({
  sql: `INSERT INTO events (id, at, by, type, title, detail, request_id, credential) ${when ? `SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${when.sql}` : "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"}`,
  params: [e.id, e.at, e.by, e.type, e.title, e.detail, e.requestId, e.credential, ...(when?.params ?? [])],
});

export const loadModelSettings = async (db: SqlDatabase): Promise<LayerModelSettings[]> =>
  (await db.all("SELECT * FROM model_settings ORDER BY project, source, locale")).map((r) => ({
    scope: { project: text(r.project), source: text(r.source), locale: text(r.locale) },
    settings: json(r.settings),
    revision: Number(r.revision),
  }));

export async function lastModelSettingChange(db: SqlDatabase): Promise<number> {
  const [row] = await db.all("SELECT COALESCE(MAX(number), 0) AS number FROM model_setting_changes");
  return Number(row?.number ?? 0);
}

/** Takes the next settings change number. Fails the write when another publish landed after `publish` was read. */
export const insertModelSettingChange = (number: number, publish: number): SqlStatement => ({
  sql: "INSERT INTO model_setting_changes (number, publish) VALUES (?, (SELECT ? WHERE (SELECT COALESCE(MAX(number), 0) FROM publishes) = ?))",
  params: [number, publish, publish],
});

export const saveModelSettings = (r: LayerModelSettings): SqlStatement => ({
  sql: `INSERT INTO model_settings (project, source, locale, settings, revision) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(project, source, locale) DO UPDATE SET settings = excluded.settings, revision = excluded.revision`,
  params: [r.scope.project, r.scope.source, r.scope.locale, JSON.stringify(r.settings), r.revision],
});

export const deleteModelSettings = (s: Scope): SqlStatement => ({
  sql: "DELETE FROM model_settings WHERE project = ? AND source = ? AND locale = ?",
  params: [s.project, s.source, s.locale],
});

/**
 * SQL that's true when the layer named by three SQL expressions lies in a removed scope, matching `inRemoved`. The
 * scopes go in as one JSON parameter, so a statement stays far below D1's 100 parameters however much it removes.
 */
export const withinRemoved = (project: string, source: string, locale: string): string =>
  `EXISTS (SELECT 1 FROM json_each(?) AS r WHERE json_extract(r.value, '$.project') = ${project}
    AND json_extract(r.value, '$.source') IN ('*', ${source}) AND json_extract(r.value, '$.locale') IN ('*', ${locale}))`;

/** Drops the settings stored inside what a publish removes, so settings never outlive the project, source or locale they're for. */
export const deleteModelSettingsOf = (removed: RemovedScope[]): SqlStatement => ({
  sql: `DELETE FROM model_settings WHERE ${withinRemoved("project", "source", "locale")}`,
  params: [JSON.stringify(removed)],
});

export const loadModelPrices = async (db: SqlDatabase): Promise<(StoredPrice & { updatedAt: string })[]> =>
  (await db.all("SELECT model, source, price, updated_at FROM model_prices")).map((r) => ({
    model: text(r.model),
    source: text(r.source),
    price: json(r.price),
    updatedAt: text(r.updated_at),
  }));

/** One statement and one JSON parameter however many prices, to stay within D1's limits on both. */
export const saveModelPrices = (prices: StoredPrice[], at: number): SqlStatement => ({
  sql: `INSERT INTO model_prices (model, source, price, updated_at)
        SELECT json_extract(p.value, '$.model'), json_extract(p.value, '$.source'), json_extract(p.value, '$.price'), ? FROM json_each(?) AS p WHERE true
        ON CONFLICT(model, source) DO UPDATE SET price = excluded.price, updated_at = excluded.updated_at`,
  params: [new Date(at).toISOString(), JSON.stringify(prices)],
});

export const deleteModelPrice = (model: string, source: string): SqlStatement => ({
  sql: "DELETE FROM model_prices WHERE model = ? AND source = ?",
  params: [model, source],
});

/**
 * Whether this caller does the refresh: one statement, so of two at the same moment only one gets it. With
 * `startedBefore` it needn't be due, only the last one started by then.
 */
export const claimPriceRefresh = async (
  db: SqlDatabase,
  { asked, now, next, startedBefore }: { asked: string; now: number; next: number; startedBefore?: number | undefined },
): Promise<boolean> =>
  (
    await db.all(
      `INSERT INTO model_price_refreshes (asked, started_at, next_at) VALUES (?, ?, ?)
       ON CONFLICT(asked) DO UPDATE SET started_at = excluded.started_at, next_at = excluded.next_at
       WHERE model_price_refreshes.next_at <= excluded.started_at OR model_price_refreshes.started_at <= ? RETURNING asked`,
      [
        asked,
        new Date(now).toISOString(),
        new Date(next).toISOString(),
        startedBefore === undefined ? null : new Date(startedBefore).toISOString(),
      ],
    )
  ).length > 0;

/** When the last refresh started and the next is due, in milliseconds. */
export async function loadPriceRefresh(db: SqlDatabase, asked: string): Promise<{ started: number; next: number } | undefined> {
  const [row] = await db.all("SELECT started_at, next_at FROM model_price_refreshes WHERE asked = ?", [asked]);
  return row && { started: Date.parse(text(row.started_at)), next: Date.parse(text(row.next_at)) };
}

export const finishPriceRefresh = ({ asked, next }: { asked: string; next: number }): SqlStatement => ({
  sql: "UPDATE model_price_refreshes SET next_at = ? WHERE asked = ?",
  params: [new Date(next).toISOString(), asked],
});

/** A request that has an `Idempotency-Key`: until `expiresAt` it runs alone, and once it has an `answer`, retries get that. */
export interface StoredReplay {
  /** A hash of the service account, the operation and the key. */
  id: string;
  /** A hash of the key and what the request asked for. */
  fingerprint: string;
  requestId: string;
  project: string;
  source: string;
  /** The whole `TranslationResult` as JSON; null while the request runs, and empty when it was too large or found no room. */
  answer: string | null;
  expiresAt: number;
}

export async function loadReplay(db: SqlDatabase, id: string, now: number): Promise<StoredReplay | undefined> {
  const [row] = await db.all("SELECT * FROM translation_replays WHERE id = ? AND expires_at > ?", [id, new Date(now).toISOString()]);
  return (
    row && {
      id: text(row.id),
      fingerprint: text(row.fingerprint),
      requestId: text(row.request_id),
      project: text(row.project),
      source: text(row.source),
      answer: textOrNull(row.answer),
      expiresAt: Date.parse(text(row.expires_at)),
    }
  );
}

/** Whether this request gets the key: one statement, so of several at the same moment only one does. */
export const claimReplay = async (db: SqlDatabase, r: Omit<StoredReplay, "answer">, now: number): Promise<boolean> =>
  (
    await db.all(
      `INSERT INTO translation_replays (id, fingerprint, request_id, project, source, answer, expires_at) VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint, request_id = excluded.request_id, project = excluded.project,
         source = excluded.source, answer = NULL, bytes = 0, expires_at = excluded.expires_at
       WHERE translation_replays.expires_at <= ? RETURNING id`,
      [r.id, r.fingerprint, r.requestId, r.project, r.source, new Date(r.expiresAt).toISOString(), new Date(now).toISOString()],
    )
  ).length > 0;

/**
 * Keeps an answer of `bytes`, or an empty one when all that haven't expired would then have more than `most`: false. One statement
 * counts and writes, so saves at the same moment can't pass `most` together. Does nothing once another request has the key.
 */
export async function saveReplay(
  db: SqlDatabase,
  r: Pick<StoredReplay, "id" | "requestId" | "expiresAt"> & { answer: string; bytes: number },
  most: number,
  now: number,
): Promise<boolean> {
  const saved = await db.all(
    `UPDATE translation_replays SET answer = CASE WHEN room.fits THEN ? ELSE '' END, bytes = CASE WHEN room.fits THEN ? ELSE 0 END,
       expires_at = ?
     FROM (SELECT COALESCE(SUM(bytes), 0) + ? <= ? AS fits FROM translation_replays WHERE expires_at > ?) AS room
     WHERE id = ? AND request_id = ? RETURNING bytes`,
    [r.answer, r.bytes, new Date(r.expiresAt).toISOString(), r.bytes, most, new Date(now).toISOString(), r.id, r.requestId],
  );
  return saved.every((row) => row.bytes === r.bytes);
}

export const freeReplay = (id: string, requestId: string): SqlStatement => ({
  sql: "DELETE FROM translation_replays WHERE id = ? AND request_id = ? AND answer IS NULL",
  params: [id, requestId],
});

/**
 * Deletes a few expired rows: more than one per write, so they can't pile up, and never many at once. The newest go first: expired
 * answers don't count in `saveReplay`, so large ones would fill the database while older, small ones are being deleted.
 */
export const sweepReplays = (now: number): SqlStatement => ({
  sql: `DELETE FROM translation_replays
        WHERE id IN (SELECT id FROM translation_replays WHERE expires_at <= ? ORDER BY expires_at DESC LIMIT 10)`,
  params: [new Date(now).toISOString()],
});
