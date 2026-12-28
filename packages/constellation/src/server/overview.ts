import { type Entity, applyChanges } from "../changes.js";
import { SHARED, type Workspace, scopeKey } from "../model.js";
import { HttpError } from "./parse.js";
import type { SqlDatabase, SqlRow, SqlValue } from "./sql.js";
import { type PlacedDraft, loadDraftRows, loadEntries, oldestFirst, toPlacedDraft, workspaceOf } from "./store.js";

/**
 * What `GET /api/glossary` answers: the published entries and drafts of the layers asked for. Entries go by `position`,
 * drafts by `at` and then `stored`, also across answers. An entry whose draft is in another layer comes with both.
 */
export interface LayerGlossary {
  entries: { position: number; entity: Entity }[];
  drafts: PlacedDraft[];
}

// Projects and inflection rules, which every screen needs. Their refs start with their kind.
const EVERY_SCREEN = "WHERE ref GLOB 'project:*' OR ref GLOB 'inflection:*'";

/** The part of the overview that isn't in the state: it reads no other entry, and of other drafts only how many each layer has. */
export async function overviewEntries(
  db: SqlDatabase,
): Promise<{ workspace: Workspace; drafts: PlacedDraft[]; draftCounts: Record<string, number> }> {
  const [entries, drafts, counts] = await Promise.all([
    loadEntries(db, EVERY_SCREEN, []),
    loadDraftRows(db, EVERY_SCREEN),
    db.all("SELECT layer, COUNT(*) AS drafts FROM drafts GROUP BY layer"),
  ]);
  return {
    workspace: workspaceOf(entries),
    drafts: drafts.map(toPlacedDraft),
    draftCounts: Object.fromEntries(counts.map((r) => [String(r.layer), Number(r.drafts)])),
  };
}

const IN_LAYERS = "IN (SELECT value FROM json_each(?))";
// Each read notes in `other` the layer of the entry's second version, so it takes no look of its own to find one elsewhere.
const ENTRIES =
  "SELECT e.rowid AS stored, e.ref, e.position, e.entity, d.layer AS other FROM entities AS e LEFT JOIN drafts AS d ON d.ref = e.ref";
const DRAFTS = "SELECT d.rowid AS stored, d.*, e.layer AS other FROM drafts AS d LEFT JOIN entities AS e ON e.ref = d.ref";
const hasNoLayer = (table: string): string =>
  `NOT EXISTS (SELECT 1 FROM ${table} WHERE layer >= p.value || ':' AND layer < p.value || ';')`;

/**
 * `LayerGlossary` as JSON text, with entries and drafts written as stored, so none is unpacked. A project that is neither
 * published nor drafted still has a glossary while something is left in its layers.
 */
export async function layerGlossary(db: SqlDatabase, layers: string[]): Promise<string> {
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
  // Sorted here because D1 bills every row that SQL sorts twice.
  const published = [...entries, ...moreEntries]
    .sort((a, b) => Number(a.position) - Number(b.position) || Number(a.stored) - Number(b.stored))
    .map((r) => `{"position":${Number(r.position)},"entity":${String(r.entity)}}`);
  const text = (value: SqlValue | undefined): string => JSON.stringify(value);
  const stored = (value: SqlValue | undefined): string => String(value ?? "null");
  const drafted = oldestFirst([...drafts, ...moreDrafts]).map(
    (r) =>
      `{"id":${text(r.id)},"ref":${text(r.ref)},"scope":${stored(r.scope)},"before":${stored(r.before)},"after":${stored(r.after)},` +
      `"by":${text(r.by)},"at":${text(r.at)},"version":${text(r.version)},"stored":${Number(r.stored)}}`,
  );
  return `{"entries":[${published.join()}],"drafts":[${drafted.join()}]}`;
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
