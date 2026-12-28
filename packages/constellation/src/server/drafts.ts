import { type Change, type EntityKind, applyChanges } from "../changes.js";
import { changeWords, markedRule, overriddenLayer, ruleMarkerOf } from "../labels.js";
import { type Scope, type Workspace, layersFor, scopeKey } from "../model.js";
import type { SqlDatabase } from "./sql.js";
import { type Draft, loadDraftList, loadDrafts, loadDraftsOf, loadEntries, workspaceOf } from "./store.js";

/** `GET /api/drafts`: every draft by layer, oldest first, without what it says. */
export interface DraftList {
  layers: {
    scope: Scope;
    /** Whoever changed something here, most changes first. */
    by: string[];
    drafts: [ref: string, version: string][];
    /** Refs that someone published over since they were drafted. */
    conflicts: string[];
  }[];
}

/** One draft as a list names it. */
export interface Headline {
  ref: string;
  version: string;
  kind: string;
  /** At most `TITLE_LENGTH` characters. */
  title: string;
  by: string;
  at: string;
}

/** `GET /api/drafts/{ref}`. */
export interface FullDraft {
  draft: Draft;
  /** The layer whose entry a new one overrides, or null. */
  overrides: Scope | null;
}

export const TITLE_LENGTH = 120;

export async function draftList(db: SqlDatabase): Promise<DraftList> {
  const layers = new Map<string, DraftList["layers"][number] & { changes: Map<string, number> }>();
  for (const { ref, version, scope, by, conflict } of await loadDraftList(db)) {
    const layer = layers.get(scopeKey(scope)) ?? { scope, by: [], drafts: [], conflicts: [], changes: new Map<string, number>() };
    layers.set(scopeKey(scope), layer);
    layer.drafts.push([ref, version]);
    if (conflict) layer.conflicts.push(ref);
    layer.changes.set(by, (layer.changes.get(by) ?? 0) + 1);
  }
  return {
    layers: [...layers.values()].map(({ changes, ...layer }) => ({
      ...layer,
      by: [...changes].sort(([, a], [, b]) => b - a).map(([by]) => by),
    })),
  };
}

/** The entries of one kind in `layers`, as they are with every draft. */
async function draftView(db: SqlDatabase, layers: Scope[], kind: EntityKind): Promise<Workspace> {
  const where = "WHERE layer IN (SELECT value FROM json_each(?)) AND ref GLOB ?";
  const params = [JSON.stringify([...new Set(layers.map(scopeKey))]), `${kind}:*`];
  // An approval can leave a draft that moves an entry out of these layers, so the entries' own drafts count too.
  const theirDrafts = `${where} OR ref IN (SELECT ref FROM entities ${where})`;
  const [published, drafts] = await Promise.all([loadEntries(db, where, params), loadDrafts(db, theirDrafts, [...params, ...params])]);
  return applyChanges(workspaceOf(published), drafts);
}

const shortened = (title: string): string => {
  const characters = [...title];
  return characters.length > TITLE_LENGTH ? `${characters.slice(0, TITLE_LENGTH - 1).join("")}…` : title;
};

/** What each of `changes` is called in a list. Only a marker of a rule needs more than the change: the rule's name. */
export async function wordsOf(db: SqlDatabase, changes: Change[]): Promise<{ kind: string; title: string }[]> {
  const markers = changes.map(ruleMarkerOf);
  const layers = markers.flatMap((m) => (m ? layersFor(m.scope) : []));
  const rules = layers.length > 0 ? (await draftView(db, layers, "rule")).rules : [];
  return changes.map((change, i) => {
    const marker = markers[i];
    const { kind, title } = changeWords(change, marker && markedRule(marker, rules)?.category);
    return { kind, title: shortened(title) };
  });
}

/** The headlines of the drafts `refs` names, without those that are gone. */
// shortcut: reads the full text of up to 100 drafts, which MAX_DRAFT_BYTES keeps small; cut titles in SQL when that limit goes up.
export async function headlines(db: SqlDatabase, refs: string[]): Promise<Headline[]> {
  const drafts = await loadDraftsOf(db, refs);
  const words = await wordsOf(db, drafts);
  return drafts.flatMap(({ ref, version, by, at }, i) => {
    const named = words[i];
    return named ? [{ ref, version, ...named, by, at }] : [];
  });
}

export async function fullDraft(db: SqlDatabase, ref: string): Promise<FullDraft | null> {
  const [draft] = await loadDraftsOf(db, [ref]);
  if (!draft) return null;
  const added = draft.before ? null : draft.after;
  const lower = added?.kind === "rule" || added?.kind === "term" ? layersFor(added.value.scope).slice(1) : [];
  if (!added || lower.length === 0) return { draft, overrides: null };
  return { draft, overrides: overriddenLayer(added, await draftView(db, lower, added.kind)) };
}
