import {
  ALL_LOCALES,
  ALL_SOURCES,
  type BulkOff,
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
  sameEntry,
  sameScope,
  sourceLabel,
  sourceLocales,
  translationsOf,
} from "../../src/index.js";
import { SETTING_OFF, plural, refHere, scopeLabel } from "./describe";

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
  /** Do not translate only: which of several identical entries in one layer this is, 1 for the second. Unset for the first. */
  copy?: number | undefined;
}

export const ruleRows = (rows: EffectiveRule[]): EntryRow<Rule>[] =>
  rows.map(({ rule, ...rest }): EntryRow<Rule> => ({ list: "rules", entry: rule, ...rest }));

export const termRows = (rows: EffectiveTerm[]): EntryRow<Term>[] =>
  rows.map(({ term, ...rest }): EntryRow<Term> => ({ list: "terms", entry: term, ...rest }));

export function dntRows(rows: EffectiveDnt[]): EntryRow<DntEntry>[] {
  const seen = new Map<string, number>();
  return rows.map(({ entry, ...rest }): EntryRow<DntEntry> => {
    const copy = seen.get(entry.term) ?? 0;
    seen.set(entry.term, copy + 1);
    return { list: "dnt", entry, ...rest, copy: copy || undefined };
  });
}

/**
 * Stays the same when an edit replaces the winning version, so a selected row stays selected. Identical Do not
 * translate entries in one layer are told apart by their order, which an edit keeps.
 */
export const rowKey = (row: EntryRow): string => (row.copy ? `${entryKey(row.entry)}\u001f${row.copy}` : entryKey(row.entry));

export type EntryState =
  | { kind: "from"; from: Scope }
  | { kind: "added" }
  | { kind: "edited" }
  | { kind: "on"; follows: Scope }
  | { kind: "off-here" }
  | { kind: "off-by"; by: Scope }
  | { kind: "off-setting"; setting: keyof BulkOff };

/** Where an entry stands in `view`, read from what the effective functions already resolved. */
export function entryState(row: EntryRow, view: Scope): EntryState {
  if (typeof row.offBy === "string") return { kind: "off-setting", setting: row.offBy };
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
      return state.setting === "useShared" ? "Off by project setting" : `Off: ${SETTING_OFF[state.setting]}`;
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
      return `${state.setting === "useShared" ? "Off because" : "Off because it's"} ${SETTING_OFF[state.setting]}, from ${label(row.entry.scope)}`;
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

/**
 * Every layer that can hold the entry, highest first. Preferred translations belong to one locale, so all-locales layers can't.
 * `markers` are the workspace's: a marker below the winning version has no effect, so the row doesn't carry it.
 */
export function layerStack(row: EntryRow, view: Scope, markers: Marker[]): StackLayer[] {
  const linked = markers.filter((m) => m.list === row.list && sameEntry(m, row.entry));
  return layersFor(view)
    .filter((scope) => row.list !== "terms" || scope.locale !== ALL_LOCALES)
    .map((scope): StackLayer => {
      const version = [row.entry, ...row.replaces].find((v) => sameScope(v.scope, scope));
      if (version) return { scope, role: version === row.entry ? (row.offBy ? "unused" : "used") : "replaced", value: valueOf(version) };
      const marker = linked.find((m) => sameScope(m.scope, scope));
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

export type EndsUpKind = "uses" | "edited" | "off" | "instead" | "mixed";

/** One content source's result for an entry. `detail` says who edited it or turned it off, which preferred translation wins, or where languages differ. */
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

interface Outcome {
  kind: Exclude<EndsUpKind, "mixed">;
  detail: string;
}

/** The order that settles a tie between languages, so the wording doesn't depend on the order of the locales. */
const OUTCOME_ORDER: Outcome["kind"][] = ["uses", "edited", "instead", "off"];
const OUTCOME_PHRASE: Record<Outcome["kind"], string> = {
  uses: "uses this",
  edited: "edited",
  instead: "uses a preferred translation instead",
  off: "off",
};

/** One source's result in one language, read from the row `merge.ts` resolved for it. */
function outcomeOf(found: EntryRow, open: EntryRow, projects: Projects): Outcome {
  if (found.offBy)
    return {
      kind: "off",
      detail:
        typeof found.offBy === "string"
          ? SETTING_OFF[found.offBy].charAt(0).toUpperCase() + SETTING_OFF[found.offBy].slice(1)
          : `Turned off in ${scopeLabel(found.offBy.scope, projects)}`,
    };
  if (found.beatenBy) return { kind: "instead", detail: `“${translationsOf(found.beatenBy).join(" · ")}” wins` };
  if (found.entry.id !== open.entry.id) return { kind: "edited", detail: `Edited in ${scopeLabel(found.entry.scope, projects)}` };
  return { kind: "uses", detail: "" };
}

/**
 * A source's languages in one result. Languages that agree are that result. Otherwise the most common result comes
 * first and the others say where they differ: "Uses this, off in de-DE".
 */
function acrossLocales(results: [locale: string, Outcome][]): Pick<EndsUpRow, "kind" | "detail"> | undefined {
  const first = results[0];
  if (!first) return undefined;
  const groups = OUTCOME_ORDER.map((kind) => ({
    kind,
    locales: results.filter(([, o]) => o.kind === kind).map(([locale]) => locale),
  })).filter((g) => g.locales.length > 0);
  const [common, ...others] = groups.sort((a, b) => b.locales.length - a.locales.length);
  if (!common) return undefined;
  if (others.length === 0) {
    const details = [...new Set(results.map(([, o]) => o.detail))];
    const shown = details.slice(0, 3).join("; ");
    return { kind: common.kind, detail: details.length > 3 ? `${shown}; and ${details.length - 3} more` : shown };
  }
  const where = (locales: string[]) => (locales.length > 3 ? plural(locales.length, "locale") : locales.join("/"));
  const phrase = OUTCOME_PHRASE[common.kind];
  return {
    kind: "mixed",
    detail: [
      `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}`,
      ...others.map((g) => `${OUTCOME_PHRASE[g.kind]} in ${where(g.locales)}`),
    ].join(", "),
  };
}

/**
 * What each content source ends up with for the open entry, for a project or shared view. Each source is resolved
 * in every language it publishes, so precedence is still `merge.ts`'s; all locales shows where languages differ.
 */
export function endsUp(row: EntryRow, view: Scope, ws: Workspace): EndsUpRow[] {
  // Preferred translations belong to one locale, so there is no row for one at all locales.
  if (view.source !== ALL_SOURCES || (row.list === "terms" && view.locale === ALL_LOCALES)) return [];
  const items = related(ws, row);
  const projects = view.project === SHARED ? Object.values(ws.projects) : [ws.projects[view.project]].flatMap((p) => (p ? [p] : []));
  return projects.flatMap((project) =>
    project.sources.flatMap((source): EndsUpRow[] => {
      const results = sourceLocales(project, source.id)
        .filter((locale) => view.locale === ALL_LOCALES || locale === view.locale)
        .flatMap((locale): [string, Outcome][] => {
          const found = sourceRows(row.list, items, ws.projects, { project: project.id, source: source.id, locale }).find((r) =>
            [r.entry, ...r.replaces].some((v) => v.id === row.entry.id),
          );
          return found ? [[locale, outcomeOf(found, row, ws.projects)]] : [];
        });
      const result = acrossLocales(results);
      return result ? [{ project: project.id, source: source.id, label: sourceLabel(project, source.id), ...result }] : [];
    }),
  );
}

/** "3 sources: 1 uses this, 1 edited, 1 off". Kinds nobody has are left out. */
export function endsUpSummary(rows: EndsUpRow[]): string {
  if (rows.length === 0) return "No source uses this locale";
  const count = (kind: EndsUpKind) => rows.filter((r) => r.kind === kind).length;
  const uses = count("uses");
  const instead = count("instead");
  const mixed = count("mixed");
  const parts = [
    ...(uses > 0 ? [`${uses} ${uses === 1 ? "uses" : "use"} this`] : []),
    ...(count("edited") > 0 ? [`${count("edited")} edited`] : []),
    ...(count("off") > 0 ? [`${count("off")} off`] : []),
    ...(instead > 0 ? [`${instead} ${instead === 1 ? "uses" : "use"} a preferred translation instead`] : []),
    ...(mixed > 0 ? [`${mixed} ${mixed === 1 ? "differs" : "differ"} by language`] : []),
  ];
  return `${plural(rows.length, "source")}: ${parts.join(", ")}`;
}
