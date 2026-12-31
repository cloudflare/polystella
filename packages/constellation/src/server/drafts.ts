import { type ApprovalRequest, type Change, type EntityKind, applyChanges, entityScope } from "../changes.js";
import { changeWords, markedRule, overriddenLayer, ruleMarkerOf } from "../labels.js";
import { SHARED, type Scope, type Workspace, layersFor, scopeKey } from "../model.js";
import { refusal } from "./refusals.js";
import type { SqlDatabase } from "./sql.js";
import { type Draft, loadDraftList, loadDrafts, loadDraftsOf, loadEntries, loadRequest, workspaceOf } from "./store.js";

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

/**
 * The layers each change needs, one project after another and the shared lists last, as they are the lowest layers. A request
 * can touch every glossary there is, so only one project's entries are in memory at a time.
 */
async function* projectByProject(db: SqlDatabase, kind: EntityKind, needed: { change: Change; layers: Scope[] }[]) {
  const pairs = needed.flatMap(({ change, layers }) => layers.map((layer) => ({ change, layer })));
  const byProject = Map.groupBy(pairs, ({ layer }) => layer.project);
  const shared = byProject.get(SHARED) ?? [];
  byProject.delete(SHARED);
  for (const part of [...byProject.values(), shared]) {
    if (part.length === 0) continue;
    const { rules, terms } = await draftView(
      db,
      part.map(({ layer }) => layer),
      kind,
    );
    yield {
      changes: new Set(part.map(({ change }) => change)),
      // By what makes two of them the same entry, so thousands of changes don't each look through thousands of entries.
      rules: Map.groupBy(rules, (r) => r.ruleId),
      terms: Map.groupBy(terms, (t) => t.source.toLowerCase()),
    };
  }
}

/** What each of `changes` is called. Only a marker of a rule needs more than the change: the rule's name. */
async function fullWordsOf(db: SqlDatabase, changes: Change[]): Promise<ChangeWords[]> {
  const names = new Map<Change, string>();
  const needed = changes.flatMap((change) => {
    const marker = ruleMarkerOf(change);
    return marker ? [{ change, layers: layersFor(marker.scope) }] : [];
  });
  for await (const part of projectByProject(db, "rule", needed)) {
    for (const change of part.changes) {
      const marker = ruleMarkerOf(change);
      const rule = marker && !names.has(change) && markedRule(marker, part.rules.get(marker.key) ?? []);
      if (rule) names.set(change, rule.category);
    }
  }
  return changes.map((change) => changeWords(change, names.get(change)));
}

/** The same for a list, where a long title is cut off. */
export const wordsOf = async (db: SqlDatabase, changes: Change[]): Promise<ChangeWords[]> =>
  (await fullWordsOf(db, changes)).map(({ kind, title }) => ({ kind, title: shortened(title) }));

export async function findRequest(db: SqlDatabase, id: string): Promise<ApprovalRequest> {
  const request = await loadRequest(db, id);
  if (!request) throw refusal("REQUEST_NOT_FOUND", "No such request");
  return request;
}

/** `GET /api/requests/{id}`: a request, pending or closed, with what to call each of its changes. */
export type OpenedRequest = Omit<ApprovalRequest, "changes"> & { changes: (Change & ChangeWords)[] };

export async function openedRequest(db: SqlDatabase, id: string): Promise<OpenedRequest> {
  const request = await findRequest(db, id);
  const words = await fullWordsOf(db, request.changes);
  const overriding = new Set<Change>();
  for (const kind of ["rule", "term"] as const) {
    const needed = request.changes.flatMap((change) =>
      !change.before && change.after?.kind === kind ? [{ change, layers: layersFor(entityScope(change.after)).slice(1) }] : [],
    );
    for await (const part of projectByProject(db, kind, needed)) {
      for (const change of part.changes) {
        const { after } = change;
        const rules = (after?.kind === "rule" && part.rules.get(after.value.ruleId)) || [];
        const terms = (after?.kind === "term" && part.terms.get(after.value.source.toLowerCase())) || [];
        if (after && overriddenLayer(after, { rules, terms })) overriding.add(change);
      }
    }
  }
  return {
    ...request,
    changes: request.changes.map((change, i) => {
      const { kind, title } = words[i] ?? changeWords(change);
      return { ...change, kind: overriding.has(change) ? "New override" : kind, title };
    }),
  };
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
