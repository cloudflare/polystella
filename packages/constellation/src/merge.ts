import { compareText } from "./collate.js";
import { entryFlag } from "@cloudflare/polystella-core";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type DntEntry,
  type ListKind,
  type Marker,
  type Rule,
  SHARED,
  type Scope,
  type Project,
  type Term,
  hasOtherLanguage,
  layersFor,
  sameScope,
  scopeKey,
} from "./model.js";

type Projects = Record<string, Project>;

/** A setting that turns off everything a view inherits from some layers, until an on marker above them brings an entry back. */
export interface BulkOff {
  /** The project switched the shared list off. */
  useShared: boolean;
  /** The content source is written in another language than the project's and shared preferred translations. */
  sourceLocale: boolean;
}

/** Why an entry doesn't apply: the off marker that hides it, or the setting that turns off what it's inherited with. */
export type OffReason = Marker | keyof BulkOff;

export interface EffectiveOptions {
  /** Also return entries that are turned off, with `offBy` set. Bundles never ask for them. */
  includeOff?: boolean | undefined;
}

/** What the project's settings turn off for one list of `view`. Shared lists store no language, so they count as the project's. */
export function bulkOff(view: Scope, projects: Projects, list: ListKind): BulkOff {
  const project = projects[view.project];
  return {
    useShared: project?.useShared[list] === false,
    sourceLocale: list === "terms" && project !== undefined && hasOtherLanguage(project, view.source),
  };
}

const lower = (s: string): string => s.toLowerCase();

const groupBy = <T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
};

/** Two entries can match the same text unless both match the exact capitalisation and differ. */
// shortcut: other forms ("Worker" vs "workers") don't count as overlap; compare core's inflected forms if conflicts show up.
export const termsOverlap = (a: string, aIgnoreCase: boolean, b: string, bIgnoreCase: boolean): boolean =>
  aIgnoreCase || bIgnoreCase ? lower(a) === lower(b) : a === b;

export const ignoresCase = (entry: DntEntry | Term): boolean => entryFlag(entry, "ignoreCase");

/** The entry in `scope` that a term `source` with this `ignoreCase` would be linked to: the one it can match the same text as. */
export const findOwnTerm = (terms: Term[], scope: Scope, source: string, ignoreCase: boolean): Term | undefined =>
  terms.find((t) => sameScope(t.scope, scope) && termsOverlap(t.source, ignoresCase(t), source, ignoreCase));

export type Version = Rule | Term | DntEntry;

interface Link {
  key: string;
  ignoreCase: boolean;
}

// Rules link by exact ruleId; preferred translations and Do not translate terms by their text and Ignore capitalisation.
const linkOf = (v: Version): Link =>
  "ruleId" in v ? { key: v.ruleId, ignoreCase: false } : { key: "translation" in v ? v.source : v.term, ignoreCase: ignoresCase(v) };

const markerLink = (m: Marker): Link => ({ key: m.key, ignoreCase: m.ignoreCase ?? false });

const links = (a: Link, b: Link): boolean => termsOverlap(a.key, a.ignoreCase, b.key, b.ignoreCase);

const linkOfAny = (e: Version | Marker): Link => ("state" in e ? markerLink(e) : linkOf(e));

/** The text an entry links by: a ruleId, or a preferred translation's or Do not translate term's source text. */
export const entryKey = (e: Version | Marker): string => linkOfAny(e).key;

/** True when `e` and `v` (versions or markers) are the same entry in different layers. */
export const sameEntry = (e: Version | Marker, v: Version | Marker): boolean => links(linkOfAny(e), linkOfAny(v));

export interface Resolved<T extends Version> {
  /** The nearest real version: what applies unless `offBy` is set. */
  entry: T;
  /** Lower-layer versions it replaces, highest first. */
  replaces: T[];
  /** Markers linked to it in higher layers, highest first. */
  markers: Marker[];
  offBy?: OffReason | undefined;
}

// The highest marker or setting above the version decides. A setting is an off right above the layers it covers:
// sourceLocale between a source's own layers and its project's, useShared between the project's and the shared ones.
function offReason(head: Resolved<Version>, off: BulkOff): OffReason | undefined {
  const setting = (scope: Scope): keyof BulkOff | undefined =>
    off.sourceLocale && scope.source === ALL_SOURCES ? "sourceLocale" : off.useShared && scope.project === SHARED ? "useShared" : undefined;
  const [highest] = head.markers;
  return setting((highest ?? head.entry).scope) ?? (highest?.state === "off" ? highest : undefined);
}

/**
 * Each entry's nearest real version in `layers` (highest first) and whether the markers above it leave it on.
 * A version replaces linked versions in lower layers; Do not translate keeps linked versions in one layer apart.
 */
export function resolve<T extends Version>(
  list: ListKind,
  layers: Scope[],
  versions: T[],
  markers: Marker[],
  settingsOff: BulkOff,
): Resolved<T>[] {
  const rank = new Map(layers.map((l, i) => [scopeKey(l), i]));
  const rankOf = (s: Scope): number => rank.get(scopeKey(s)) ?? -1;
  // A stable sort keeps list order within each layer.
  const inLayers = <X extends { scope: Scope }>(items: X[]): X[] =>
    items.filter((x) => rank.has(scopeKey(x.scope))).sort((a, b) => rankOf(a.scope) - rankOf(b.scope));
  const result: Resolved<T>[] = [];
  const byKey = new Map<string, Resolved<T>[]>();
  for (const v of inLayers(versions)) {
    const link = linkOf(v);
    const sameKey = byKey.get(lower(link.key)) ?? [];
    const head = sameKey.find((h) => links(linkOf(h.entry), link) && (list !== "dnt" || !sameScope(h.entry.scope, v.scope)));
    if (head) head.replaces.push(v);
    else {
      const added: Resolved<T> = { entry: v, replaces: [], markers: [] };
      result.push(added);
      byKey.set(lower(link.key), [...sameKey, added]);
    }
  }
  for (const m of inLayers(markers.filter((m) => m.list === list))) {
    for (const h of byKey.get(lower(m.key)) ?? []) {
      // A version in the marker's own layer wins over it: that layer edited the entry.
      if (rankOf(m.scope) < rankOf(h.entry.scope) && sameEntry(m, h.entry)) h.markers.push(m);
    }
  }
  for (const h of result) {
    const off = offReason(h, settingsOff);
    if (off) h.offBy = off;
  }
  return result;
}

const applying = <R extends { offBy?: OffReason | undefined }>(rows: R[], options: EffectiveOptions): R[] =>
  options.includeOff ? rows : rows.filter((r) => !r.offBy);

export interface EffectiveRule {
  rule: Rule;
  /** Lower-layer versions this rule replaces, highest first. */
  replaces: Rule[];
  markers: Marker[];
  offBy?: OffReason | undefined;
}

/**
 * One rule per ruleId, from the highest layer that has it. Each keeps the place of its first version in the view's own
 * layers, so nothing in another project can move it.
 */
export function effectiveRules(
  rules: Rule[],
  view: Scope,
  projects: Projects,
  markers: Marker[],
  options: EffectiveOptions = {},
): EffectiveRule[] {
  const layers = layersFor(view);
  const inView = new Set(layers.map(scopeKey));
  const order = new Map<string, number>();
  rules.forEach((r, i) => {
    if (inView.has(scopeKey(r.scope)) && !order.has(r.ruleId)) order.set(r.ruleId, i);
  });
  const rows = resolve("rules", layers, rules, markers, bulkOff(view, projects, "rules"))
    .map(({ entry, ...rest }): EffectiveRule => ({ rule: entry, ...rest }))
    .sort((a, b) => (order.get(a.rule.ruleId) ?? 0) - (order.get(b.rule.ruleId) ?? 0));
  return applying(rows, options);
}

export interface EffectiveTerm {
  term: Term;
  replaces: Term[];
  markers: Marker[];
  offBy?: OffReason | undefined;
}

export function effectiveTerms(
  terms: Term[],
  view: Scope,
  projects: Projects,
  markers: Marker[],
  options: EffectiveOptions = {},
): EffectiveTerm[] {
  if (view.locale === ALL_LOCALES) return [];
  const layers = layersFor(view).filter((l) => l.locale === view.locale);
  const rows = resolve("terms", layers, terms, markers, bulkOff(view, projects, "terms"))
    .map(({ entry, ...rest }): EffectiveTerm => ({ term: entry, ...rest }))
    .sort((a, b) => compareText(a.term.source, b.term.source));
  return applying(rows, options);
}

export interface EffectiveDnt {
  entry: DntEntry;
  replaces: DntEntry[];
  markers: Marker[];
  offBy?: OffReason | undefined;
  /** Set when a preferred translation for this locale wins over the entry. */
  beatenBy?: Term | undefined;
  duplicateOf?: string | undefined;
}

/** Lists add up from Global upwards; a higher entry replaces the ones it overlaps; preferred translations beat them. */
export function effectiveDnt(
  dnt: DntEntry[],
  terms: Term[],
  view: Scope,
  projects: Projects,
  markers: Marker[],
  options: EffectiveOptions = {},
): EffectiveDnt[] {
  const layers = layersFor(view);
  const depth = (s: Scope): number => layers.findIndex((l) => sameScope(l, s));
  const rows: EffectiveDnt[] = resolve("dnt", layers, dnt, markers, bulkOff(view, projects, "dnt")).sort(
    (a, b) => depth(b.entry.scope) - depth(a.entry.scope),
  );
  const localTerms = groupBy(
    effectiveTerms(terms, view, projects, markers).map((e) => e.term),
    (t) => lower(t.source),
  );
  const byTerm = groupBy(rows, (r) => lower(r.entry.term));
  for (const r of rows) {
    const key = lower(r.entry.term);
    const beatenBy = localTerms.get(key)?.find((t) => termsOverlap(r.entry.term, ignoresCase(r.entry), t.source, ignoresCase(t)));
    if (beatenBy) r.beatenBy = beatenBy;
    const duplicate = byTerm
      .get(key)
      ?.find((o) => !o.offBy && o.entry.term !== r.entry.term && (ignoresCase(o.entry) || ignoresCase(r.entry)));
    if (duplicate) r.duplicateOf = duplicate.entry.term;
  }
  return applying(rows, options);
}
