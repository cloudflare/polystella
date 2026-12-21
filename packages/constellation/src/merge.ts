import { entryFlag } from "@cloudflare/polystella-core";
import {
  ALL_LOCALES,
  type DntEntry,
  type ListKind,
  type Rule,
  SHARED,
  type Scope,
  type Project,
  type Term,
  layersFor,
  sameScope,
  scopeKey,
} from "./model.js";

type Projects = Record<string, Project>;

/** Layers for a view, dropping shared layers when the project switched that list off. */
export function activeLayers(view: Scope, projects: Projects, list: ListKind): Scope[] {
  const layers = layersFor(view);
  if (view.project === SHARED || (projects[view.project]?.useShared[list] ?? true)) return layers;
  return layers.filter((l) => l.project !== SHARED);
}

export interface EffectiveRule {
  rule: Rule;
  /** Lower-layer versions this rule replaces, highest first. */
  replaces: Rule[];
}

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

const lower = (s: string): string => s.toLowerCase();

/** One rule per ruleId, from the highest layer that has it, in the order rules were first defined. */
export function effectiveRules(rules: Rule[], view: Scope, projects: Projects): EffectiveRule[] {
  const byLayer = groupBy(rules, (r) => scopeKey(r.scope));
  const inPriority = activeLayers(view, projects, "rules").flatMap((l) => byLayer.get(scopeKey(l)) ?? []);
  const byRuleId = groupBy(inPriority, (r) => r.ruleId);
  const result: EffectiveRule[] = [];
  for (const ruleId of new Set(rules.map((r) => r.ruleId))) {
    const [rule, ...replaces] = byRuleId.get(ruleId) ?? [];
    if (rule) result.push({ rule, replaces });
  }
  return result;
}

/** Two entries can match the same text unless both match the exact capitalisation and differ. */
// shortcut: other forms ("Worker" vs "workers") don't count as overlap; compare core's inflected forms if conflicts show up.
export const termsOverlap = (a: string, aIgnoreCase: boolean, b: string, bIgnoreCase: boolean): boolean =>
  aIgnoreCase || bIgnoreCase ? lower(a) === lower(b) : a === b;

export const ignoresCase = (entry: DntEntry | Term): boolean => entryFlag(entry, "ignoreCase");

/** The entry in `scope` that a term `source` with this `ignoreCase` would be linked to: the one it can match the same text as. */
export const findOwnTerm = (terms: Term[], scope: Scope, source: string, ignoreCase: boolean): Term | undefined =>
  terms.find((t) => sameScope(t.scope, scope) && termsOverlap(t.source, ignoresCase(t), source, ignoreCase));

export interface EffectiveTerm {
  term: Term;
  replaces: Term[];
}

export function effectiveTerms(terms: Term[], view: Scope, projects: Projects): EffectiveTerm[] {
  if (view.locale === ALL_LOCALES) return [];
  const byLayer = groupBy(terms, (t) => scopeKey(t.scope));
  const layers = activeLayers(view, projects, "terms").filter((l) => l.locale === view.locale);
  const result = new Map<string, EffectiveTerm[]>();
  for (const t of layers.flatMap((l) => byLayer.get(scopeKey(l)) ?? [])) {
    const sameKey = result.get(lower(t.source)) ?? [];
    const existing = sameKey.find((e) => termsOverlap(e.term.source, ignoresCase(e.term), t.source, ignoresCase(t)));
    if (existing) existing.replaces.push(t);
    else result.set(lower(t.source), [...sameKey, { term: t, replaces: [] }]);
  }
  return [...result.values()].flat().sort((a, b) => a.term.source.localeCompare(b.term.source));
}

export interface EffectiveDnt {
  entry: DntEntry;
  /** Set when a preferred translation for this locale wins over the entry. */
  beatenBy?: Term | undefined;
  /** Set when a project or locale layer removed the entry. */
  removedBy?: DntEntry | undefined;
  duplicateOf?: string | undefined;
}

/** Lists add up from Global upwards; "remove" entries drop inherited ones; terminology beats them. */
export function effectiveDnt(dnt: DntEntry[], terms: Term[], view: Scope, projects: Projects): EffectiveDnt[] {
  const byLayer = groupBy(dnt, (d) => scopeKey(d.scope));
  const result: EffectiveDnt[] = [];
  const byTerm = new Map<string, EffectiveDnt[]>();
  for (const layer of activeLayers(view, projects, "dnt").reverse()) {
    for (const entry of byLayer.get(scopeKey(layer)) ?? []) {
      const sameKey = byTerm.get(lower(entry.term)) ?? [];
      if (entry.action === "add") {
        const added = { entry };
        result.push(added);
        byTerm.set(lower(entry.term), [...sameKey, added]);
      } else {
        for (const r of sameKey) if (termsOverlap(r.entry.term, ignoresCase(r.entry), entry.term, ignoresCase(entry))) r.removedBy = entry;
      }
    }
  }
  const localTerms = groupBy(
    effectiveTerms(terms, view, projects).map((e) => e.term),
    (t) => lower(t.source),
  );
  for (const r of result) {
    const key = lower(r.entry.term);
    const beatenBy = localTerms.get(key)?.find((t) => termsOverlap(r.entry.term, ignoresCase(r.entry), t.source, ignoresCase(t)));
    if (beatenBy) r.beatenBy = beatenBy;
    const duplicate = byTerm
      .get(key)
      ?.find((o) => o !== r && o.entry.term !== r.entry.term && (ignoresCase(o.entry) || ignoresCase(r.entry)));
    if (duplicate) r.duplicateOf = duplicate.entry.term;
  }
  return result;
}
