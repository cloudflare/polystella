import { type Entity, applyChanges } from "../changes.js";
import { compareText } from "../collate.js";
import { type LayerMark, type Marks, NO_DRAFTS, markFrom, markOf } from "../marks.js";
import { entryKey } from "../merge.js";
import { missingPart } from "../missing-part.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type ListKind,
  type Person,
  type Project,
  SHARED,
  type Scope,
  type Workspace,
  canPublish,
  scopeKey,
  scopeOfKey,
  sourceLocaleOf,
  sourceLocales,
} from "../model.js";
import type { ReviewFlag } from "../reviews.js";
import { HttpError } from "./parse.js";
import { refusal } from "./refusals.js";
import type { SqlDatabase, SqlRow, SqlValue } from "./sql.js";
import {
  type PlacedDraft,
  lastPublish,
  loadDraftRows,
  loadDrafts,
  loadEntries,
  loadRetiredSources,
  oldestFirst,
  toPlacedDraft,
  toReview,
  workspaceOf,
} from "./store.js";

/**
 * What `GET /api/glossary` answers: the published entries and drafts of the layers asked for, with a mark for each of them.
 * Entries go by `position`, drafts by `at` and then `stored`, also across answers. An entry whose draft is in another layer
 * comes with both.
 */
export interface LayerGlossary extends Marks {
  entries: { position: number; entity: Entity }[];
  drafts: PlacedDraft[];
  /** The review flags on the published entries of these layers. */
  reviews: ReviewFlag[];
  /** What the person who asked may do in each layer. A write checks it again. */
  access: Record<string, { publish: boolean }>;
  /** The names of the people who made `drafts`, by email. Without service accounts, and people who aren't known any more. */
  people: Record<string, string>;
}

/** What `GET /api/glossary/same` answers, in the order of a `LayerGlossary`. It covers no whole layer, so it has no marks. */
export type SameText = Pick<LayerGlossary, "publish" | "entries" | "drafts">;

/** A content source with the languages it is configured with. They don't say what the person who asks may do. */
export interface SourceSummary {
  id: string;
  name: string;
  /** Its own, or its project's. */
  locales: string[];
  /** Its own, or its project's. Unset when neither has one. */
  sourceLocale?: string | undefined;
}

/** What `GET /api/workspace` answers: what every screen of the workspace starts with, with the drafts of projects applied. */
export interface WorkspaceSummary extends Marks {
  me: { email: string; name: string; admin: boolean };
  projects: (Omit<Project, "sources"> & { sources: SourceSummary[] })[];
  /** The content sources with entries of their own, as project:source, with the drafts applied. */
  sourcesWithEntries: string[];
}

const TRIES = 3;
/** A publish takes a moment, and three tries in a row met one. */
const RETRY_AFTER_SECONDS = 2;
const publishingNow = (): HttpError =>
  refusal("PUBLISHING_NOW", "People are publishing right now, so this kept changing while it was read. Try again.", RETRY_AFTER_SECONDS);

/**
 * Runs `read` until no publish lands while it does. After a few tries it gives the last answer as `torn`, under the number from
 * before it, so whoever compares numbers later loads it again.
 */
export async function atOnePublish<T>(db: SqlDatabase, read: () => Promise<T>): Promise<{ publish: number; value: T; torn: boolean }> {
  for (let tries = 1; ; tries++) {
    const publish = await lastPublish(db);
    let value: T;
    try {
      value = await read();
    } catch (error) {
      // What isn't there may only have moved from the drafts to the published entries between two reads.
      const notFound = error instanceof HttpError && error.status === 404;
      if (!notFound || (await lastPublish(db)) === publish) throw error;
      if (tries === TRIES) throw publishingNow();
      continue;
    }
    const torn = (await lastPublish(db)) !== publish;
    if (!torn || tries === TRIES) return { publish, value, torn };
  }
}

async function wholeAtOnePublish<T>(db: SqlDatabase, read: () => Promise<T>): Promise<{ publish: number; value: T }> {
  const { torn, ...answer } = await atOnePublish(db, read);
  if (torn) throw publishingNow();
  return answer;
}

const IN_LIST = "IN (SELECT value FROM json_each(?))";
const inside = (layer: string, prefix: string): string => `${layer} >= ${prefix} || ':' AND ${layer} < ${prefix} || ';'`;

// The sum `markOf` makes, digit by digit because SQLite can't read hex text. `drafts.version` is always lower case.
const VERSION_SUM = `SUM(CASE d.version WHEN '' THEN 0 ELSE ${Array.from(
  { length: 8 },
  (_, i) => `(instr('0123456789abcdef', substr(d.version, ${i + 1}, 1)) - 1) * ${16 ** (7 - i)}`,
).join(" + ")} END)`;

/**
 * The marks of `layers`, for what a save answers. Without `moved` and `flags`: finding those means reading every draft, flag or entry
 * in these layers. The next overview tells.
 */
export async function marksOf(db: SqlDatabase, layers: string[]): Promise<Marks> {
  const [publish, rows] = await Promise.all([
    lastPublish(db),
    db.all(`SELECT d.layer, COUNT(*) AS drafts, ${VERSION_SUM} AS sum FROM drafts AS d WHERE d.layer ${IN_LIST} GROUP BY d.layer`, [
      JSON.stringify(layers),
    ]),
  ]);
  const found = new Map(rows.map((r) => [String(r.layer), { drafts: Number(r.drafts), mark: markFrom(Number(r.drafts), Number(r.sum)) }]));
  return { publish, layers: Object.fromEntries(layers.map((layer) => [layer, found.get(layer) ?? NO_DRAFTS])) };
}

// Every content source as project:source, with the drafts applied.
const EVERY_SOURCE = `SELECT DISTINCT (p.project ->> '$.value.id') || ':' || (s.value ->> '$.id') AS source FROM (
    SELECT entity AS project FROM entities AS e WHERE ref GLOB 'project:*' AND NOT EXISTS (SELECT 1 FROM drafts AS d WHERE d.ref = e.ref)
    UNION ALL SELECT after FROM drafts WHERE ref GLOB 'project:*' AND after IS NOT NULL
  ) AS p, json_each(p.project, '$.value.sources') AS s`;

/** Those of `sources`, a query, that have entries of their own with the drafts applied. */
const withEntries = (sources: string): string => `SELECT k.source FROM (${sources}) AS k
  WHERE EXISTS (SELECT 1 FROM drafts AS d WHERE ${inside("d.layer", "k.source")} AND d.after IS NOT NULL)
    OR EXISTS (SELECT 1 FROM entities AS e WHERE ${inside("e.layer", "k.source")} AND NOT EXISTS (
      SELECT 1 FROM drafts AS d WHERE d.ref = e.ref AND (d.after IS NULL OR NOT (${inside("d.layer", "k.source")}))))`;

/** Which of these content sources, each as project:source, have entries of their own with the drafts applied. */
export async function sourcesWithEntries(db: SqlDatabase, sources: string[]): Promise<string[]> {
  const rows = await db.all(withEntries("SELECT value AS source FROM json_each(?)"), [JSON.stringify(sources)]);
  return rows.map((r) => String(r.source));
}

const PROJECTS = "WHERE ref GLOB 'project:*'";
// Projects and inflection rules, which every screen of today's web app needs. Their refs start with their kind.
const EVERY_SCREEN = `${PROJECTS} OR ref GLOB 'inflection:*'`;

// The marks of every layer that has any drafts, a moved draft's published entry or a review flag, the drafts `where` picks, and the
// content sources with entries. One statement, so no save falls in between: even a draft saved and discarded again would leave a new
// list under a mark that is current. D1 allows five parts in a UNION. CROSS JOIN reads the flags first, as there are few.
const drafted = (where: string): string => `SELECT 'mark' AS part, d.layer AS name, json_object('drafts', COUNT(*), 'sum', ${VERSION_SUM},
      'moved', json_group_array(json_array(e.layer, d.version)) FILTER (WHERE e.layer <> d.layer)) AS value
    FROM drafts AS d LEFT JOIN entities AS e ON e.ref = d.ref GROUP BY d.layer
  UNION ALL SELECT 'draft', ref, json_object('stored', rowid, 'ref', ref, 'id', id, 'scope', scope, 'before', before, 'after', after,
      'by', by, 'at', at, 'version', version) FROM drafts ${where}
  UNION ALL SELECT 'flags', e.layer, COUNT(*) FROM reviews AS r CROSS JOIN entities AS e ON e.ref = r.ref GROUP BY e.layer
  UNION ALL SELECT 'source', source, NULL FROM (${withEntries(EVERY_SOURCE)})`;

/**
 * What only the overview reads for itself, or with `PROJECTS` what a `WorkspaceSummary` is made of. It reads no entry it does not send,
 * and of other drafts only their versions.
 */
export async function overviewEntries(
  db: SqlDatabase,
  where = EVERY_SCREEN,
): Promise<{ workspace: Workspace; drafts: PlacedDraft[]; layers: Record<string, LayerMark>; sourcesWithEntries: string[] }> {
  const [entries, parts] = await Promise.all([loadEntries(db, where, []), db.all(drafted(where))]);
  const part = (name: string): SqlRow[] => parts.filter((r) => r.part === name);
  const layers: Record<string, LayerMark> = {};
  const moved = new Map<string, string[]>();
  for (const r of part("mark")) {
    const found = JSON.parse(String(r.value)) as { drafts: number; sum: number; moved: [layer: string, version: string][] };
    layers[String(r.name)] = { drafts: found.drafts, mark: markFrom(found.drafts, found.sum) };
    for (const [layer, version] of found.moved) moved.set(layer, [...(moved.get(layer) ?? []), version]);
  }
  for (const [layer, versions] of moved) layers[layer] = { ...(layers[layer] ?? NO_DRAFTS), moved: markOf(versions) };
  for (const r of part("flags")) layers[String(r.name)] = { ...(layers[String(r.name)] ?? NO_DRAFTS), flags: Number(r.value) };
  const drafts = oldestFirst(part("draft").map((r) => JSON.parse(String(r.value)) as SqlRow));
  return {
    workspace: workspaceOf(entries),
    drafts: drafts.map(toPlacedDraft),
    layers,
    sourcesWithEntries: part("source").map((r) => String(r.name)),
  };
}

export async function workspaceSummary(db: SqlDatabase, me: Person, isAdmin: boolean): Promise<WorkspaceSummary> {
  // Like the overview, never an error while people publish: its number is then the one from before, so the app asks again.
  const { publish, value } = await atOnePublish(db, () => overviewEntries(db, PROJECTS));
  const { projects } = applyChanges(value.workspace, value.drafts);
  return {
    publish,
    me: { email: me.email, name: me.name, admin: isAdmin },
    // Named one by one, so a new field of a project or person isn't sent before someone decides it should be.
    projects: Object.values(projects).map((project) => ({
      id: project.id,
      name: project.name,
      locales: project.locales,
      sourceLocale: project.sourceLocale,
      useShared: { rules: project.useShared.rules, dnt: project.useShared.dnt, terms: project.useShared.terms },
      sources: project.sources.map(({ id, name }) => ({
        id,
        name,
        locales: sourceLocales(project, id),
        sourceLocale: sourceLocaleOf(project, id),
      })),
    })),
    layers: value.layers,
    sourcesWithEntries: value.sourcesWithEntries,
  };
}

/** The 404 for a layer with a missing part, unless something is `left` in it, or in a layer it is above. */
export function missingLayer(layer: Scope, projects: Project[], left: Scope[]): HttpError | null {
  const { project, source, locale } = layer;
  const part = missingPart(layer, projects);
  const isLeft = (l: Scope): boolean =>
    l.project === project && (source === ALL_SOURCES || l.source === source) && (locale === ALL_LOCALES || l.locale === locale);
  if (!part || left.some(isLeft)) return null;
  if (part === "project") return refusal("PROJECT_NOT_FOUND", `There's no project ${project}`);
  if (part === "source") return refusal("SOURCE_NOT_FOUND", `${project} has no source ${source}`);
  if (project === SHARED) return refusal("LOCALE_NOT_USED", `No project uses ${locale}`);
  return refusal("LOCALE_NOT_USED", `${source === ALL_SOURCES ? project : `${project}/${source}`} doesn't use ${locale}`);
}

/** Every version of the projects `ids` names, or of all: as published and as drafted. */
async function projectVersions(db: SqlDatabase, ids?: string[]): Promise<Project[]> {
  const where = ids ? `WHERE ref ${IN_LIST}` : PROJECTS;
  const refs = ids ? [JSON.stringify(ids.map((id) => `project:${id}`))] : [];
  const rows = await db.all(
    `SELECT entity AS project FROM entities ${where} UNION ALL SELECT after FROM drafts ${where} AND after IS NOT NULL`,
    [...refs, ...refs],
  );
  return rows.map((r) => (JSON.parse(String(r.project)) as { value: Project }).value);
}

/** Throws a 404 for a layer of a project, content source or locale that isn't there, unless something is left in it from when it was. */
async function assertLayersExist(db: SqlDatabase, keys: string[]): Promise<void> {
  const layers = keys.map(scopeOfKey);
  const named = [...new Set(layers.map((l) => l.project))].filter((project) => project !== SHARED);
  let known = named.length > 0 ? await projectVersions(db, named) : [];
  const unknown = (): Scope[] => layers.filter((layer) => missingLayer(layer, known, []));
  // Whether a shared layer's locale is used takes every project.
  if (unknown().some((layer) => layer.project === SHARED)) known = await projectVersions(db);
  const missing = unknown();
  if (missing.length === 0) return;
  const projects = JSON.stringify([...new Set(missing.map((l) => l.project))]);
  // shortcut: goes through every entry of these projects, only for a layer that is wrong or left over; index their locales if that shows.
  const filled = (table: string): string =>
    `SELECT DISTINCT t.layer FROM json_each(?) AS p CROSS JOIN ${table} AS t ON ${inside("t.layer", "p.value")}`;
  const rows = await db.all(`${filled("entities")} UNION ${filled("drafts")}`, [projects, projects]);
  const left = rows.map((r) => scopeOfKey(String(r.layer)));
  for (const layer of missing) {
    const refused = missingLayer(layer, known, left);
    if (refused) throw refused;
  }
}

// Each read notes in `other` the layer of the entry's second version, so it takes no look of its own to find one elsewhere.
const ENTRIES = `SELECT e.rowid AS stored, e.ref, e.layer, e.position, e.entity, d.layer AS other, r.reason, r.at FROM entities AS e
  LEFT JOIN drafts AS d ON d.ref = e.ref LEFT JOIN reviews AS r ON r.ref = e.ref`;
const DRAFTS = "SELECT d.rowid AS stored, d.*, e.layer AS other FROM drafts AS d LEFT JOIN entities AS e ON e.ref = d.ref";

/** The later of two reads of a ref counts: a draft can move between them. */
const onePerRef = (rows: SqlRow[]): SqlRow[] => [...new Map(rows.map((r) => [r.ref, r])).values()];

/** `entries` and `drafts` as the fields of a JSON object, each written as stored, so none is unpacked. */
function storedText(entries: SqlRow[], drafts: SqlRow[]): string {
  // Sorted here because D1 bills every row that SQL sorts twice.
  const published = [...entries]
    .sort((a, b) => Number(a.position) - Number(b.position) || Number(a.stored) - Number(b.stored))
    .map((r) => `{"position":${Number(r.position)},"entity":${String(r.entity)}}`);
  const text = (value: SqlValue | undefined): string => JSON.stringify(value);
  const stored = (value: SqlValue | undefined): string => String(value ?? "null");
  const drafted = oldestFirst([...drafts]).map(
    (r) =>
      `{"id":${text(r.id)},"ref":${text(r.ref)},"scope":${stored(r.scope)},"before":${stored(r.before)},"after":${stored(r.after)},` +
      `"by":${text(r.by)},"at":${text(r.at)},"version":${text(r.version)},"stored":${Number(r.stored)}}`,
  );
  return `"entries":[${published.join()}],"drafts":[${drafted.join()}]`;
}

/** `LayerGlossary` as JSON text, for `me`. */
export async function layerGlossary(db: SqlDatabase, layers: string[], me: Person): Promise<string> {
  const { publish, value } = await wholeAtOnePublish(db, () => readLayers(db, layers));
  const { retired, people } = value;
  const flagged = value.entries.filter((r) => r.at !== null && layers.includes(String(r.layer)));
  // Made from the drafts this sends, never read apart: a save in between would give old drafts a new mark, and nobody would notice.
  const marks = layers.map((layer): [string, LayerMark] => {
    const versions = (rows: SqlRow[]): string[] => rows.map((r) => String(r.version));
    const own = versions(value.drafts.filter((r) => r.layer === layer));
    const moved = versions(value.drafts.filter((r) => r.other === layer && r.layer !== layer));
    const flags = flagged.filter((r) => r.layer === layer).length;
    return [
      layer,
      { drafts: own.length, mark: markOf(own), moved: moved.length > 0 ? markOf(moved) : undefined, flags: flags > 0 ? flags : undefined },
    ];
  });
  const answer: Pick<LayerGlossary, "layers" | "reviews" | "access" | "people"> = {
    layers: Object.fromEntries(marks),
    reviews: flagged.map(toReview).sort((a, b) => compareText(a.at, b.at) || compareText(a.ref, b.ref)),
    access: Object.fromEntries(layers.map((layer) => [layer, { publish: canPublish(me.grants, scopeOfKey(layer), retired) }])),
    people: Object.fromEntries(people.map((r) => [String(r.email), String(r.name)])),
  };
  return `{"publish":${publish},${JSON.stringify(answer).slice(1, -1)},${storedText(value.entries, value.drafts)}}`;
}

async function readLayers(db: SqlDatabase, layers: string[]) {
  const wanted = JSON.stringify(layers);
  const [, entries, drafts, retired] = await Promise.all([
    assertLayersExist(db, layers),
    db.all(`${ENTRIES} WHERE e.layer ${IN_LIST}`, [wanted]),
    db.all(`${DRAFTS} WHERE d.layer ${IN_LIST}`, [wanted]),
    loadRetiredSources(db, [...new Set(layers.map((layer) => scopeOfKey(layer).project))]),
  ]);
  // An approval can move a waiting draft's entry to another layer, and the app shows the draft's, so both always come.
  // shortcut: one JSON parameter, so past about 20,000 such refs it passes D1's 2 MB; batch it then.
  const elsewhere = async (select: string, column: string, found: SqlRow[]): Promise<SqlRow[]> => {
    const refs = found.filter((r) => r.other !== null && !layers.includes(String(r.other))).map((r) => r.ref);
    return refs.length === 0 ? [] : db.all(`${select} WHERE ${column} ${IN_LIST}`, [JSON.stringify(refs)]);
  };
  const [moreEntries, moreDrafts] = await Promise.all([elsewhere(ENTRIES, "e.ref", drafts), elsewhere(DRAFTS, "d.ref", entries)]);
  const allDrafts = onePerRef([...drafts, ...moreDrafts]);
  const people =
    allDrafts.length === 0
      ? []
      : await db.all(`SELECT email, name FROM people WHERE email ${IN_LIST} ORDER BY email`, [
          JSON.stringify([...new Set(allDrafts.map((d) => d.by))]),
        ]);
  return { entries: onePerRef([...entries, ...moreEntries]), drafts: allDrafts, retired, people };
}

/** The kinds of entries that decide what a content source gets for an entry of a list. */
const DECIDED_BY: Record<ListKind, Entity["kind"][]> = {
  rules: ["rule", "marker"],
  terms: ["term", "marker"],
  // A preferred translation with the same text wins over a Do not translate entry.
  dnt: ["dnt", "term", "marker"],
};

const lower = (text: string): string => text.toLowerCase();

/**
 * Picks every row whose text is `key` in lower case, and a few others, because SQLite only lowers A to Z: it compares the length and
 * the longest part of `key` that SQLite can. Texts with the Kelvin sign or İ always come, as only those lower to "k" and to "i" and a dot.
 */
// shortcut: misses texts with a NUL or half a surrogate pair, which nobody can type; refuse them when saving if they ever turn up.
export function sameTextWhere(text: string, key: string): { sql: string; params: SqlValue[] } {
  const characters = [...lower(key)];
  const sure = (c: string): boolean => c < "\u0080" || (lower(c) === c && c.toUpperCase() === c);
  const parts = characters
    .map((c) => (sure(c) ? c : "\0"))
    .join("")
    .split("\0");
  const longest = parts.reduce((a, b) => (b.length > a.length ? b : a), "");
  return {
    sql: `(length(${text}) = ? AND instr(lower(${text}), ?) > 0 OR instr(${text}, '\u212a') > 0 OR instr(${text}, '\u0130') > 0)`,
    params: [characters.length, longest],
  };
}

/**
 * `SameText` as JSON text: every published or drafted entry and marker with the text of the entry `ref`, in any capitalisation, that
 * decides what the content sources of `view` get for it.
 */
export async function textGlossary(db: SqlDatabase, ref: string, view: Scope): Promise<string> {
  const { publish, value } = await wholeAtOnePublish(db, () => readSameText(db, ref, view));
  return `{"publish":${publish},${storedText(value.entries, value.drafts)}}`;
}

/** The list an entry is in and its text or ruleId there: as drafted, or as published when it has no draft or that removes it. */
async function textOf(db: SqlDatabase, ref: string): Promise<{ list: ListKind; key: string }> {
  const [[published], [draft]] = await Promise.all([loadEntries(db, "WHERE ref = ?", [ref]), loadDrafts(db, "WHERE ref = ?", [ref])]);
  const entity = draft?.after ?? published?.entity;
  if (entity?.kind === "marker") return { list: entity.value.list, key: entryKey(entity.value) };
  if (entity?.kind === "rule") return { list: "rules", key: entryKey(entity.value) };
  if (entity?.kind === "term") return { list: "terms", key: entryKey(entity.value) };
  if (entity?.kind === "dnt") return { list: "dnt", key: entryKey(entity.value) };
  throw refusal("ENTRY_NOT_FOUND", `There's no entry ${ref}`);
}

async function readSameText(db: SqlDatabase, ref: string, view: Scope): Promise<{ entries: SqlRow[]; drafts: SqlRow[] }> {
  const [{ list, key }, published, drafts] = await Promise.all([
    textOf(db, ref),
    loadEntries(db, PROJECTS, []),
    loadDraftRows(db, PROJECTS),
  ]);
  const { projects } = applyChanges(workspaceOf(published), drafts.map(toPlacedDraft));
  // Without what is left of a deleted project: it has no content sources that could get anything.
  const missing = missingLayer(view, Object.values(projects), []);
  if (missing) throw missing;
  const shown = Object.values(projects).filter((p) => view.project === SHARED || p.id === view.project);
  const locales = [ALL_LOCALES, ...(view.locale === ALL_LOCALES ? new Set(shown.flatMap((p) => p.locales)) : [view.locale])];
  const places = [
    { project: SHARED, source: ALL_SOURCES },
    ...shown.flatMap((p) => [ALL_SOURCES, ...p.sources.map((s) => s.id)].map((source) => ({ project: p.id, source }))),
  ];
  // shortcut: one JSON parameter, which passes D1's 2 MB with about 100 sources, 100 locales and the longest ids; batch it then.
  const layers = JSON.stringify(places.flatMap((place) => locales.map((locale) => scopeKey({ ...place, locale }))));

  // Texts first, so an entry is only loaded once it's sure. Of a draft, the text it would change to.
  const refsIn = async (table: string, column: string): Promise<string[]> => {
    const text = `COALESCE(${["ruleId", "source", "term", "key"].map((field) => `${column} ->> '$.value.${field}'`).join(", ")})`;
    const same = sameTextWhere(text, key);
    const reads = DECIDED_BY[list].map((kind) =>
      db.all(`SELECT ref, ${text} AS text FROM ${table} WHERE layer ${IN_LIST} AND ref >= ? AND ref < ? AND ${same.sql}`, [
        layers,
        `${kind}:`,
        `${kind};`,
        ...same.params,
      ]),
    );
    return (await Promise.all(reads)).flat().flatMap((r) => (lower(String(r.text)) === lower(key) ? [String(r.ref)] : []));
  };
  const refs = JSON.stringify((await Promise.all([refsIn("entities", "entity"), refsIn("drafts", "after")])).flat());
  const [entries, theirDrafts] = await Promise.all([
    db.all(`${ENTRIES} WHERE e.ref ${IN_LIST}`, [refs]),
    db.all(`${DRAFTS} WHERE d.ref ${IN_LIST}`, [refs]),
  ]);
  return { entries, drafts: theirDrafts };
}

/** The layers with their own version of a rule, in the order and with the drafts applied as the app shows them. */
export async function ruleLayers(db: SqlDatabase, ruleId: string): Promise<string[]> {
  // shortcut: reads every rule there is, because nothing indexes `ruleId`; add an index once there are thousands.
  const rules = (table: string, column: string) =>
    `SELECT ref FROM ${table} WHERE ref GLOB 'rule:*' AND ${column} ->> '$.value.ruleId' = ?`;
  // The published and drafted version of every rule that has `ruleId` in either, because a draft can change or remove it.
  const where = `WHERE ref IN (${rules("entities", "entity")} UNION ALL ${rules("drafts", "after")})`;
  const [entries, drafts] = await Promise.all([loadEntries(db, where, [ruleId, ruleId]), loadDraftRows(db, where, [ruleId, ruleId])]);
  if (entries.length === 0 && drafts.length === 0) throw refusal("RULE_NOT_FOUND", `There's no rule ${ruleId}`);
  const shown = applyChanges(workspaceOf(entries), drafts.map(toPlacedDraft)).rules.filter((r) => r.ruleId === ruleId);
  return [...new Set(shown.map((r) => scopeKey(r.scope)))];
}
