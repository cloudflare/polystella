import { type Entity, applyChanges } from "../changes.js";
import { type LayerMark, type Marks, NO_DRAFTS, markFrom, markOf } from "../marks.js";
import { ALL_LOCALES, ALL_SOURCES, type ListKind, SHARED, type Scope, type Workspace, scopeKey } from "../model.js";
import { HttpError } from "./parse.js";
import type { SqlDatabase, SqlRow, SqlValue } from "./sql.js";
import { type PlacedDraft, lastPublish, loadDraftRows, loadEntries, oldestFirst, toPlacedDraft, workspaceOf } from "./store.js";

/**
 * What `GET /api/glossary` answers: the published entries and drafts of the layers asked for, with a mark for each of them.
 * Entries go by `position`, drafts by `at` and then `stored`, also across answers. An entry whose draft is in another layer
 * comes with both.
 */
export interface LayerGlossary extends Marks {
  entries: { position: number; entity: Entity }[];
  drafts: PlacedDraft[];
}

/** What `GET /api/glossary/same` answers, in the order of a `LayerGlossary`. It covers no whole layer, so it has no marks. */
export type SameText = Omit<LayerGlossary, "layers">;

const TRIES = 3;

/**
 * Runs `read` until no publish lands while it does. After a few tries it gives the last answer as `torn`, under the number from
 * before it, so whoever compares numbers later loads it again.
 */
export async function atOnePublish<T>(db: SqlDatabase, read: () => Promise<T>): Promise<{ publish: number; value: T; torn: boolean }> {
  for (let tries = 1; ; tries++) {
    const publish = await lastPublish(db);
    const value = await read();
    const torn = (await lastPublish(db)) !== publish;
    if (!torn || tries === TRIES) return { publish, value, torn };
  }
}

async function wholeAtOnePublish<T>(db: SqlDatabase, read: () => Promise<T>): Promise<{ publish: number; value: T }> {
  const { torn, ...answer } = await atOnePublish(db, read);
  if (torn) throw new HttpError(503, "People are publishing right now, so this kept changing while it was read. Try again.");
  return answer;
}

const IN_LAYERS = "IN (SELECT value FROM json_each(?))";
const inside = (layer: string, source: string): string => `${layer} >= ${source} || ':' AND ${layer} < ${source} || ';'`;

// The sum `markOf` makes, digit by digit because SQLite can't read hex text. `drafts.version` is always lower case.
const VERSION_SUM = `SUM(CASE d.version WHEN '' THEN 0 ELSE ${Array.from(
  { length: 8 },
  (_, i) => `(instr('0123456789abcdef', substr(d.version, ${i + 1}, 1)) - 1) * ${16 ** (7 - i)}`,
).join(" + ")} END)`;

/** The marks of every layer that has any drafts, or whose entry has one in another layer. */
async function allMarks(db: SqlDatabase): Promise<Record<string, LayerMark>> {
  const rows = await db.all(
    `SELECT d.layer, COUNT(*) AS drafts, ${VERSION_SUM} AS sum,
       json_group_array(json_array(e.layer, d.version)) FILTER (WHERE e.layer <> d.layer) AS moved
     FROM drafts AS d LEFT JOIN entities AS e ON e.ref = d.ref GROUP BY d.layer`,
  );
  const layers = Object.fromEntries(
    rows.map((r): [string, LayerMark] => {
      const drafts = Number(r.drafts);
      return [String(r.layer), { drafts, mark: markFrom(drafts, Number(r.sum)) }];
    }),
  );
  const moved = new Map<string, string[]>();
  for (const [layer, version] of rows.flatMap((r) => JSON.parse(String(r.moved ?? "[]")) as [string, string][]))
    moved.set(layer, [...(moved.get(layer) ?? []), version]);
  for (const [layer, versions] of moved) layers[layer] = { ...(layers[layer] ?? NO_DRAFTS), moved: markOf(versions) };
  return layers;
}

/**
 * The marks of `layers`, for what a save answers. Without `moved`: finding those means reading every draft or every entry in these
 * layers, and a save can't change one.
 */
export async function marksOf(db: SqlDatabase, layers: string[]): Promise<Marks> {
  const [publish, rows] = await Promise.all([
    lastPublish(db),
    db.all(`SELECT d.layer, COUNT(*) AS drafts, ${VERSION_SUM} AS sum FROM drafts AS d WHERE d.layer ${IN_LAYERS} GROUP BY d.layer`, [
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

/** Which content sources, all or those in `only`, have entries of their own with the drafts applied, as project:source. */
export async function sourcesWithEntries(db: SqlDatabase, only?: string[]): Promise<string[]> {
  const rows = await db.all(
    `SELECT k.source FROM (${only ? "SELECT value AS source FROM json_each(?)" : EVERY_SOURCE}) AS k
     WHERE EXISTS (SELECT 1 FROM drafts AS d WHERE ${inside("d.layer", "k.source")} AND d.after IS NOT NULL)
       OR EXISTS (SELECT 1 FROM entities AS e WHERE ${inside("e.layer", "k.source")} AND NOT EXISTS (
         SELECT 1 FROM drafts AS d WHERE d.ref = e.ref AND (d.after IS NULL OR NOT (${inside("d.layer", "k.source")}))))`,
    only ? [JSON.stringify(only)] : [],
  );
  return rows.map((r) => String(r.source));
}

// Projects and inflection rules, which every screen needs. Their refs start with their kind.
const EVERY_SCREEN = "WHERE ref GLOB 'project:*' OR ref GLOB 'inflection:*'";

/** The part of the overview that isn't in the state: it reads no other entry, and of other drafts only their versions. */
export async function overviewEntries(
  db: SqlDatabase,
): Promise<{ workspace: Workspace; drafts: PlacedDraft[]; layers: Record<string, LayerMark>; sourcesWithEntries: string[] }> {
  const [entries, drafts, layers, sources] = await Promise.all([
    loadEntries(db, EVERY_SCREEN, []),
    loadDraftRows(db, EVERY_SCREEN),
    allMarks(db),
    sourcesWithEntries(db),
  ]);
  return { workspace: workspaceOf(entries), drafts: drafts.map(toPlacedDraft), layers, sourcesWithEntries: sources };
}

// Each read notes in `other` the layer of the entry's second version, so it takes no look of its own to find one elsewhere.
const ENTRIES =
  "SELECT e.rowid AS stored, e.ref, e.position, e.entity, d.layer AS other FROM entities AS e LEFT JOIN drafts AS d ON d.ref = e.ref";
const DRAFTS = "SELECT d.rowid AS stored, d.*, e.layer AS other FROM drafts AS d LEFT JOIN entities AS e ON e.ref = d.ref";
const hasNoLayer = (table: string): string => `NOT EXISTS (SELECT 1 FROM ${table} WHERE ${inside("layer", "p.value")})`;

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

/** `LayerGlossary` as JSON text. A project that is neither published nor drafted still has a glossary while something is left in its layers. */
export async function layerGlossary(db: SqlDatabase, layers: string[]): Promise<string> {
  const { publish, value } = await wholeAtOnePublish(db, () => readLayers(db, layers));
  // Made from the drafts this sends, never read apart: a save in between would give old drafts a new mark, and nobody would notice.
  const marks = layers.map((layer): [string, LayerMark] => {
    const versions = (rows: SqlRow[]): string[] => rows.map((r) => String(r.version));
    const own = versions(value.drafts.filter((r) => r.layer === layer));
    const moved = versions(value.drafts.filter((r) => r.other === layer && r.layer !== layer));
    return [layer, { drafts: own.length, mark: markOf(own), moved: moved.length > 0 ? markOf(moved) : undefined }];
  });
  return `{"publish":${publish},"layers":${JSON.stringify(Object.fromEntries(marks))},${storedText(value.entries, value.drafts)}}`;
}

async function readLayers(db: SqlDatabase, layers: string[]): Promise<{ entries: SqlRow[]; drafts: SqlRow[] }> {
  const wanted = JSON.stringify(layers);
  const projects = [...new Set(layers.map((key) => key.slice(0, key.indexOf(":"))))].filter((project) => project !== SHARED);
  const [unknown, entries, drafts] = await Promise.all([
    db.all(`SELECT p.value AS project FROM json_each(?) AS p WHERE ${hasNoLayer("entities")} AND ${hasNoLayer("drafts")}`, [
      JSON.stringify(projects),
    ]),
    db.all(`${ENTRIES} WHERE e.layer ${IN_LAYERS}`, [wanted]),
    db.all(`${DRAFTS} WHERE d.layer ${IN_LAYERS}`, [wanted]),
  ]);
  if (unknown[0]) throw new HttpError(404, `There's no project ${String(unknown[0].project)}`);
  // An approval can move a waiting draft's entry to another layer, and the app shows the draft's, so both always come.
  // shortcut: one JSON parameter, so past about 20,000 such refs it passes D1's 2 MB; batch it then.
  const elsewhere = async (select: string, column: string, found: SqlRow[]): Promise<SqlRow[]> => {
    const refs = found.filter((r) => r.other !== null && !layers.includes(String(r.other))).map((r) => r.ref);
    return refs.length === 0 ? [] : db.all(`${select} WHERE ${column} ${IN_LAYERS}`, [JSON.stringify(refs)]);
  };
  const [moreEntries, moreDrafts] = await Promise.all([elsewhere(ENTRIES, "e.ref", drafts), elsewhere(DRAFTS, "d.ref", entries)]);
  return { entries: onePerRef([...entries, ...moreEntries]), drafts: onePerRef([...drafts, ...moreDrafts]) };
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

/** A list, the text or rule id of an entry in it, and the project or shared layer whose content sources get it. */
export interface TextQuery {
  list: ListKind;
  text: string;
  view: Scope;
}

/**
 * `SameText` as JSON text: every published or drafted entry and marker with this text, in any capitalisation, that decides what the
 * content sources of `view` get for it.
 */
export async function textGlossary(db: SqlDatabase, query: TextQuery): Promise<string> {
  const { publish, value } = await wholeAtOnePublish(db, () => readSameText(db, query));
  return `{"publish":${publish},${storedText(value.entries, value.drafts)}}`;
}

async function readSameText(db: SqlDatabase, { list, text: key, view }: TextQuery): Promise<{ entries: SqlRow[]; drafts: SqlRow[] }> {
  const [published, drafts] = await Promise.all([
    loadEntries(db, "WHERE ref GLOB 'project:*'", []),
    loadDraftRows(db, "WHERE ref GLOB 'project:*'"),
  ]);
  const { projects } = applyChanges(workspaceOf(published), drafts.map(toPlacedDraft));
  const shown = view.project === SHARED ? Object.values(projects) : [projects[view.project]].flatMap((p) => p ?? []);
  if (shown.length === 0 && view.project !== SHARED) throw new HttpError(404, `There's no project ${view.project}`);
  const locales = [ALL_LOCALES, ...(view.locale === ALL_LOCALES ? new Set(shown.flatMap((p) => p.locales)) : [view.locale])];
  const places = [
    { project: SHARED, source: ALL_SOURCES },
    ...shown.flatMap((p) => [ALL_SOURCES, ...p.sources.map((s) => s.id)].map((source) => ({ project: p.id, source }))),
  ];
  const layers = JSON.stringify(places.flatMap((place) => locales.map((locale) => scopeKey({ ...place, locale }))));

  // Texts first, so an entry is only loaded once it's sure. Of a draft, the text it would change to.
  const refsIn = async (table: string, column: string): Promise<string[]> => {
    const text = `COALESCE(${["ruleId", "source", "term", "key"].map((field) => `${column} ->> '$.value.${field}'`).join(", ")})`;
    const same = sameTextWhere(text, key);
    const reads = DECIDED_BY[list].map((kind) =>
      db.all(`SELECT ref, ${text} AS text FROM ${table} WHERE layer ${IN_LAYERS} AND ref >= ? AND ref < ? AND ${same.sql}`, [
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
    db.all(`${ENTRIES} WHERE e.ref ${IN_LAYERS}`, [refs]),
    db.all(`${DRAFTS} WHERE d.ref ${IN_LAYERS}`, [refs]),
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
  if (entries.length === 0 && drafts.length === 0) throw new HttpError(404, `There's no rule ${ruleId}`);
  const shown = applyChanges(workspaceOf(entries), drafts.map(toPlacedDraft)).rules.filter((r) => r.ruleId === ruleId);
  return [...new Set(shown.map((r) => scopeKey(r.scope)))];
}
