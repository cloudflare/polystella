import { type ApprovalRequest, type Change, type EntityKind, applyChanges, entityScope } from "../changes.js";
import { changeWords, markedRule, overriddenLayer, ruleMarkerOf } from "../labels.js";
import { type Rule, type Scope, type Term, type Workspace, layersFor, scopeKey } from "../model.js";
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

/** What a list calls a change. */
export interface ChangeWords {
  kind: string;
  title: string;
}

/** What each of `changes` is called. Only a marker of a rule needs more than the change: the rule's name. */
async function fullWordsOf(db: SqlDatabase, changes: Change[]): Promise<ChangeWords[]> {
  const markers = changes.map(ruleMarkerOf);
  const layers = markers.flatMap((m) => (m ? layersFor(m.scope) : []));
  const rules = layers.length > 0 ? (await draftView(db, layers, "rule")).rules : [];
  return changes.map((change, i) => {
    const marker = markers[i];
    return changeWords(change, marker && markedRule(marker, rules)?.category);
  });
}

/** The same for a list, where a long title is cut off. */
export const wordsOf = async (db: SqlDatabase, changes: Change[]): Promise<ChangeWords[]> =>
  (await fullWordsOf(db, changes)).map(({ kind, title }) => ({ kind, title: shortened(title) }));

/** `GET /api/requests/{id}`: a pending request, with `words` for each of its `changes`, in the same order. */
export type OpenedRequest = ApprovalRequest & { words: ChangeWords[] };

export async function openedRequest(db: SqlDatabase, request: ApprovalRequest): Promise<OpenedRequest> {
  const { changes } = request;
  const added = changes.map(({ before, after }) => (!before && (after?.kind === "rule" || after?.kind === "term") ? after : null));
  const below = (kind: "rule" | "term") => added.flatMap((e) => (e?.kind === kind ? layersFor(entityScope(e)).slice(1) : []));
  const inView = async (kind: "rule" | "term") => {
    const layers = below(kind);
    return layers.length > 0 ? draftView(db, layers, kind) : { rules: [], terms: [] };
  };
  const [words, { rules }, { terms }] = await Promise.all([fullWordsOf(db, changes), inView("rule"), inView("term")]);
  // By what makes two of them the same entry, so thousands of changes don't each look through thousands of entries.
  const sameRules = new Map<string, Rule[]>();
  for (const r of rules) sameRules.set(r.ruleId, [...(sameRules.get(r.ruleId) ?? []), r]);
  const sameTerms = new Map<string, Term[]>();
  for (const t of terms) sameTerms.set(t.source.toLowerCase(), [...(sameTerms.get(t.source.toLowerCase()) ?? []), t]);
  const overrides = (e: (typeof added)[number]): boolean =>
    e !== null &&
    overriddenLayer(e, {
      rules: (e.kind === "rule" && sameRules.get(e.value.ruleId)) || [],
      terms: (e.kind === "term" && sameTerms.get(e.value.source.toLowerCase())) || [],
    }) !== null;
  return { ...request, words: words.map((w, i) => (overrides(added[i] ?? null) ? { ...w, kind: "New override" } : w)) };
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
