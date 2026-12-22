import {
  ALL_LOCALES,
  ALL_SOURCES,
  type DntEntry,
  type EffectiveDnt,
  type EffectiveRule,
  type EffectiveTerm,
  type ListKind,
  type Marker,
  type OffReason,
  type Project,
  type Rule,
  SHARED,
  type Scope,
  type Term,
  type Version,
  type Workspace,
  effectiveDnt,
  effectiveRules,
  effectiveTerms,
  entryKey,
  layersFor,
  sameScope,
  sourceLabel,
  translationsOf,
} from "../../src/index.js";
import { plural, refHere, scopeLabel } from "./describe";
import { usesLocale } from "./sources";

type Projects = Record<string, Project>;

/** One effective glossary entry of any list, with what lower layers and markers do to it. */
export interface EntryRow<T extends Version = Version> {
  list: ListKind;
  /** The nearest real version: what applies unless `offBy` is set. */
  entry: T;
  replaces: T[];
  markers: Marker[];
  offBy?: OffReason | undefined;
  /** Do not translate only: the preferred translation that wins over the entry here. */
  beatenBy?: Term | undefined;
  duplicateOf?: string | undefined;
}

export const ruleRows = (rows: EffectiveRule[]): EntryRow<Rule>[] =>
  rows.map(({ rule, ...rest }): EntryRow<Rule> => ({ list: "rules", entry: rule, ...rest }));

export const termRows = (rows: EffectiveTerm[]): EntryRow<Term>[] =>
  rows.map(({ term, ...rest }): EntryRow<Term> => ({ list: "terms", entry: term, ...rest }));

export const dntRows = (rows: EffectiveDnt[]): EntryRow<DntEntry>[] =>
  rows.map(({ entry, ...rest }): EntryRow<DntEntry> => ({ list: "dnt", entry, ...rest }));

/** Stays the same when an edit replaces the winning version, so a selected row stays selected. */
export const rowKey = (row: EntryRow): string => entryKey(row.entry);

export type EntryState =
  | { kind: "from"; from: Scope }
  | { kind: "added" }
  | { kind: "edited" }
  | { kind: "on"; follows: Scope }
  | { kind: "off-here" }
  | { kind: "off-by"; by: Scope }
  | { kind: "off-setting" };

/** Where an entry stands in `view`, read from what the effective functions already resolved. */
export function entryState(row: EntryRow, view: Scope): EntryState {
  if (row.offBy === "useShared") return { kind: "off-setting" };
  if (row.offBy) return sameScope(row.offBy.scope, view) ? { kind: "off-here" } : { kind: "off-by", by: row.offBy.scope };
  if (sameScope(row.entry.scope, view)) return row.replaces[0] ? { kind: "edited" } : { kind: "added" };
  if (row.markers.some((m) => sameScope(m.scope, view) && m.state === "on")) return { kind: "on", follows: row.entry.scope };
  return { kind: "from", from: row.entry.scope };
}

export const isOff = (state: EntryState): boolean => state.kind.startsWith("off");

export function stateText(state: EntryState, projects: Projects): string {
  const label = (scope: Scope) => scopeLabel(scope, projects);
  switch (state.kind) {
    case "from":
      return `From ${label(state.from)}`;
    case "added":
      return "Added here";
    case "edited":
      return "Edited here";
    case "on":
      return `On here (follows ${label(state.follows)})`;
    case "off-here":
      return "Off here";
    case "off-by":
      return `Off by ${label(state.by)}`;
    case "off-setting":
      return "Off by project setting";
  }
}

/** The one line "Why this value?" opens with. */
export function stackSummary(row: EntryRow, view: Scope, projects: Projects): string {
  const label = (scope: Scope) => scopeLabel(scope, projects);
  const state = entryState(row, view);
  const replaces = row.replaces[0] ? `, replaces ${label(row.replaces[0].scope)}` : "";
  switch (state.kind) {
    case "from":
      return `From ${label(state.from)}${replaces}`;
    case "added":
      return "Added here";
    case "edited":
      return `Edited here${replaces}`;
    case "on":
      return `Turned on here, follows ${label(state.follows)}`;
    case "off-here":
      return `Turned off here, from ${label(row.entry.scope)}`;
    case "off-by":
      return `Turned off in ${label(state.by)}, from ${label(row.entry.scope)}`;
    case "off-setting":
      return `Off because this project doesn't use the shared list, from ${label(row.entry.scope)}`;
  }
}

/** What a layer holds for an entry: an own version, a replaced one, an on or off marker, or nothing. */
export type LayerRole = "used" | "unused" | "replaced" | "on" | "off" | "empty";

export interface StackLayer {
  scope: Scope;
  role: LayerRole;
  value?: string;
}

const valueOf = (v: Version): string => ("ruleId" in v ? v.instruction : "translation" in v ? translationsOf(v).join(" · ") : v.term);

/** Every layer that can hold the entry, highest first. Preferred translations belong to one locale, so all-locales layers can't. */
export function layerStack(row: EntryRow, view: Scope): StackLayer[] {
  return layersFor(view)
    .filter((scope) => row.list !== "terms" || scope.locale !== ALL_LOCALES)
    .map((scope): StackLayer => {
      const version = [row.entry, ...row.replaces].find((v) => sameScope(v.scope, scope));
      if (version) return { scope, role: version === row.entry ? (row.offBy ? "unused" : "used") : "replaced", value: valueOf(version) };
      const marker = row.markers.find((m) => sameScope(m.scope, scope));
      return { scope, role: marker ? marker.state : "empty" };
    });
}

const KIND = { rules: "rule", terms: "term", dnt: "dnt" } as const;

/** Refs with a review flag or a pending change. */
export interface Pending {
  flagged: ReadonlySet<string>;
  unpublished: ReadonlySet<string>;
}

export interface RowMarkers {
  needsReview: boolean;
  unpublished: boolean;
}

/** What needs someone's action on a row: a review flag or a pending change in the open layer, or in the version it shows. */
export function rowMarkers(row: EntryRow, view: Scope, pending: Pending): RowMarkers {
  const here = refHere(KIND[row.list], row, view);
  const inThisLayer = here !== undefined && pending.unpublished.has(here);
  return {
    needsReview: here !== undefined && pending.flagged.has(here),
    unpublished: inThisLayer || (!row.offBy && pending.unpublished.has(`${KIND[row.list]}:${row.entry.id}`)),
  };
}

/** The preferred translation is spelled like its source: nothing was translated. */
export const sameAsSource = (t: Term): boolean =>
  translationsOf(t).every((translation) => translation.toLowerCase() === t.source.toLowerCase());

/**
 * A preferred translation someone should look at: it carries a review flag, even when off, or it applies and its
 * wording looks wrong. A turned-off row's wording is moot, but a flag still needs an answer.
 */
export function termNeedsAttention(row: EntryRow<Term>, view: Scope, pending: Pending): boolean {
  return rowMarkers(row, view, pending).needsReview || (!row.offBy && (sameAsSource(row.entry) || row.entry.warning !== undefined));
}

/** An off row someone has to act on: it carries the layer's own flag or pending change, so it can't hide. */
export function offNeedsAction(row: EntryRow, view: Scope, pending: Pending): boolean {
  const here = refHere(KIND[row.list], row, view);
  return here !== undefined && (pending.flagged.has(here) || pending.unpublished.has(here));
}

/**
 * The rows a list shows: those that apply, plus every row with details on. An off row stays when it needs action
 * or is the selected one, so turning something off never hides what the person just did.
 */
export function visibleRows<T extends EntryRow>(
  rows: T[],
  view: Scope,
  pending: Pending,
  options: { showDetails: boolean; selected?: string | null | undefined },
): T[] {
  return rows.filter((row) => options.showDetails || !row.offBy || rowKey(row) === options.selected || offNeedsAction(row, view, pending));
}

/** The open row is remembered with the view it was opened in, so a view change closes it instead of carrying it over. */
export interface OpenRow {
  key: string;
  viewKey: string;
}

export const selectionIn = (open: OpenRow | null, viewKey: string): string | null => (open?.viewKey === viewKey ? open.key : null);

/** Rows turned off, which only show with details on (or when they need action). */
export const offCount = (rows: EntryRow[]): number => rows.filter((row) => row.offBy).length;

export type EndsUpKind = "uses" | "edited" | "off" | "instead";

/** One content source's result for an entry. `detail` says who edited it or turned it off, or which preferred translation wins. */
export interface EndsUpRow {
  project: string;
  source: string;
  label: string;
  kind: EndsUpKind;
  detail: string;
}

const lower = (s: string): string => s.toLowerCase();

/**
 * The entries and markers that can link to `row`. Links need the same lowercased text, so resolving just these
 * gives the same rows as resolving everything, and a source's result doesn't cost more as the lists grow.
 */
function related(ws: Workspace, row: EntryRow): Pick<Workspace, "rules" | "dnt" | "terms" | "markers"> {
  const key = lower(entryKey(row.entry));
  const same = (item: Version | Marker): boolean => lower(entryKey(item)) === key;
  return {
    rules: row.list === "rules" ? ws.rules.filter(same) : [],
    dnt: row.list === "dnt" ? ws.dnt.filter(same) : [],
    terms: row.list === "terms" || row.list === "dnt" ? ws.terms.filter(same) : [],
    markers: ws.markers.filter(same),
  };
}

function sourceRows(
  list: ListKind,
  items: Pick<Workspace, "rules" | "dnt" | "terms" | "markers">,
  projects: Projects,
  view: Scope,
): EntryRow[] {
  const options = { includeOff: true };
  if (list === "rules") return ruleRows(effectiveRules(items.rules, view, projects, items.markers, options));
  if (list === "terms") return termRows(effectiveTerms(items.terms, view, projects, items.markers, options));
  return dntRows(effectiveDnt(items.dnt, items.terms, view, projects, items.markers, options));
}

/**
 * What each content source ends up with for the open entry in the open locale, for a project or shared view.
 * A source's result is its own effective row, so precedence is still `merge.ts`'s.
 */
export function endsUp(row: EntryRow, view: Scope, ws: Workspace): EndsUpRow[] {
  if (view.source !== ALL_SOURCES) return [];
  const items = related(ws, row);
  const projects = view.project === SHARED ? Object.values(ws.projects) : [ws.projects[view.project]].flatMap((p) => (p ? [p] : []));
  return projects.flatMap((project) =>
    project.sources.flatMap((source): EndsUpRow[] => {
      if (view.locale !== ALL_LOCALES && !usesLocale(project, source.id, view.locale)) return [];
      const found = sourceRows(row.list, items, ws.projects, { project: project.id, source: source.id, locale: view.locale }).find((r) =>
        [r.entry, ...r.replaces].some((v) => v.id === row.entry.id),
      );
      if (!found) return [];
      const base = { project: project.id, source: source.id, label: sourceLabel(project, source.id) };
      if (found.offBy)
        return [
          {
            ...base,
            kind: "off",
            detail:
              found.offBy === "useShared"
                ? "This project doesn't use the shared list"
                : `Turned off in ${scopeLabel(found.offBy.scope, ws.projects)}`,
          },
        ];
      if (found.beatenBy) return [{ ...base, kind: "instead", detail: `“${translationsOf(found.beatenBy).join(" · ")}” wins` }];
      if (found.entry.id !== row.entry.id)
        return [{ ...base, kind: "edited", detail: `Edited in ${scopeLabel(found.entry.scope, ws.projects)}` }];
      return [{ ...base, kind: "uses", detail: "" }];
    }),
  );
}

/** "3 sources: 1 uses this, 1 edited, 1 off". Kinds nobody has are left out. */
export function endsUpSummary(rows: EndsUpRow[]): string {
  if (rows.length === 0) return "No source uses this locale";
  const count = (kind: EndsUpKind) => rows.filter((r) => r.kind === kind).length;
  const uses = count("uses");
  const instead = count("instead");
  const parts = [
    ...(uses > 0 ? [`${uses} ${uses === 1 ? "uses" : "use"} this`] : []),
    ...(count("edited") > 0 ? [`${count("edited")} edited`] : []),
    ...(count("off") > 0 ? [`${count("off")} off`] : []),
    ...(instead > 0 ? [`${instead} ${instead === 1 ? "uses" : "use"} a preferred translation instead`] : []),
  ];
  return `${plural(rows.length, "source")}: ${parts.join(", ")}`;
}
