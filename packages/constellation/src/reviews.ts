import { GLOSSARY_ENTRY_FLAGS, entryFlag } from "@cloudflare/polystella-core";
import { type Entity, entityRef, toEntities } from "./changes.js";
import { type Version, bulkOff, entryKey, resolve, sameEntry } from "./merge.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type ListKind,
  type Marker,
  SHARED,
  type Scope,
  type Workspace,
  allLocales,
  layersFor,
  sameScope,
  sourceLocales,
  translationsOf,
} from "./model.js";

/** "unmatched" when nothing below links to the entry any more, for example after its parent's text changed. */
export type ReviewReason = "changed" | "unmatched";

/** An edited version or off marker whose parent changed since it was published. Only the server writes these. */
export interface ReviewFlag {
  ref: string;
  reason: ReviewReason;
  /** ISO 8601. Keeping your own version clears only the flag you were shown. */
  at: string;
}

function listEntry(e: Entity): { list: ListKind; value: Version | Marker } | null {
  if (e.kind === "rule") return { list: "rules", value: e.value };
  if (e.kind === "term") return { list: "terms", value: e.value };
  if (e.kind === "dnt") return { list: "dnt", value: e.value };
  if (e.kind === "marker") return { list: e.value.list, value: e.value };
  return null;
}

const versionsOf = (ws: Workspace, list: ListKind): Version[] => (list === "rules" ? ws.rules : list === "terms" ? ws.terms : ws.dnt);

const groupKey = (list: ListKind, e: Version | Marker): string => `${list}:${entryKey(e).toLowerCase()}`;

/** The versions and markers of the groups in `keys`, so each check only looks at entries that can link. */
function byKey(ws: Workspace, keys: ReadonlySet<string>): Map<string, { versions: Version[]; markers: Marker[] }> {
  const groups = new Map<string, { versions: Version[]; markers: Marker[] }>();
  const group = (key: string) => (keys.has(key) ? (groups.get(key) ?? groups.set(key, { versions: [], markers: [] }).get(key)) : undefined);
  for (const list of ["rules", "terms", "dnt"] as const) for (const v of versionsOf(ws, list)) group(groupKey(list, v))?.versions.push(v);
  for (const m of ws.markers) group(groupKey(m.list, m))?.markers.push(m);
  return groups;
}

// Ids, layers and warnings never reach the model, so a parent that only changes those needs no review.
const sentToModel = (key: string, value: unknown): unknown => (key === "id" || key === "scope" || key === "warning" ? undefined : value);

/** An entry as the model sees it: flags spelled out, so an unset flag and its default compare equal, and every translation listed. */
function whatItDoes(v: Version): unknown {
  if ("ruleId" in v) return v;
  const flags = Object.fromEntries(GLOSSARY_ENTRY_FLAGS.map((flag) => [flag, entryFlag(v, flag)]));
  return "translation" in v ? { source: v.source, translations: translationsOf(v), ...flags } : { term: v.term, ...flags };
}

/** The locales of the views a layer feeds, with ALL_LOCALES for the all-locales view. */
function viewLocales(ws: Workspace, scope: Scope): string[] {
  if (scope.locale !== ALL_LOCALES) return [scope.locale];
  if (scope.project === SHARED) return [ALL_LOCALES, ...allLocales(ws)];
  const project = ws.projects[scope.project];
  if (!project) return [ALL_LOCALES];
  return [ALL_LOCALES, ...(scope.source === ALL_SOURCES ? project.locales : sourceLocales(project, scope.source))];
}

/** What `entry`'s layer would show without it in one view: the versions linked to it below that apply, and whether any link. */
function inherited(
  group: { versions: Version[]; markers: Marker[] } | undefined,
  settings: Workspace,
  list: ListKind,
  entry: Version | Marker,
  locale: string,
) {
  const view = { project: entry.scope.project, source: entry.scope.source, locale };
  const chain = layersFor(view);
  const below = chain.slice(chain.findIndex((l) => sameScope(l, entry.scope)) + 1).filter((l) => list !== "terms" || l.locale === locale);
  const heads = resolve(list, below, group?.versions ?? [], group?.markers ?? [], bulkOff(view, settings.projects, list));
  const linked = heads.filter((h) => sameEntry(entry, h.entry));
  const applied = linked.filter((h) => !h.offBy).map((h) => whatItDoes(h.entry));
  return { applied: JSON.stringify(applied, sentToModel), linked: linked.length > 0 };
}

/**
 * Edited versions and off markers that need review after `before` became `after`: what their layer would inherit
 * changed in some view they feed. On markers follow that live, so they never do. Both sides use `after`'s project
 * settings, so switching a shared list off, or changing a source locale, flags nothing by itself.
 */
export function raisedReviews(before: Workspace, after: Workspace): { ref: string; reason: ReviewReason }[] {
  const beforeEntities = toEntities(before);
  const afterEntities = toEntities(after);
  const was = new Map(beforeEntities.map((e) => [entityRef(e), e]));
  const now = new Map(afterEntities.map((e) => [entityRef(e), e]));
  // Applying changes keeps the values it doesn't touch, so nearly all of a large project is never written out to compare.
  const unchanged = (ref: string): boolean =>
    was.get(ref)?.value === now.get(ref)?.value || JSON.stringify(was.get(ref)) === JSON.stringify(now.get(ref));
  // Only entries linked to something that changed can inherit something new.
  const touched = new Set<string>();
  for (const entities of [beforeEntities, afterEntities]) {
    for (const e of entities) {
      const entry = listEntry(e);
      if (entry && !unchanged(entityRef(e))) touched.add(groupKey(entry.list, entry.value));
    }
  }
  if (touched.size === 0) return [];
  const [beforeGroups, afterGroups] = [byKey(before, touched), byKey(after, touched)];
  const raised: { ref: string; reason: ReviewReason }[] = [];
  for (const e of afterEntities) {
    const entry = listEntry(e);
    const ref = entityRef(e);
    if (!entry || !unchanged(ref) || (e.kind === "marker" && e.value.state === "on")) continue;
    const key = groupKey(entry.list, entry.value);
    if (!touched.has(key)) continue;
    const views = viewLocales(after, entry.value.scope).map((locale) => ({
      before: inherited(beforeGroups.get(key), after, entry.list, entry.value, locale),
      after: inherited(afterGroups.get(key), after, entry.list, entry.value, locale),
    }));
    if (views.some((v) => v.before.applied !== v.after.applied)) {
      raised.push({ ref, reason: views.some((v) => v.after.linked) ? "changed" : "unmatched" });
    }
  }
  return raised;
}
